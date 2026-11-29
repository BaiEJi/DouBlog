"""Persist probe state, history, statistics and incidents in a single batch."""

from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import insert, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.pulse.models import Check, Endpoint, EndpointStatHourly, Incident, Notification, Probe, Server
from app.pulse.storage import update_rows

STATE_FIELDS = (
    "status", "status_changed_at", "consecutive_failures", "consecutive_successes",
    "last_checked_at", "latency_ms", "last_message",
)


@dataclass(slots=True)
class RoundResult:
    endpoint_id: int
    version: int
    checked_at: datetime
    ok: bool
    latency_ms: int
    message: str
    details: list[dict]


def next_status(status, ok, failures, successes, failure_threshold, success_threshold):
    if ok:
        return "up" if successes >= success_threshold else status
    return "down" if failures >= failure_threshold else status


def close_open_incidents(session: Session, endpoint_id: int, at: datetime, reason: str):
    session.execute(
        update(Incident)
        .where(Incident.endpoint_id == endpoint_id, Incident.ended_at.is_(None))
        .values(ended_at=at, close_reason=reason)
    )


def _record_state(endpoint, result):
    endpoint.consecutive_failures = 0 if result.ok else endpoint.consecutive_failures + 1
    endpoint.consecutive_successes = endpoint.consecutive_successes + 1 if result.ok else 0
    status = next_status(
        endpoint.status, result.ok, endpoint.consecutive_failures, endpoint.consecutive_successes,
        endpoint.failure_threshold, endpoint.success_threshold,
    )
    if status != endpoint.status:
        endpoint.status_changed_at = result.checked_at
    endpoint.status = status
    endpoint.last_checked_at = result.checked_at
    endpoint.latency_ms = result.latency_ms
    endpoint.last_message = result.message


def _record_measurements(session, results):
    probes, checks, hourly = [], {}, {}
    for result in results:
        probes.append(dict(
            endpoint_id=result.endpoint_id, checked_at=result.checked_at,
            ok=result.ok, latency_ms=result.latency_ms, details=result.details,
        ))
        for detail in result.details:
            check_id = detail["check_id"]
            checks[check_id] = dict(
                id=check_id, last_checked_at=result.checked_at, last_ok=detail["ok"],
                last_latency_ms=detail["latency_ms"], last_message=detail.get("message", ""),
            )
        bucket = result.checked_at.replace(minute=0, second=0, microsecond=0)
        stat = hourly.setdefault((result.endpoint_id, bucket), dict(
            endpoint_id=result.endpoint_id, bucket=bucket, total=0, up=0, latency_sum_ms=0,
        ))
        stat["total"] += 1
        if result.ok:
            stat["up"] += 1
            stat["latency_sum_ms"] += result.latency_ms

    connection = session.connection()
    connection.execute(insert(Probe.__table__), probes)
    update_rows(session, Check.__table__, list(checks.values()))
    table = EndpointStatHourly.__table__
    statement = (sqlite_insert if connection.dialect.name == "sqlite" else pg_insert)(table)
    connection.execute(statement.on_conflict_do_update(
        index_elements=[table.c.endpoint_id, table.c.bucket],
        set_={key: table.c[key] + statement.excluded[key] for key in ("total", "up", "latency_sum_ms")},
    ), list(hourly.values()))


def apply_results(session: Session, results: list[RoundResult]) -> set[int]:
    if not results:
        return set()
    ids = {result.endpoint_id for result in results}
    endpoints = {ep.id: ep for ep in session.scalars(
        select(Endpoint).join(Server).where(Endpoint.id.in_(ids), Endpoint.enabled, Server.enabled)
    )}
    incidents = {row.endpoint_id: row for row in session.scalars(
        select(Incident).where(Incident.endpoint_id.in_(endpoints), Incident.ended_at.is_(None))
    )}
    # Use one batched UPDATE for state so a remote database does not need one
    # request/reply for each endpoint in the round.
    for endpoint in endpoints.values():
        session.expunge(endpoint)
    kept, events, changes = [], [], {}
    for result in sorted(results, key=lambda result: result.checked_at):
        ep = endpoints.get(result.endpoint_id)
        if ep is None or ep.version != result.version:
            continue
        if ep.last_checked_at is not None and ep.last_checked_at >= result.checked_at:
            continue
        previous = ep.status
        _record_state(ep, result)
        changes[ep.id] = {"id": ep.id, **{field: getattr(ep, field) for field in STATE_FIELDS}}
        kept.append(result)
        if ep.status == "down" and previous != "down" and ep.id not in incidents:
            incident = Incident(endpoint_id=ep.id, started_at=result.checked_at, message=result.message)
            session.add(incident)
            incidents[ep.id] = incident
            events.append((incident, "down"))
        elif ep.status == "up" and ep.id in incidents:
            incident = incidents.pop(ep.id)
            incident.ended_at = result.checked_at
            incident.close_reason = "recovered"
            events.append((incident, "up"))
    if kept:
        update_rows(session, Endpoint.__table__, list(changes.values()))
        _record_measurements(session, kept)
    if events:
        session.flush()
        session.add_all([
            Notification(incident_id=incident.id, event=event, dedupe_key=f"{incident.id}:{event}")
            for incident, event in events
        ])
    return {result.endpoint_id for result in kept}
