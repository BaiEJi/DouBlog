"""HTTP 检查：发请求，按状态码范围（可选：响应关键字）判定。不跟随重定向。

用 aiohttp 而不是 httpx：它带 C 解析器，实测单次请求的 CPU 开销约为 httpx 的 1/4
（0.55ms 对 2.0ms）。成百上千个 HTTP 探测时这是单进程探测吞吐的主要决定因素之一。
"""

import re
import ssl
from typing import Annotated, Any, ClassVar, Literal

import aiohttp
from pydantic import BeforeValidator, Field, model_validator

from app.pulse.checks.base import CheckConfig, CheckDeps, CheckFailed, checker, conn_error, exception_chain

# 关键字匹配最多读取 1MiB 响应体，避免大文件占满内存
MAX_BODY_BYTES = 1 << 20

_STATUS_RE = re.compile(r"\s*(\d{3})(?:\s*-\s*(\d{3}))?\s*")


def _status_range(v: Any) -> tuple[int, int]:
    """接受 200、"200"、"200-299" 或 [200, 299]，统一成 (下限, 上限)。"""
    if isinstance(v, (list, tuple)) and len(v) == 2:
        lo, hi = v
    elif isinstance(v, int) and not isinstance(v, bool):
        lo = hi = v
    elif isinstance(v, str):
        m = _STATUS_RE.fullmatch(v)
        if not m:
            raise ValueError(f'状态码应写成 200 或 "200-299"：{v!r}')
        lo, hi = int(m.group(1)), int(m.group(2) or m.group(1))
    else:
        raise ValueError('状态码应写成 200 或 "200-299"')
    if not (100 <= lo <= hi <= 599):
        raise ValueError(f"状态码范围无效：{v!r}")
    return (lo, hi)


StatusRange = Annotated[tuple[int, int], BeforeValidator(_status_range)]


class HttpCheck(CheckConfig):
    type: Literal["http"] = "http"
    requires_port: ClassVar[bool] = False  # 不填端口时用 scheme 默认端口

    method: Literal["GET", "HEAD"] = "GET"
    scheme: Literal["http", "https"] = "http"
    path: str = "/"
    # 反向代理按 Host 分流时使用
    host_header: str = ""
    expected_statuses: list[StatusRange] = Field(default=[(200, 399)], min_length=1, max_length=20)
    contains: str = ""
    verify_tls: bool = True

    @model_validator(mode="after")
    def _validate(self) -> "HttpCheck":
        if not self.path.startswith("/"):
            raise ValueError("path 必须以 / 开头")
        if self.method == "HEAD" and self.contains:
            raise ValueError("HEAD 请求没有响应体，不能同时配置关键字")
        if any(ch.isspace() for ch in self.host_header):
            raise ValueError("host_header 不能包含空白字符")
        return self

    def url(self, host: str, port: int | None) -> str:
        h = f"[{host}]" if ":" in host else host  # IPv6 字面量要加方括号
        default_port = 443 if self.scheme == "https" else 80
        return f"{self.scheme}://{h}:{port or default_port}{self.path}"

    def target(self, host: str, port: int | None) -> str:
        return self.url(host, port)

    def match_status(self, code: int) -> bool:
        return any(lo <= code <= hi for lo, hi in self.expected_statuses)

    @property
    def status_label(self) -> str:
        return ", ".join(str(lo) if lo == hi else f"{lo}-{hi}" for lo, hi in self.expected_statuses)


def _request_error(e: Exception, host: str, timeout_ms: int) -> CheckFailed:
    if isinstance(e, TimeoutError):
        return CheckFailed(f"请求超时（>{timeout_ms}ms）")
    chain = exception_chain(e)
    if isinstance(e, aiohttp.ClientConnectorCertificateError) or any(
        isinstance(c, ssl.SSLCertVerificationError) for c in chain
    ):
        return CheckFailed("TLS 证书校验失败（自签名证书可关闭「校验证书」）")
    # 真实原因（拒绝 / 解析失败…）在异常链底层；跳过 SSL 类错误，它们单独处理
    os_err = next(
        (c for c in reversed(chain) if isinstance(c, OSError) and not isinstance(c, ssl.SSLError)), None
    )
    if os_err is not None:
        return conn_error(os_err, host, timeout_ms)
    ssl_error = next((c for c in chain if isinstance(c, ssl.SSLError)), None)
    if ssl_error is not None:
        return CheckFailed(f"TLS 握手失败：{ssl_error}"[:300])
    return CheckFailed(f"请求失败：{e}"[:300])


@checker(HttpCheck)
async def run_http(cfg: HttpCheck, host: str, port: int | None, timeout_s: float, deps: CheckDeps) -> None:
    session = deps.http if cfg.verify_tls else deps.http_insecure
    headers = {"Host": cfg.host_header} if cfg.host_header else None
    timeout_ms = int(timeout_s * 1000)
    try:
        async with session.request(
            cfg.method,
            cfg.url(host, port),
            headers=headers,
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=timeout_s),
        ) as resp:
            status = resp.status
            if not cfg.match_status(status):
                reason = f" {resp.reason}" if resp.reason else ""
                raise CheckFailed(f"HTTP {status}{reason}，期望 {cfg.status_label}")
            if cfg.contains:
                body = bytearray()
                while len(body) < MAX_BODY_BYTES:
                    chunk = await resp.content.read(MAX_BODY_BYTES - len(body))
                    if not chunk:
                        break
                    body += chunk
                if cfg.contains not in body.decode("utf-8", errors="ignore"):
                    raise CheckFailed(f"HTTP {status}，响应内容不含关键字「{cfg.contains}」")
    except TimeoutError as e:
        raise _request_error(e, host, timeout_ms) from e
    except aiohttp.ClientError as e:
        raise _request_error(e, host, timeout_ms) from e
