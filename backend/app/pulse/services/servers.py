"""服务器：增删改查 + 汇总计数。"""

from datetime import datetime

from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.pulse.errors import ApiError, not_found
from app.pulse.models import Endpoint, Incident, Server
from app.pulse.prober.runner import utcnow
from app.pulse.schemas import ServerIn
from app.pulse.services.endpoints import delete_endpoints

Counts = tuple[int, int, int, int, int]  # 总数, 正常, 掉线, 待检测, 已暂停
ZERO_COUNTS: Counts = (0, 0, 0, 0, 0)


def get_server(session: Session, server_id: int) -> Server:
    server = session.get(Server, server_id)
    if server is None:
        raise not_found("服务器", server_id)
    return server


def _count_columns():
    live = Endpoint.enabled.is_(True) & Server.enabled.is_(True)
    count_of = func.count(Endpoint.id)
    return (
        count_of.label("total"),
        count_of.filter(Endpoint.status == "up", live).label("up"),
        count_of.filter(Endpoint.status == "down", live).label("down"),
        count_of.filter(Endpoint.status == "pending", live).label("pending"),
        count_of.filter(or_(Endpoint.enabled.is_(False), Server.enabled.is_(False))).label("paused"),
    )


def counts_for(session: Session, server_id: int) -> Counts:
    row = session.execute(
        select(*_count_columns())
        .select_from(Server)
        .outerjoin(Endpoint, Endpoint.server_id == Server.id)
        .where(Server.id == server_id)
        .group_by(Server.id)
    )
    found = row.one_or_none()
    return tuple(found) if found else ZERO_COUNTS


def _ensure_name_free(session: Session, name: str, exclude_id: int | None) -> None:
    stmt = select(Server.id).where(Server.name == name)
    if exclude_id is not None:
        stmt = stmt.where(Server.id != exclude_id)
    if session.scalar(stmt):
        raise ApiError(409, "name_conflict", f"服务器名称已存在：{name}")


def _close_incidents(session: Session, server_id: int, at: datetime, reason: str) -> None:
    session.execute(
        update(Incident)
        .where(
            Incident.ended_at.is_(None),
            Incident.endpoint_id.in_(select(Endpoint.id).where(Endpoint.server_id == server_id)),
        )
        .values(ended_at=at, close_reason=reason)
    )


def _reset_endpoints(session: Session, server_id: int, at: datetime) -> None:
    """让该服务器下启用中的端点立即重探：状态归零、版本号 +1（在途的旧结果按版本号作废）。"""
    session.execute(
        update(Endpoint)
        .where(Endpoint.server_id == server_id, Endpoint.enabled.is_(True))
        .values(
            version=Endpoint.version + 1,
            status="pending",
            consecutive_failures=0,
            consecutive_successes=0,
            latency_ms=None,
            last_message="",
            last_checked_at=None,
            status_changed_at=at,
            next_probe_at=at,
        )
    )


def create_server(session: Session, payload: ServerIn) -> Server:
    _ensure_name_free(session, payload.name, None)
    server = Server(
        name=payload.name, host=payload.host, description=payload.description, enabled=payload.enabled
    )
    session.add(server)
    try:
        session.flush()
    except IntegrityError as e:  # 并发下两个请求同时创建同名服务器：数据库唯一约束兜底
        raise ApiError(409, "name_conflict", f"服务器名称已存在：{payload.name}") from e
    return server


def update_server(session: Session, server: Server, payload: ServerIn) -> Server:
    """整体替换（PUT，幂等）。"""
    _ensure_name_free(session, payload.name, server.id)
    now = utcnow()
    was_enabled, old_host = server.enabled, server.host
    server.name = payload.name
    server.host = payload.host
    server.description = payload.description
    server.enabled = payload.enabled

    if server.host != old_host:
        # 探测目标变了：旧的事件结束，端点用新地址重探
        _close_incidents(session, server.id, now, "config_changed")
        _reset_endpoints(session, server.id, now)
    elif was_enabled and not server.enabled:
        session.execute(update(Endpoint).where(Endpoint.server_id == server.id)
                        .values(version=Endpoint.version + 1))
        _close_incidents(session, server.id, now, "disabled")
    elif not was_enabled and server.enabled:
        _reset_endpoints(session, server.id, now)

    session.flush()
    return server


def delete_server(session: Session, server: Server) -> None:
    delete_endpoints(session, Endpoint.server_id == server.id)
    session.delete(server)
    session.flush()


def list_servers(
    session: Session, *, q: str | None, page: int, page_size: int
) -> tuple[list[tuple[Server, Counts]], int]:
    """按名称分页返回服务器及各状态端点数，以及服务器总数。"""
    conds = []
    if q:
        conds.append(
            or_(
                Server.name.icontains(q, autoescape=True),
                Server.host.icontains(q, autoescape=True),
                Server.description.icontains(q, autoescape=True),
            )
        )
    total = session.scalar(select(func.count(Server.id)).where(*conds)) or 0
    rows = session.execute(
        select(Server, *_count_columns())
        .outerjoin(Endpoint, Endpoint.server_id == Server.id)
        .where(*conds)
        .group_by(Server.id)
        .order_by(Server.name)
        .limit(page_size)
        .offset((page - 1) * page_size)
    )
    return [(row[0], tuple(row[1:])) for row in rows], total
