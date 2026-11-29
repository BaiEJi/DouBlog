"""Authenticated Pulse management and probe API."""

import hashlib
import re
from datetime import timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from sqlalchemy import literal, select
from sqlalchemy.exc import IntegrityError

from app.db import db, run_db
from app.pulse.checks import make_http_deps
from app.pulse.errors import ApiError
from app.pulse.models import Endpoint, IdempotencyRecord
from app.pulse.prober.runner import load_endpoints, run_round, utcnow
from app.pulse.prober.scheduler import store_results
from app.pulse.schemas import EndpointIn, IncidentOut, Page, ProbeNowOut, ProbeResultOut, ServerIn, ServerWithCounts, endpoint_out
from app.pulse.services import endpoints, incidents, servers
from app.pulse.storage import pulse_pool, write_session
from app.shared import require_basic
from app.shared.response import api_response

class PulseRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def checked(request):
            try:
                return await handler(request)
            except RequestValidationError as error:
                details = [
                    {"field": ".".join(map(str, item["loc"][1:])),
                     "message": item["msg"].removeprefix("Value error, ")}
                    for item in error.errors()
                ]
                message = details[0]["message"] if details else "请求参数不合法"
                return api_response({"error_code": "validation_error", "details": details}, 422, message)

        return checked


router = APIRouter(prefix="/api/pulse", tags=["Pulse"], dependencies=[Depends(require_basic)],
                   route_class=PulseRoute)
KEY_PATTERN = re.compile(r"[A-Za-z0-9_.:\-]{1,128}")
COUNT_FIELDS = ("endpoints_total", "endpoints_up", "endpoints_down", "endpoints_pending", "endpoints_paused")


def _with_counts(server, counts):
    out = ServerWithCounts.model_validate(server)
    return out.model_copy(update=dict(zip(COUNT_FIELDS, counts)))


async def _read(fn, *args, **kwargs):
    def operation():
        result = fn(db.session(), *args, **kwargs)
        if isinstance(result, list):
            return [item.model_dump(mode="json") for item in result]
        return result.model_dump(mode="json")

    return api_response(await run_db(operation, _pool=pulse_pool()))


async def _write(request, fn, *args, created=False):
    key = request.headers.get("Idempotency-Key") if created else None
    fingerprint = None
    if key is not None:
        if not KEY_PATTERN.fullmatch(key):
            raise ApiError(400, "invalid_idempotency_key", "Idempotency-Key 只能用字母、数字及 _ . : -，长度 1–128")
        fingerprint = hashlib.sha256(request.url.path.encode() + b"\n" + await request.body()).hexdigest()
    runtime = request.app.state.pulse

    def operation():
        try:
            with write_session(runtime.write_lock) as session:
                if key is not None:
                    existing = session.get(IdempotencyRecord, key)
                    if existing is not None and existing.expires_at > utcnow():
                        if existing.fingerprint != fingerprint:
                            raise ApiError(422, "idempotency_key_reused", "同一个 Idempotency-Key 不能用于不同的请求")
                        return existing.result, True
                result = fn(session, *args)
                data = result.model_dump(mode="json") if result is not None else None
                if key is not None:
                    session.merge(IdempotencyRecord(
                        key=key, fingerprint=fingerprint, result=data, expires_at=utcnow() + timedelta(seconds=runtime.settings.idempotency_ttl_seconds),
                    ))
                return data, False
        except IntegrityError as error:
            raise ApiError(409, "name_conflict", "名称已存在或配置发生冲突，请刷新后重试") from error

    result, replayed = await run_db(operation, _pool=pulse_pool())
    response = api_response(result, 201 if created else 200)
    if replayed:
        response.headers["Idempotency-Replayed"] = "true"
    return response


def _endpoint_detail(session, endpoint_id):
    ep = endpoints.get_endpoint(session, endpoint_id)
    server = servers.get_server(session, ep.server_id)
    uptime = endpoints.uptime_24h_map(session, [ep.id])
    return endpoint_out(ep, server, uptime_24h=uptime.get(ep.id), checks=endpoints.get_checks(session, ep))


@router.get("/health/live")
async def live():
    return api_response({"status": "ok"})


@router.get("/health/ready")
async def ready(request: Request):
    runtime = request.app.state.pulse
    prober = runtime.snapshot()
    try:
        available = await run_db(lambda: db.session.scalar(select(literal(1))) == 1, _pool=pulse_pool())
    except Exception:
        available = False
    running = request.app.state.testing or (
        prober["running"] and not prober["last_error"] and not prober["apply_error"]
    )
    ok = available and running
    if prober["last_tick_at"]:
        prober["last_tick_at"] = prober["last_tick_at"].isoformat()
    return api_response({
        "status": "ok" if ok else ("degraded" if available else "down"),
        "db": {"ok": available},
        "prober": prober,
        "maintenance": {
            "last_run_at": runtime.last_maintenance_at.isoformat() if runtime.last_maintenance_at else None,
            "last_error": runtime.maintenance_error,
        },
    }, 200 if ok else 503, "操作成功" if ok else "Pulse 未就绪")


@router.get("/servers")
async def list_servers(
    q: str | None = Query(None, max_length=100),
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=500),
):
    def operation(session):
        rows, total = servers.list_servers(session, q=q, page=page, page_size=page_size)
        return Page[ServerWithCounts](items=[_with_counts(server, counts) for server, counts in rows],
                                      total=total, page=page, page_size=page_size)

    return await _read(operation)


