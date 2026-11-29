"""ORM 模型（DouBlog SQLite / PostgreSQL）。

层级：servers(服务器) → endpoints(端口/端点) → checks(验活方式，一个端点可配多个)。
probes 是每轮探测的原始记录（短期保留），endpoint_stats_hourly 是按小时聚合（长期保留）。
"""

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Identity,
    Index,
    Integer,
    JSON,
    SmallInteger,
    String,
    Text,
    UniqueConstraint,
    func,
    text,
)
from app.db import Base
from sqlalchemy.types import TypeDecorator
from sqlalchemy.orm import Mapped, mapped_column, relationship

class UTCDateTime(TypeDecorator):
    """SQLite omits timezone offsets. Both databases expose UTC to callers."""

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)


def _pk() -> Mapped[int]:
    return mapped_column(BigInteger().with_variant(Integer(), "sqlite"), Identity(), primary_key=True)


def _created() -> Mapped[datetime]:
    return mapped_column(UTCDateTime(), server_default=func.now(), nullable=False)


def _updated() -> Mapped[datetime]:
    return mapped_column(
        UTCDateTime(), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class Server(Base):
    __tablename__ = "pulse_servers"

    id: Mapped[int] = _pk()
    name: Mapped[str] = mapped_column(Text, unique=True)
    host: Mapped[str] = mapped_column(Text)
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("true"))
    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = _updated()

    endpoints: Mapped[list["Endpoint"]] = relationship(
        back_populates="server", passive_deletes=True, order_by="Endpoint.id"
    )


class Endpoint(Base):
    __tablename__ = "pulse_endpoints"
    __table_args__ = (
        UniqueConstraint("server_id", "name"),
        CheckConstraint("port IS NULL OR port BETWEEN 1 AND 65535", name="port_range"),
        CheckConstraint("interval_seconds BETWEEN 5 AND 86400", name="interval_range"),
        CheckConstraint("failure_threshold BETWEEN 1 AND 100", name="failure_threshold_range"),
        CheckConstraint("success_threshold BETWEEN 1 AND 100", name="success_threshold_range"),
        CheckConstraint("status IN ('pending', 'up', 'down', 'paused')", name="status_values"),
        # 调度器只扫启用中的行
        Index("ix_pulse_endpoints_due", "next_probe_at", postgresql_where=text("enabled"), sqlite_where=text("enabled")),
    )

    id: Mapped[int] = _pk()
    server_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("pulse_servers.id", ondelete="CASCADE"), nullable=False
    )
    name: Mapped[str] = mapped_column(Text)
    port: Mapped[int | None] = mapped_column(Integer)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("true"))

    interval_seconds: Mapped[int] = mapped_column(Integer, default=30, server_default=text("30"))
    # 连续失败多少轮才判掉线 / 连续成功多少轮才判恢复（防抖）
    failure_threshold: Mapped[int] = mapped_column(SmallInteger, default=3, server_default=text("3"))
    success_threshold: Mapped[int] = mapped_column(SmallInteger, default=1, server_default=text("1"))

    # 由探测结果维护的运行态
    status: Mapped[str] = mapped_column(Text, default="pending", server_default=text("'pending'"))
    consecutive_failures: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    consecutive_successes: Mapped[int] = mapped_column(Integer, default=0, server_default=text("0"))
    latency_ms: Mapped[int | None] = mapped_column(Integer)
    last_message: Mapped[str] = mapped_column(Text, default="", server_default="")
    last_checked_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    status_changed_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    next_probe_at: Mapped[datetime] = mapped_column(
        UTCDateTime(), server_default=func.now(), nullable=False
    )
    # 配置每改一次 +1；探测结果带着发起时的版本号回来，版本不符则丢弃，避免旧配置的结果覆盖新配置
    version: Mapped[int] = mapped_column(Integer, default=1, server_default=text("1"))

    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = _updated()

    server: Mapped[Server] = relationship(back_populates="endpoints")
    checks: Mapped[list["Check"]] = relationship(
        back_populates="endpoint", passive_deletes=True, order_by="Check.id", cascade="all, delete-orphan"
    )


