"""端点：增删改查（含验活检查的整体替换）、列表、历史、统计、立即探测。"""

from datetime import datetime, timedelta, timezone

from sqlalchemy import Integer, case, cast, delete, extract, false, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.types import Text

from app.pulse.checks import parse_check
from app.pulse.errors import ApiError, not_found
from app.pulse.models import Check, Endpoint, EndpointStatHourly, Incident, Notification, Probe, Server
from app.pulse.prober.runner import utcnow
from app.pulse.prober.state import close_open_incidents
from app.pulse.schemas import (
    DailyStat,
    EndpointIn,
    EndpointStatsOut,
    HistoryPoint,
    WindowStat,
)


STATUSES = ("up", "down", "pending", "paused")


# ---------- 读取 ----------


def get_endpoint(session: Session, endpoint_id: int) -> Endpoint:
    ep = session.get(Endpoint, endpoint_id)
    if ep is None:
        raise not_found("端点", endpoint_id)
    return ep


def get_checks(session: Session, ep: Endpoint) -> list[Check]:
    return list(
        (session.scalars(select(Check).where(Check.endpoint_id == ep.id).order_by(Check.id))).all()
    )


def list_endpoints(
    session: Session, *, status: str | None = None, server_id: int | None = None, q: str | None = None
) -> list[tuple[Endpoint, Server]]:
    """按 (服务器名, 端点名) 排序返回端点及其服务器。status 指的是对外状态（含暂停）。"""
    live = Endpoint.enabled.is_(True) & Server.enabled.is_(True)
    conds = []
    if status == "paused":
        conds.append(or_(Endpoint.enabled.is_(False), Server.enabled.is_(False)))
    elif status is not None:
        conds += [live, Endpoint.status == status]
    if server_id is not None:
        conds.append(Endpoint.server_id == server_id)
    if q:
        by_port = cast(Endpoint.port, Text) == q.strip() if q.strip().isdigit() else false()
        conds.append(
            or_(
                Endpoint.name.icontains(q, autoescape=True),
                Server.name.icontains(q, autoescape=True),
                Server.host.icontains(q, autoescape=True),
                by_port,
            )
        )
    rows = session.execute(
        select(Endpoint, Server)
        .join(Server, Server.id == Endpoint.server_id)
        .where(*conds)
        .order_by(Server.name, Endpoint.name)
    )
    return [(ep, server) for ep, server in rows]


def uptime_24h_map(session: Session, endpoint_ids: list[int] | None = None) -> dict[int, float]:
    """各端点近 24 小时的可用率（百分比）。endpoint_ids 传空列表表示不查。"""
    if endpoint_ids is not None and not endpoint_ids:
        return {}
    stmt = (
        select(
            EndpointStatHourly.endpoint_id,
            func.sum(EndpointStatHourly.total).label("total"),
            func.sum(EndpointStatHourly.up).label("up"),
        )
        .where(EndpointStatHourly.bucket > utcnow() - timedelta(hours=24))
        .group_by(EndpointStatHourly.endpoint_id)
    )
    if endpoint_ids is not None:
        stmt = stmt.where(EndpointStatHourly.endpoint_id.in_(endpoint_ids))
    return {
        endpoint_id: round(up * 100.0 / total, 2)
        for endpoint_id, total, up in (session.execute(stmt)).all()
        if total
    }


def history(session: Session, endpoint_id: int, *, hours: int, points: int) -> list[HistoryPoint]:
    """近 hours 小时的探测记录。点数超过约 points*2 时按时间桶聚合，响应体大小有上限。"""
    where = (Probe.endpoint_id == endpoint_id, Probe.checked_at >= utcnow() - timedelta(hours=hours))
    count = session.scalar(select(func.count()).select_from(Probe).where(*where)) or 0
    if count == 0:
        return []
    if count <= points * 2:
        rows = session.execute(
            select(Probe.checked_at, Probe.ok, Probe.latency_ms).where(*where).order_by(Probe.checked_at)
        )
        return [HistoryPoint(t=t, ok=ok, latency_ms=latency) for t, ok, latency in rows]

    width = hours * 3600.0 / points
    epoch = extract("epoch", Probe.checked_at)
    bucket = cast(epoch / width, Integer) if session.bind.dialect.name == "sqlite" else func.floor(epoch / width)
    rows = session.execute(
        select(
            bucket.label("t"),
            func.count().label("n"),
            func.min(case((Probe.ok, 1), else_=0)).label("ok"),
            func.avg(Probe.latency_ms).filter(Probe.ok).label("avg"),
        )
        .where(*where)
        .group_by(bucket)
        .order_by(bucket)
    )
    return [HistoryPoint(t=datetime.fromtimestamp(float(t) * width, tz=timezone.utc), ok=bool(ok), latency_ms=int(round(avg or 0)), n=n) for t, n, ok, avg in rows]


