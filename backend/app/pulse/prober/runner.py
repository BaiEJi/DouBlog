"""加载端点配置并执行一轮探测。调度器和「立即探测」接口共用这一套。"""

import asyncio
import time
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.pulse.checks import CheckDeps, CheckResult, CheckSpec, execute, parse_check
from app.pulse.models import Check, Endpoint, Server
from app.pulse.prober.state import RoundResult


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


@dataclass(slots=True)
class LoadedCheck:
    id: int
    spec: CheckSpec | None  # None 表示库里存的配置已不合法（比如升级后规则变了）
    error: str = ""


@dataclass(slots=True)
class DueEndpoint:
    id: int
    name: str
    version: int
    host: str
    port: int | None
    checks: list[LoadedCheck]


def load_endpoints(session: Session, ids: Iterable[int]) -> list[DueEndpoint]:
    ids = list(ids)
    if not ids:
        return []
    rows = (
        session.execute(
            select(Endpoint.id, Endpoint.name, Endpoint.version, Endpoint.port, Server.host)
            .join(Server, Server.id == Endpoint.server_id)
            .where(Endpoint.id.in_(ids))
        )
    ).all()
    checks = (
        (session.execute(select(Check).where(Check.endpoint_id.in_(ids)).order_by(Check.id)))
        .scalars()
        .all()
    )

    by_endpoint: dict[int, list[LoadedCheck]] = defaultdict(list)
    for check in checks:
        try:
            spec = CheckSpec(check.id, check.type, parse_check(check.type, check.config), check.timeout_ms)
            by_endpoint[check.endpoint_id].append(LoadedCheck(check.id, spec))
        except ValueError as e:
            by_endpoint[check.endpoint_id].append(LoadedCheck(check.id, None, str(e)[:300]))
    return [
        DueEndpoint(id, name, version, host, port, by_endpoint.get(id, []))
        for id, name, version, port, host in rows
    ]


async def _invalid(loaded: LoadedCheck) -> CheckResult:
    return CheckResult(False, 0, f"检查配置无效：{loaded.error}")


async def run_round(ep: DueEndpoint, deps: CheckDeps) -> RoundResult | None:
    """并发执行端点的全部检查。全部通过才算这一轮成功；耗时取整轮墙钟时间。"""
    if not ep.checks:
        return None
    started = time.perf_counter()
    checked_at = utcnow()
    results = await asyncio.gather(
        *(
            execute(loaded.spec, ep.host, ep.port, deps) if loaded.spec else _invalid(loaded)
            for loaded in ep.checks
        )
    )
    latency_ms = max(0, round((time.perf_counter() - started) * 1000))
    details: list[dict] = []
    for loaded, res in zip(ep.checks, results, strict=True):
        item = {"check_id": loaded.id, "ok": res.ok, "latency_ms": res.latency_ms}
        if not res.ok:
            item["message"] = res.message
        details.append(item)
    failed = [res for res in results if not res.ok]
    return RoundResult(
        endpoint_id=ep.id,
        version=ep.version,
        checked_at=checked_at,
        ok=not failed,
        latency_ms=latency_ms,
        message=failed[0].message if failed else "",
        details=details,
    )