class Check(Base):
    __tablename__ = "pulse_checks"
    __table_args__ = (
        CheckConstraint("timeout_ms BETWEEN 100 AND 120000", name="timeout_range"),
        Index("ix_pulse_checks_endpoint_id", "endpoint_id"),
    )

    id: Mapped[int] = _pk()
    endpoint_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("pulse_endpoints.id", ondelete="CASCADE"), nullable=False
    )
    name: Mapped[str] = mapped_column(Text, default="", server_default="")
    type: Mapped[str] = mapped_column(Text)
    config: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict, server_default="{}")
    timeout_ms: Mapped[int] = mapped_column(Integer, default=5000, server_default=text("5000"))

    # 最近一次结果（冗余，便于列表展示）
    last_ok: Mapped[bool | None] = mapped_column(Boolean)
    last_latency_ms: Mapped[int | None] = mapped_column(Integer)
    last_message: Mapped[str] = mapped_column(Text, default="", server_default="")
    last_checked_at: Mapped[datetime | None] = mapped_column(UTCDateTime())

    created_at: Mapped[datetime] = _created()
    updated_at: Mapped[datetime] = _updated()

    endpoint: Mapped[Endpoint] = relationship(back_populates="checks")


class Probe(Base):
    """一轮探测一条记录；details 是这一轮里每个检查的结果。"""

    __tablename__ = "pulse_probes"
    __table_args__ = (
        Index("ix_pulse_probes_endpoint_time", "endpoint_id", "checked_at"),
        Index("ix_pulse_probes_time", "checked_at"),  # 清理过期数据用
    )

    id: Mapped[int] = _pk()
    endpoint_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("pulse_endpoints.id", ondelete="CASCADE"), nullable=False, index=False
    )
    checked_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    ok: Mapped[bool] = mapped_column(Boolean, nullable=False)
    latency_ms: Mapped[int] = mapped_column(Integer, nullable=False)
    details: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list, server_default="[]")


class EndpointStatHourly(Base):
    """每小时聚合：探測总数 / 成功数 / 成功探测的延迟总和。与 probes 同事务累加，天然一致。"""

    __tablename__ = "pulse_endpoint_stats_hourly"
    __table_args__ = (Index("ix_pulse_hourly_bucket", "bucket"),)

    endpoint_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("pulse_endpoints.id", ondelete="CASCADE"), primary_key=True
    )
    bucket: Mapped[datetime] = mapped_column(UTCDateTime(), primary_key=True)
    total: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    up: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    latency_sum_ms: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")


class Incident(Base):
    """一次掉线事件：started_at 开启，ended_at 为空表示仍在掉线中。"""

    __tablename__ = "pulse_incidents"
    __table_args__ = (
        # 每个端点同一时刻最多一个未结束事件：并发/重试下也只会开出一条
        Index("uq_pulse_incidents_open", "endpoint_id", unique=True, postgresql_where=text("ended_at IS NULL"), sqlite_where=text("ended_at IS NULL")),
        Index("ix_pulse_incidents_started", "started_at"),
    )

    id: Mapped[int] = _pk()
    endpoint_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("pulse_endpoints.id", ondelete="CASCADE"), nullable=False, index=False
    )
    started_at: Mapped[datetime] = mapped_column(UTCDateTime(), nullable=False)
    ended_at: Mapped[datetime | None] = mapped_column(UTCDateTime())
    message: Mapped[str] = mapped_column(Text, default="", server_default="")
    close_reason: Mapped[str] = mapped_column(Text, default="", server_default="")

    endpoint: Mapped[Endpoint] = relationship()


class Notification(Base):
    """通知发件箱（预留）：事件落库与"发送"解耦，dedupe_key 保证同一事件只投递一次。"""

    __tablename__ = "pulse_notifications"
    __table_args__ = (
        Index("ix_pulse_notifications_pending", "status", "id"),
        Index("ix_pulse_notifications_incident_id", "incident_id"),
    )

    id: Mapped[int] = _pk()
    incident_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("pulse_incidents.id", ondelete="CASCADE"), nullable=False, index=False
    )
    event: Mapped[str] = mapped_column(Text)
    dedupe_key: Mapped[str] = mapped_column(Text, unique=True)
    status: Mapped[str] = mapped_column(Text, default="pending", server_default=text("'pending'"))
    attempts: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    last_error: Mapped[str] = mapped_column(Text, default="", server_default="")
    created_at: Mapped[datetime] = _created()
    sent_at: Mapped[datetime | None] = mapped_column(UTCDateTime())


class IdempotencyRecord(Base):
    __tablename__ = "pulse_idempotency"

    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    fingerprint: Mapped[str] = mapped_column(String(64))
    result: Mapped[dict[str, Any]] = mapped_column(JSON)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime(), index=True)
