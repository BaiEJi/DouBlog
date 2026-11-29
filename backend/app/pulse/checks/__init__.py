"""验活方式注册表。对外只用 app.pulse.checks.* 这一层。"""

from app.pulse.checks import http, icmp, mysql, postgres, redis, tcp  # noqa: F401 — 导入即注册
from app.pulse.checks.base import (
    CHECK_TYPES,
    MAX_CHECKS_PER_ENDPOINT,
    TIMEOUT_MAX_MS,
    TIMEOUT_MIN_MS,
    CheckConfig,
    CheckDeps,
    CheckFailed,
    CheckResult,
    CheckSpec,
    conn_error,
    execute,
    make_http_deps,
    normalize_host,
    parse_check,
)

__all__ = [
    "CHECK_TYPES",
    "MAX_CHECKS_PER_ENDPOINT",
    "TIMEOUT_MAX_MS",
    "TIMEOUT_MIN_MS",
    "CheckConfig",
    "CheckDeps",
    "CheckFailed",
    "CheckResult",
    "CheckSpec",
    "conn_error",
    "execute",
    "make_http_deps",
    "normalize_host",
    "parse_check",
]
