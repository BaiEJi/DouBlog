"""ICMP 检查：调用系统 ping（普通用户即可，不需要 raw socket 权限）。"""

import asyncio
import locale
import math
import os
import re
import shutil
import sys
from typing import ClassVar, Literal

from app.pulse.checks.base import CheckConfig, CheckDeps, CheckFailed, checker, normalize_host

# ping 是子进程，限制同时运行的数量，防止大量 ICMP 检查时 fork 风暴
_WINDOWS_REPLY = re.compile(r"ttl=|\btime[=<]\s*\d+\s*ms|时间[=<]\s*\d+\s*ms", re.I)
_DNS_HINTS = ("not known", "does not resolve", "name or service", "nor servname provided")


class IcmpCheck(CheckConfig):
    type: Literal["icmp"] = "icmp"
    requires_port: ClassVar[bool] = False


def _ping_binary() -> str | None:
    return shutil.which("ping")


@checker(IcmpCheck)
async def run_icmp(cfg: IcmpCheck, host: str, port: int | None, timeout_s: float, deps: CheckDeps) -> None:
    ping = _ping_binary()
    if ping is None:
        raise CheckFailed("当前系统没有 ping 命令，无法执行 ICMP 检查")
    try:
        safe_host = normalize_host(host)
    except ValueError:
        raise CheckFailed(f"host 非法：{host!r}") from None

    # -W 单位是秒且只接受整数；强制英文输出以便解析
    wait_s = str(max(1, math.ceil(timeout_s)))
    env = {**os.environ, "LC_ALL": "C", "LANG": "C"}
    if os.name == "nt":
        args = ("-n", "1", "-w", str(max(1, math.ceil(timeout_s * 1000))))
    elif sys.platform == "darwin":
        args = ("-c", "1", "-n", "-W", str(max(1, math.ceil(timeout_s * 1000))))
    else:
        args = ("-c", "1", "-n", "-W", wait_s)
    async with deps.ping_gate:
        proc = await asyncio.create_subprocess_exec(
            ping,
            *args,
            safe_host,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            env=env,
        )
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout_s + 2.0)
        except asyncio.CancelledError:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
            raise
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            raise CheckFailed(f"超时（>{int(timeout_s * 1000)}ms）") from None

    text = out.decode(locale.getpreferredencoding(False) if os.name == "nt" else "utf-8", errors="replace")
    if proc.returncode != 0 or (os.name == "nt" and not _WINDOWS_REPLY.search(text)):
        lowered = text.lower()
        if any(hint.lower() in lowered for hint in _DNS_HINTS):
            raise CheckFailed(f"域名解析失败：{safe_host}")
        if "transmit failed" in lowered or "常规故障" in lowered:
            raise CheckFailed("Windows 无法发出 ICMP 请求，请检查本机网络策略")
        if "unreachable" in lowered:
            raise CheckFailed("目标不可达")
        if proc.returncode == 2:
            raise CheckFailed(
                f"ping 执行失败：{text.strip().splitlines()[-1] if text.strip() else '未知错误'}"
            )
        raise CheckFailed("无响应（100% 丢包）")