@router.post("/servers", status_code=201)
async def create_server(payload: ServerIn, request: Request):
    return await _write(request, lambda session: _with_counts(
        servers.create_server(session, payload), servers.ZERO_COUNTS), created=True)


@router.get("/servers/{server_id}")
async def get_server(server_id: int):
    return await _read(lambda session: _with_counts(
        servers.get_server(session, server_id), servers.counts_for(session, server_id)))


@router.put("/servers/{server_id}")
async def update_server(server_id: int, payload: ServerIn, request: Request):
    def operation(session):
        server = servers.update_server(session, servers.get_server(session, server_id), payload)
        return _with_counts(server, servers.counts_for(session, server_id))

    return await _write(request, operation)


@router.delete("/servers/{server_id}")
async def delete_server(server_id: int, request: Request):
    return await _write(request, lambda session: servers.delete_server(
        session, servers.get_server(session, server_id)))


@router.post("/servers/{server_id}/endpoints", status_code=201)
async def create_endpoint(server_id: int, payload: EndpointIn, request: Request):
    def operation(session):
        ep = endpoints.create_endpoint(session, servers.get_server(session, server_id), payload)
        return _endpoint_detail(session, ep.id)

    return await _write(request, operation, created=True)


@router.get("/endpoints")
async def list_endpoints(
    status: Literal["up", "down", "pending", "paused"] | None = None,
    server_id: int | None = None,
    q: str | None = Query(None, max_length=100),
):
    def operation(session):
        rows = endpoints.list_endpoints(session, status=status, server_id=server_id, q=q or None)
        uptime = endpoints.uptime_24h_map(session, [ep.id for ep, _ in rows])
        return [endpoint_out(ep, server, uptime_24h=uptime.get(ep.id)) for ep, server in rows]

    return await _read(operation)


@router.get("/endpoints/{endpoint_id}")
async def get_endpoint(endpoint_id: int):
    return await _read(_endpoint_detail, endpoint_id)


@router.put("/endpoints/{endpoint_id}")
async def update_endpoint(endpoint_id: int, payload: EndpointIn, request: Request):
    def operation(session):
        ep = endpoints.update_endpoint(session, endpoints.get_endpoint(session, endpoint_id), payload)
        return _endpoint_detail(session, ep.id)

    return await _write(request, operation)


@router.delete("/endpoints/{endpoint_id}")
async def delete_endpoint(endpoint_id: int, request: Request):
    def operation(session):
        endpoints.get_endpoint(session, endpoint_id)
        endpoints.delete_endpoints(session, Endpoint.id == endpoint_id)

    return await _write(request, operation)


@router.post("/endpoints/{endpoint_id}/probe")
async def probe_now(endpoint_id: int, request: Request):
    runtime = request.app.state.pulse

    def load():
        session = db.session()
        ep = endpoints.get_endpoint(session, endpoint_id)
        if not ep.enabled or not servers.get_server(session, ep.server_id).enabled:
            raise ApiError(409, "probe_paused", "服务器或端点已暂停")
        return load_endpoints(session, [endpoint_id])[0]

    if not runtime.reserve(endpoint_id):
        raise ApiError(409, "probe_running", "端点正在探测或探测队列已满，请稍后重试")
    try:
        endpoint = await run_db(load, _pool=pulse_pool())
        deps = make_http_deps(runtime.settings.prober_concurrency)
        try:
            result = await run_round(endpoint, deps)
        finally:
            await deps.close()
        if result is None:
            raise ApiError(409, "no_checks", "端点没有可运行的检查")
        applied = await run_db(store_results, runtime.write_lock, [result], _pool=pulse_pool())
        if endpoint_id not in applied:
            raise ApiError(409, "stale_probe", "探测期间端点已变更，请重试")
        runtime.request_notifications()
    finally:
        runtime.release(endpoint_id)

    def response(session):
        return ProbeNowOut(
            endpoint=_endpoint_detail(session, endpoint_id),
            result=ProbeResultOut(ok=result.ok, latency_ms=result.latency_ms, message=result.message,
                                  details=result.details),
        )

    return await _read(response)


@router.get("/endpoints/{endpoint_id}/history")
async def history(
    endpoint_id: int, hours: int = Query(24, ge=1, le=168), points: int = Query(400, ge=50, le=2000),
):
    def operation(session):
        endpoints.get_endpoint(session, endpoint_id)
        return endpoints.history(session, endpoint_id, hours=hours, points=points)

    return await _read(operation)


@router.get("/endpoints/{endpoint_id}/stats")
async def stats(endpoint_id: int):
    def operation(session):
        endpoints.get_endpoint(session, endpoint_id)
        return endpoints.stats(session, endpoint_id)

    return await _read(operation)


@router.get("/incidents")
async def list_incidents(
    status: Literal["active", "resolved", "all"] = "active",
    server_id: int | None = None,
    endpoint_id: int | None = None,
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=500),
):
    def operation(session):
        items, total = incidents.list_incidents(session, status=status, server_id=server_id,
                                               endpoint_id=endpoint_id, page=page, page_size=page_size)
        return Page[IncidentOut](items=items, total=total, page=page, page_size=page_size)

    return await _read(operation)
