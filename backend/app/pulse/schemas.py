"""API 请求/响应模型。"""

from datetime import datetime
from typing import Annotated, Any, Generic, TypeVar

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints, model_validator
from pydantic import ValidationError as PydanticValidationError

from app.pulse.checks import (
    CHECK_TYPES,
    MAX_CHECKS_PER_ENDPOINT,
    TIMEOUT_MAX_MS,
    TIMEOUT_MIN_MS,
    normalize_host,
    parse_check,
)
from app.pulse.models import Check, Endpoint, Server

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
Description = Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)]
CheckName = Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)]


def _host(value: str) -> str:
    try:
        return normalize_host(value)
    except ValueError as e:
        raise ValueError(str(e)) from None


# 注意：普通函数直接放进 Annotated 会被 Pydantic 静默忽略，必须显式包成 AfterValidator
Host = Annotated[str, StringConstraints(max_length=253), AfterValidator(_host)]


def row_values(obj: object) -> dict[str, Any]:
    """ORM 行 → {列名: 值}，用于把行数据灌进响应模型（会经过完整的模型校验）。"""
    return {c.name: getattr(obj, c.name) for c in type(obj).__table__.columns}


# ---------- 服务器 ----------


class ServerIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Name
    host: Host
    description: Description = ""
    enabled: bool = True


class ServerOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    host: str
    description: str
    enabled: bool
    created_at: datetime
    updated_at: datetime


class ServerWithCounts(ServerOut):
    endpoints_total: int = 0
    endpoints_up: int = 0
    endpoints_down: int = 0
    endpoints_pending: int = 0
    endpoints_paused: int = 0


class ServerBrief(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    host: str
    enabled: bool


# ---------- 端点与验活检查 ----------


class CheckIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: int | None = None  # 带 id = 更新已有检查；不带 = 新增
    name: CheckName = ""
    type: str
    config: dict[str, Any] = Field(default_factory=dict)
    timeout_ms: int = Field(default=5000, ge=TIMEOUT_MIN_MS, le=TIMEOUT_MAX_MS)

    @model_validator(mode="after")
    def _config_matches_type(self) -> "CheckIn":
        try:
            parse_check(self.type, self.config)
        except PydanticValidationError as e:
            parts = []
            for err in e.errors(include_url=False):
                loc = ".".join(str(p) for p in err["loc"])
                msg = err["msg"].removeprefix("Value error, ")
                parts.append(f"{loc}: {msg}" if loc else msg)
            raise ValueError("；".join(parts)[:500]) from None
        except ValueError as e:
            raise ValueError(str(e)) from None
        return self


class EndpointIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Name
    port: Annotated[int, Field(ge=1, le=65535)] | None = None
    enabled: bool = True
    interval_seconds: int = Field(default=30, ge=5, le=86400)
    failure_threshold: int = Field(default=3, ge=1, le=100)
    success_threshold: int = Field(default=1, ge=1, le=100)
    checks: list[CheckIn] = Field(min_length=1, max_length=MAX_CHECKS_PER_ENDPOINT)

    @model_validator(mode="after")
    def _port_for_checks(self) -> "EndpointIn":
        needs = sorted({c.type for c in self.checks if CHECK_TYPES[c.type].requires_port})
        if self.port is None and needs:
            raise ValueError(f"验活方式 {', '.join(needs)} 需要填写端口")
        return self


class CheckOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    type: str
    config: dict[str, Any]
    timeout_ms: int
    last_ok: bool | None
    last_latency_ms: int | None
    last_message: str
    last_checked_at: datetime | None
    target: str = ""  # 给人看的目标，如 http://10.0.0.1:8080/health


class EndpointOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    server_id: int
    name: str
    port: int | None
    enabled: bool
    interval_seconds: int
    failure_threshold: int
    success_threshold: int
    # 对外状态：端点或所属服务器被停用时一律显示 paused
    status: str
    consecutive_failures: int
    consecutive_successes: int
    latency_ms: int | None
    last_message: str
    last_checked_at: datetime | None
    status_changed_at: datetime | None
    version: int
    created_at: datetime
    updated_at: datetime

    server: ServerBrief
    uptime_24h: float | None = None  # 百分比；没有数据时为 null
    checks: list[CheckOut] | None = None  # 仅详情接口返回


def check_out(check: Check, host: str, port: int | None) -> CheckOut:
    data = row_values(check)
    try:
        target = parse_check(check.type, check.config).target(host, port)
    except ValueError:
        target = f"{host}:{port}" if port is not None else host
    data["target"] = target
    return CheckOut.model_validate(data)


def endpoint_out(
    ep: Endpoint,
    server: Server,
    *,
    uptime_24h: float | None = None,
    checks: list[Check] | None = None,
) -> EndpointOut:
    data = row_values(ep)
    data["status"] = ep.status if (ep.enabled and server.enabled) else "paused"
    data["server"] = ServerBrief.model_validate(server)
    data["uptime_24h"] = uptime_24h
    data["checks"] = None if checks is None else [check_out(c, server.host, ep.port) for c in checks]
    return EndpointOut.model_validate(data)


# ---------- 探测历史 / 统计 ----------


class HistoryPoint(BaseModel):
    t: datetime
    ok: bool  # 聚合点：这一桶内全部成功
    latency_ms: int  # 聚合点：平均延迟
    n: int = 1  # 聚合点包含的原始记录数


class WindowStat(BaseModel):
    total: int
    up: int
    uptime: float | None = None  # 百分比
    avg_latency_ms: int | None = None


class DailyStat(BaseModel):
    date: str  # YYYY-MM-DD
    total: int
    up: int
    uptime: float | None = None


class ProbeResultOut(BaseModel):
    ok: bool
    latency_ms: int
    message: str
    details: list[dict[str, Any]]


class ProbeNowOut(BaseModel):
    result: ProbeResultOut
    endpoint: EndpointOut


class EndpointStatsOut(BaseModel):
    h24: WindowStat
    d7: WindowStat
    d30: WindowStat
    daily: list[DailyStat]
    open_incident_id: int | None


# ---------- 事件 ----------


class IncidentEndpointBrief(BaseModel):
    id: int
    name: str
    port: int | None


class IncidentServerBrief(BaseModel):
    id: int
    name: str
    host: str


class IncidentOut(BaseModel):
    id: int
    endpoint_id: int
    started_at: datetime
    ended_at: datetime | None
    message: str
    close_reason: str
    endpoint: IncidentEndpointBrief
    server: IncidentServerBrief


# ---------- 分页 ----------


T = TypeVar('T')

class Page(BaseModel, Generic[T]):
    items: list[T]
    total: int
    page: int
    page_size: int
