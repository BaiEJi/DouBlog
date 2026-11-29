"""MySQL 检查：真实登录并执行 SELECT 1。"""

from typing import Literal

import aiomysql
import pymysql.err

from app.pulse.checks.base import CheckConfig, CheckDeps, CheckFailed, checker, conn_error, root_os_error


class MysqlCheck(CheckConfig):
    type: Literal["mysql"] = "mysql"
    user: str = "root"
    password: str = ""
    database: str = ""


# 常见错误码 → 用户能看懂的原因
_OPERATIONAL_HINTS = {
    1045: "认证失败（用户名或密码错误）",
    1049: "数据库不存在",
    1130: "该主机不允许连接（host not allowed）",
    1040: "连接数已满（too many connections）",
    1053: "服务器处于只读/关闭状态（server shutdown in progress）",
}


@checker(MysqlCheck)
async def run_mysql(cfg: MysqlCheck, host: str, port: int | None, timeout_s: float, deps: CheckDeps) -> None:
    timeout_ms = int(timeout_s * 1000)
    try:
        conn = await aiomysql.connect(
            host=host,
            port=port,
            user=cfg.user,
            password=cfg.password,
            db=cfg.database or None,
            connect_timeout=timeout_s,
        )
    except pymysql.err.OperationalError as e:
        code = e.args[0] if e.args else None
        root = root_os_error(e)
        if code == 2003 and root is not None:  # Can't connect：真实原因（拒绝/解析失败…）在异常链里
            raise conn_error(root, host, timeout_ms) from e
        hint = _OPERATIONAL_HINTS.get(code)
        raise CheckFailed(hint or f"MySQL 错误：{e.args[1] if len(e.args) > 1 else e}"[:300]) from e
    except pymysql.err.MySQLError as e:
        raise CheckFailed(f"MySQL 错误：{e}"[:300]) from e
    except OSError as e:
        raise conn_error(e, host, timeout_ms) from e

    try:
        async with conn.cursor() as cur:
            await cur.execute("SELECT 1")
            row = await cur.fetchone()
            if not row or row[0] != 1:
                raise CheckFailed("SELECT 1 未返回预期结果")
    except pymysql.err.MySQLError as e:
        raise CheckFailed(f"MySQL 错误：{e}"[:300]) from e
    finally:
        conn.close()
