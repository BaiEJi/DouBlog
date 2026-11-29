"""Redis 检查：建立连接（可带密码）并执行 PING。"""

from typing import Literal

from redis.asyncio import Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.exceptions import AuthenticationError, RedisError
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from app.pulse.checks.base import CheckConfig, CheckDeps, CheckFailed, checker, conn_error, root_os_error


class RedisCheck(CheckConfig):
    type: Literal["redis"] = "redis"
    password: str = ""


@checker(RedisCheck)
async def run_redis(cfg: RedisCheck, host: str, port: int | None, timeout_s: float, deps: CheckDeps) -> None:
    client = Redis(
        host=host,
        port=port,
        password=cfg.password or None,
        socket_connect_timeout=timeout_s,
        socket_timeout=timeout_s,
        # redis-py 8 默认带指数退避重试；探活要单次定论
        retry=Retry(NoBackoff(), 0),
    )
    try:
        await client.ping()
    except AuthenticationError as e:
        # 服务端原文（如 HELLO ... AUTH ...）太长，只给结论
        raise CheckFailed("认证失败（密码错误或未提供密码）") from e
    except (RedisConnectionError, RedisTimeoutError) as e:
        # redis-py 的文案里不带原因（如 "Connect call failed"），真实原因在异常链底层
        os_error = root_os_error(e)
        if os_error is not None:
            raise conn_error(os_error, host, int(timeout_s * 1000)) from e
        if "timed out" in str(e).lower() or "timeout" in str(e).lower():
            raise CheckFailed(f"连接超时（>{int(timeout_s * 1000)}ms）") from e
        raise CheckFailed(f"连接失败：{e}"[:300]) from e
    except RedisError as e:
        raise CheckFailed(f"Redis 错误：{e}"[:300]) from e
    finally:
        try:
            await client.aclose()
        except Exception:  # noqa: BLE001 — 关闭失败的细节不影响探测结论
            pass
