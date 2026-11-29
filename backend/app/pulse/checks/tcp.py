"""TCP 连接检查：能完成三次握手即视为存活。"""

import asyncio
from typing import Literal

from app.pulse.checks.base import CheckConfig, CheckDeps, checker, conn_error


class TcpCheck(CheckConfig):
    type: Literal["tcp"] = "tcp"


@checker(TcpCheck)
async def run_tcp(cfg: TcpCheck, host: str, port: int | None, timeout_s: float, deps: CheckDeps) -> None:
    try:
        _reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout_s)
    except OSError as e:
        raise conn_error(e, host, int(timeout_s * 1000)) from e
    try:
        writer.close()
        await asyncio.wait_for(writer.wait_closed(), 1.0)
    except Exception:  # noqa: BLE001 — 关闭失败的细节不影响探测结论
        pass