def stats(session: Session, endpoint_id: int) -> EndpointStatsOut:
    b = EndpointStatHourly.bucket
    now = utcnow()

    def window(delta: timedelta):
        recent = b > now - delta
        return (
            func.sum(EndpointStatHourly.total).filter(recent),
            func.sum(EndpointStatHourly.up).filter(recent),
            func.sum(EndpointStatHourly.latency_sum_ms).filter(recent),
        )

    def to_stat(total, up, latency_sum) -> WindowStat:
        total, up = total or 0, up or 0
        return WindowStat(
            total=total,
            up=up,
            uptime=round(up * 100.0 / total, 3) if total else None,
            avg_latency_ms=int(round(latency_sum / up)) if up else None,
        )

    row = (
        session.execute(
            select(
                *window(timedelta(hours=24)), *window(timedelta(days=7)), *window(timedelta(days=30))
            ).where(EndpointStatHourly.endpoint_id == endpoint_id)
        )
    ).one()

    day = func.date(b) if session.bind.dialect.name == "sqlite" else func.date(func.timezone("UTC", b))
    daily_rows = session.execute(
        select(day.label("d"), func.sum(EndpointStatHourly.total), func.sum(EndpointStatHourly.up))
        .where(EndpointStatHourly.endpoint_id == endpoint_id, b > now - timedelta(days=90))
        .group_by(day)
        .order_by(day)
    )
    daily = [
        DailyStat(
            date=str(d),
            total=total,
            up=up,
            uptime=round(up * 100.0 / total, 2) if total else None,
        )
        for d, total, up in daily_rows
    ]
    open_incident_id = session.scalar(
        select(Incident.id).where(Incident.endpoint_id == endpoint_id, Incident.ended_at.is_(None))
    )
    return EndpointStatsOut(
        h24=to_stat(*row[0:3]),
        d7=to_stat(*row[3:6]),
        d30=to_stat(*row[6:9]),
        daily=daily,
        open_incident_id=open_incident_id,
    )


# ---------- 写入 ----------


def _ensure_name_free(session: Session, server_id: int, name: str, exclude_id: int | None) -> None:
    stmt = select(Endpoint.id).where(Endpoint.server_id == server_id, Endpoint.name == name)
    if exclude_id is not None:
        stmt = stmt.where(Endpoint.id != exclude_id)
    if session.scalar(stmt):
        raise ApiError(409, "name_conflict", f"同一服务器下已存在同名端点：{name}")


def _write_checks(
    session: Session, ep: Endpoint, payload: EndpointIn, existing: dict[int, Check]
) -> None:
    """按传入的检查列表整体替换：带 id 的更新、不带的新增、没出现的删除。重复提交同一请求结果不变。"""
    seen: set[int] = set()
    for item in payload.checks:
        if item.id is not None:
            if item.id in seen:
                raise ApiError(422, "duplicate_check", "验活检查 ID 重复")
            if item.id not in existing:
                raise ApiError(422, "unknown_check", f"检查 #{item.id} 不属于该端点")
            row = existing[item.id]
            seen.add(item.id)
        else:
            row = Check(endpoint_id=ep.id)
            session.add(row)
        row.name = item.name
        row.type = item.type
        row.config = parse_check(item.type, item.config).model_dump(mode="json")
        row.timeout_ms = item.timeout_ms
        row.last_ok = None
        row.last_latency_ms = None
        row.last_message = ""
        row.last_checked_at = None
    for check_id, row in existing.items():
        if check_id not in seen:
            session.delete(row)


def _apply_payload(ep: Endpoint, payload: EndpointIn) -> None:
    for field in ("name", "port", "enabled", "interval_seconds", "failure_threshold", "success_threshold"):
        setattr(ep, field, getattr(payload, field))


def _reset_runtime(ep: Endpoint, now: datetime) -> None:
    """配置变了：运行态归零、版本号 +1（在途的旧结果作废），启用中则立即重探。"""
    ep.version += 1
    ep.consecutive_failures = 0
    ep.consecutive_successes = 0
    ep.latency_ms = None
    ep.last_message = ""
    ep.last_checked_at = None
    ep.status = "pending" if ep.enabled else "paused"
    ep.status_changed_at = now
    ep.next_probe_at = now


def create_endpoint(session: Session, server: Server, payload: EndpointIn) -> Endpoint:
    _ensure_name_free(session, server.id, payload.name, None)
    now = utcnow()
    ep = Endpoint(server_id=server.id)
    _apply_payload(ep, payload)
    ep.version = 0  # _reset_runtime 里会 +1
    _reset_runtime(ep, now)
    session.add(ep)
    try:
        session.flush()
        _write_checks(session, ep, payload, existing={})
        session.flush()
    except IntegrityError as e:  # 并发创建同名端点：数据库唯一约束兜底
        raise ApiError(409, "name_conflict", f"同一服务器下已存在同名端点：{payload.name}") from e
    return ep


def update_endpoint(session: Session, ep: Endpoint, payload: EndpointIn) -> Endpoint:
    """整体替换（PUT，幂等）。"""
    _ensure_name_free(session, ep.server_id, payload.name, ep.id)
    now = utcnow()
    _apply_payload(ep, payload)
    _reset_runtime(ep, now)
    _write_checks(session, ep, payload, {c.id: c for c in get_checks(session, ep)})
    # 旧配置下的掉线事件就此结束（不算恢复）；新配置若仍然不通会开新事件
    close_open_incidents(
        session, ep.id, now, "disabled" if not ep.enabled else "config_changed"
    )
    session.flush()
    return ep


def delete_endpoints(session: Session, *where) -> None:
    """Explicit cascades also cover SQLite connections with legacy FK settings."""
    ids = select(Endpoint.id).where(*where)
    incident_ids = select(Incident.id).where(Incident.endpoint_id.in_(ids))
    session.execute(delete(Notification).where(Notification.incident_id.in_(incident_ids)))
    for model in (Probe, EndpointStatHourly, Check, Incident):
        session.execute(delete(model).where(model.endpoint_id.in_(ids)))
    session.execute(delete(Endpoint).where(*where))
