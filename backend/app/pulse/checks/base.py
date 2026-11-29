"""验活方式注册表。

新增一种验活方式只需两步：定义一个 CheckConfig 子类（type 字段为字面量类型、
带默认值），再用 @checker(该子类) 装饰一个协程 run(cfg, host, port, timeout_s, deps)。
检查不通过时抛 CheckFailed，execute() 会统一转成 CheckResult。
"""

import asyncio
import ipaddress
import re
import socket
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, ClassVar

import aiohttp
from pydantic import BaseModel, ConfigDict

TIMEOUT_MIN_MS = 100
TIMEOUT_MAX_MS = 120_000
MAX_CHECKS_PER_ENDPOINT = 20


class CheckFailed(Exception):
    """检查未通过。message 会原样展示给用户，所以要写成能看懂的原因。"""


@dataclass(slots=True, frozen=True)
class CheckResult:
    ok: bool
    latency_ms: int
    message: str = ""


@dataclass(slots=True, frozen=True)
class CheckSpec:
    """一次探测里用到的检查（配置已校验、已冻结）。"""

    id: int
    type: str
    config: "CheckConfig"
    timeout_ms: int


@dataclass(slots=True)
class CheckDeps:
    """所有检查共享的客户端。连接池复用，避免每轮探测都重新握手。"""

    http: aiohttp.ClientSession  # 校验 TLS 证书
    http_insecure: aiohttp.ClientSession  # 不校验证书（自签名）

    ping_gate: asyncio.Semaphore = field(default_factory=lambda: asyncio.Semaphore(64))

    async def close(self) -> None:
        await self.http.close()
        await self.http_insecure.close()


class CheckConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    type: str
    requires_port: ClassVar[bool] = True

    def target(self, host: str, port: int | None) -> str:
        """给人看的目标描述，如 10.0.0.1:8080。"""
        return f"{host}:{port}" if port is not None else host


Runner = Callable[[CheckConfig, str, "int | None", float, CheckDeps], Awaitable[None]]

CHECK_TYPES: dict[str, type[CheckConfig]] = {}
RUNNERS: dict[str, Runner] = {}


def checker(cls: type[CheckConfig]) -> Callable[[Runner], Runner]:
    def decorate(runner: Runner) -> Runner:
        key = cls.model_fields["type"].default
        if key in CHECK_TYPES:
            raise RuntimeError(f"验活方式重复注册：{key}")
        CHECK_TYPES[key] = cls
        RUNNERS[key] = runner
        return runner

    return decorate


def parse_check(type_: str, config: dict[str, Any] | None) -> CheckConfig:
    cls = CHECK_TYPES.get(type_)
    if cls is None:
        raise ValueError(f"不支持的验活方式：{type_}")
    return cls.model_validate(config or {})


def now_ms(since: float) -> int:
    return max(0, round((time.perf_counter() - since) * 1000))


async def execute(spec: CheckSpec, host: str, port: int | None, deps: CheckDeps) -> CheckResult:
    """执行一个检查。无论检查器内部出什么问题，都一定在限定时间内返回一个结果。"""
    since = time.perf_counter()
    timeout_s = spec.timeout_ms / 1000
    try:
        if spec.config.requires_port and port is None:
            raise CheckFailed("该验活方式需要端口")
        runner = RUNNERS[spec.type]
        # 检查器自己负责精确超时；这里再套一层硬超时，兜住任何不守时的实现
        await asyncio.wait_for(runner(spec.config, host, port, timeout_s, deps), timeout_s + 2.0)
    except CheckFailed as e:
        return CheckResult(False, now_ms(since), str(e))
    except asyncio.TimeoutError:
        return CheckResult(False, now_ms(since), f"超时（>{spec.timeout_ms}ms）")
    except asyncio.CancelledError:
        raise
    except Exception as e:  # noqa: BLE001 — 单个检查器的 bug 不能拖垮调度
        return CheckResult(False, now_ms(since), f"检查器异常：{type(e).__name__}")
    return CheckResult(True, now_ms(since))


def exception_chain(e: BaseException) -> list[BaseException]:
    """收集异常链上的所有异常（由外到内，优先沿 __cause__，去重）。

    客户端库（aiohttp、aiomysql、redis-py）会把真实原因（连接被拒绝 / 证书校验失败 / 域名解析失败）
    包在链条深处，外层异常的文案里往往没有，所以翻译错误时必须把整条链翻一遍。
    """
    out: list[BaseException] = []
    seen: set[int] = set()
    stack = [e]
    while stack:
        cur = stack.pop()
        if cur is None or id(cur) in seen:
            continue
        seen.add(id(cur))
        out.append(cur)
        stack.append(cur.__context__)  # 后进先出：先走 __cause__ 分支
        stack.append(cur.__cause__)
    return out


def root_os_error(e: BaseException) -> OSError | None:
    """异常链里最底层（最具体）的 OSError。"""
    errors = [c for c in exception_chain(e) if isinstance(c, OSError)]
    return errors[-1] if errors else None


def conn_error(e: OSError, host: str, timeout_ms: int) -> CheckFailed:
    """把操作系统连接异常翻译成用户看得懂的原因。"""
    if isinstance(e, socket.gaierror):
        return CheckFailed(f"域名解析失败：{host}")
    if isinstance(e, ConnectionRefusedError):
        return CheckFailed("连接被拒绝（端口未监听）")
    if isinstance(e, ConnectionResetError):
        return CheckFailed("连接被重置")
    if isinstance(e, (TimeoutError, asyncio.TimeoutError)):
        return CheckFailed(f"连接超时（>{timeout_ms}ms）")
    return CheckFailed(f"无法连接：{e.strerror or e}"[:300])


_HOSTNAME_RE = re.compile(r"^(?!-)[a-z0-9_-]{1,63}(?<!-)(\.(?!-)[a-z0-9_-]{1,63}(?<!-))*$")


def normalize_host(host: str) -> str:
    """host 只能是 IP 或域名：不允许 URL、端口、用户名，也不允许以 - 开头（防止被当成命令行参数）。"""
    h = host.strip().lower().rstrip(".")
    if not h or len(h) > 253:
        raise ValueError("host 不能为空且不能超过 253 个字符")
    try:
        ipaddress.ip_address(h)
        return h
    except ValueError:
        pass
    if not _HOSTNAME_RE.fullmatch(h):
        raise ValueError("host 必须是 IP 或域名，不能包含协议、端口、路径或用户名")
    return h


def make_http_deps(concurrency: int) -> CheckDeps:
    """探活专用 HTTP 客户端。

    trust_env=False（aiohttp 默认）：绝不走环境变量里的代理，否则探活结果不可信。
    DNS 结果在连接器里缓存 5 分钟，避免每轮探测都做一次解析。
    """
    options: dict[str, Any] = {"trust_env": False, "headers": {"User-Agent": "Pulse/0.1"}}
    return CheckDeps(
        http=aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(limit=concurrency, ttl_dns_cache=300, keepalive_timeout=30),
            **options,
        ),
        http_insecure=aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(
                limit=concurrency, ttl_dns_cache=300, keepalive_timeout=30, ssl=False
            ),
            **options,
        ),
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
    "checker",
    "conn_error",
    "exception_chain",
    "execute",
    "make_http_deps",
    "normalize_host",
    "parse_check",
    "root_os_error",
]
