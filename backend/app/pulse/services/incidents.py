"""事件（掉线/恢复记录）。"""

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.pulse.models import Endpoint, Incident, Server
from app.pulse.schemas import (
    IncidentEndpointBrief,
    IncidentOut,
    IncidentServerBrief,
)


def list_incidents(
    session: Session,
    *,
    status: str = "active",
    server_id: int | None = None,
    endpoint_id: int | None = None,
    page: int,
    page_size: int,
) -> tuple[list[IncidentOut], int]:
    """status: active（仍在掉线）/ resolved（已结束）/ all。按开始时间倒序。"""
    conds = []
    if status == "active":
        conds.append(Incident.ended_at.is_(None))
    elif status == "resolved":
        conds.append(Incident.ended_at.is_not(None))
    if endpoint_id is not None:
        conds.append(Incident.endpoint_id == endpoint_id)
    if server_id is not None:
        conds.append(Endpoint.server_id == server_id)

    joined = (
        select(Incident.id)
        .join(Endpoint, Endpoint.id == Incident.endpoint_id)
        .join(Server, Server.id == Endpoint.server_id)
    )
    total = session.scalar(select(func.count()).select_from(joined.where(*conds).subquery())) or 0

    rows = session.execute(
        select(Incident, Endpoint, Server)
        .join(Endpoint, Endpoint.id == Incident.endpoint_id)
        .join(Server, Server.id == Endpoint.server_id)
        .where(*conds)
        .order_by(Incident.started_at.desc(), Incident.id.desc())
        .limit(page_size)
        .offset((page - 1) * page_size)
    )
    items = [
        IncidentOut(
            id=incident.id,
            endpoint_id=incident.endpoint_id,
            started_at=incident.started_at,
            ended_at=incident.ended_at,
            message=incident.message,
            close_reason=incident.close_reason,
            endpoint=IncidentEndpointBrief(id=ep.id, name=ep.name, port=ep.port),
            server=IncidentServerBrief(id=server.id, name=server.name, host=server.host),
        )
        for incident, ep, server in rows
    ]
    return items, total
