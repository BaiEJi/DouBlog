"""PostgreSQL 检查：真实登录并执行 SELECT 1。"""

from typing import Literal

import asyncpg

from app.pulse.checks.base import CheckConfig, CheckDeps, CheckFailed, checker, conn_error


class PostgresCheck(CheckConfig):
    type: Literal["postgres"] = "postgres"
    user: str = "postgres"
    password: str = ""
    database: str = "postgres"


@checker(PostgresCheck)
async def run_postgres(
    cfg: PostgresCheck, host: str, port: int | None, timeout_s: float, deps: CheckDeps
) -> None:
    timeout_ms = int(timeout_s * 1000)
    try:
        conn = await asyncpg.connect(
            host=host,
            port=port,
            user=cfg.user,
            password=cfg.password or None,
            database=cfg.database,
            timeout=timeout_s,
            command_timeout=timeout_s,
        )
    except asyncpg.exceptions.InvalidPasswordError as e:
        raise CheckFailed("认证失败（用户名或密码错误）") from e
    except asyncpg.exceptions.InvalidAuthorizationSpecificationError as e:
        raise CheckFailed("认证失败（该用户不允许从当前地址登录）") from e
    except asyncpg.exceptions.InvalidCatalogNameError as e:
        raise CheckFailed(f"数据库不存在：{cfg.database}") from e
    except asyncpg.exceptions.TooManyConnectionsError as e:
        raise CheckFailed("连接数已满（too many connections）") from e
    except asyncpg.exceptions.CannotConnectNowError as e:
        raise CheckFailed("数据库正在启动，暂不接受连接") from e
    except asyncpg.PostgresError as e:
        raise CheckFailed(f"PostgreSQL 错误：{e.message}"[:300]) from e
    except OSError as e:
        raise conn_error(e, host, timeout_ms) from e

    try:
        if await conn.fetchval("SELECT 1") != 1:
            raise CheckFailed("SELECT 1 未返回预期结果")
    except TimeoutError as e:
        raise CheckFailed(f"查询超时（>{timeout_ms}ms）") from e
    except asyncpg.PostgresError as e:
        raise CheckFailed(f"PostgreSQL 错误：{e.message}"[:300]) from e
    finally:
        await conn.close()
