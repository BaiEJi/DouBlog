"""One scheduler per DouBlog app, with bounded I/O and batched database writes."""

import asyncio
import random
import threading
from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import delete, select, tuple_

from app.db import database_context, db, run_db
from app.pulse.checks import make_http_deps
from app.pulse.config import PulseSettings
from app.pulse.models import Endpoint, EndpointStatHourly, IdempotencyRecord, Incident, Notification, Probe, Server
from app.pulse.prober.runner import load_endpoints, run_round, utcnow
from app.pulse.prober.state import apply_results
from app.pulse.storage import pulse_pool, update_rows, write_session
from app.shared.modules import mod_logger

logger = mod_logger("pulse")


def claim_due(lock, count, excluded):
    now = utcnow()
    query = (
        select(Endpoint.id, Endpoint.interval_seconds, Endpoint.next_probe_at, Endpoint.last_checked_at)
        .join(Server, Server.id == Endpoint.server_id)
        .where(Endpoint.enabled, Server.enabled, Endpoint.next_probe_at <= now,
               Endpoint.id.not_in(excluded))
        .order_by(Endpoint.next_probe_at, Endpoint.id)
        .limit(count)
    )
    # An empty installation can check for work without opening a write transaction.
    session = db.session()
    if session.scalar(query.with_only_columns(Endpoint.id).limit(1)) is None:
        return []
    session.rollback()
    with write_session(lock):
        due = session.execute(query).all()
        updates = []
        for ep in due:
            interval = timedelta(seconds=ep.interval_seconds)
            following = ep.next_probe_at + interval
            if ep.last_checked_at is None or following < now:
                following = now + interval * random.random()
            updates.append({"id": ep.id, "next_probe_at": following})
        update_rows(session, Endpoint.__table__, updates)
        return load_endpoints(session, [ep.id for ep in due])

def store_results(lock, results):
    with write_session(lock) as session:
        return apply_results(session, results)


def deliver_notifications(lock):
    with write_session(lock) as session:
        rows = session.execute(
            select(Notification, Incident, Endpoint, Server)
            .join(Incident, Incident.id == Notification.incident_id)
            .join(Endpoint, Endpoint.id == Incident.endpoint_id)
            .join(Server, Server.id == Endpoint.server_id)
            .where(Notification.status.in_(("pending", "failed")))
            .order_by(Notification.id)
            .limit(500)
        ).all()
        now = utcnow()
        for note, incident, endpoint, server in rows:
            target = f"{server.host}:{endpoint.port}" if endpoint.port is not None else server.host
            if note.event == "down":
                logger.warning("[掉线] %s / %s (%s) 原因：%s",
                               server.name, endpoint.name, target, incident.message)
            else:
                logger.info("[恢复] %s / %s (%s)", server.name, endpoint.name, target)
            note.status = "sent"
            note.sent_at = now
            note.attempts += 1
        return len(rows) == 500


def prune(lock, retention_hours=24, retention_days=365):
    now = utcnow()
    rule = (
        (Probe, (Probe.id,), Probe.checked_at, now - timedelta(hours=retention_hours)),
        (EndpointStatHourly, (EndpointStatHourly.endpoint_id, EndpointStatHourly.bucket),
         EndpointStatHourly.bucket, now - timedelta(days=retention_days)),
        (IdempotencyRecord, (IdempotencyRecord.key,), IdempotencyRecord.expires_at, now),
    )
    batch = 5000
    needs_followup = False
    for model, keys, column, cutoff in rule:
        identifier = keys[0] if len(keys) == 1 else tuple_(*keys)
        expired = select(*keys).where(column < cutoff).order_by(column).limit(batch)
        with write_session(lock) as session:
            deleted = session.execute(delete(model).where(identifier.in_(expired))
                                      .execution_options(synchronize_session=False)).rowcount
            needs_followup |= deleted >= batch
    return needs_followup

class PulseRuntime:
    def __init__(self, app):
        self.app = app
        self.settings = PulseSettings.from_env()
        self.write_lock = threading.Lock()
        self.work_lock = threading.Lock()
        self.active = set()
        self.stopping = threading.Event()
        self.notifications_due = threading.Event()
        self.notifications_due.set()
        self.thread = None
        self.loop = None
        self.wake = None
        self.last_tick_at = None
        self.last_error = None
        self.apply_error = None
        self.last_maintenance_at = None
        self.maintenance_error = None
        self.probes_done = 0
        self.pending = 0

    def start(self):
        if self.app.state.testing:
            return
        self.thread = threading.Thread(target=self._serve, name="doublog-pulse-scheduler", daemon=True)
        self.thread.start()

    def stop(self, timeout):
        self.stopping.set()
        with self.work_lock:
            if self.loop is not None:
                self.loop.call_soon_threadsafe(self.wake.set)
        if self.thread is not None:
            self.thread.join(timeout)
        return self.thread is None or not self.thread.is_alive()

    def request_notifications(self):
        self.notifications_due.set()

    def reserve(self, endpoint_id):
        with self.work_lock:
            if endpoint_id in self.active or len(self.active) >= self.settings.prober_concurrency:
                return False
            self.active.add(endpoint_id)
            return True

    def release(self, endpoint_id):
        with self.work_lock:
            self.active.discard(endpoint_id)

    def snapshot(self):
        with self.work_lock:
            inflight = len(self.active)
        return dict(
            running=self.thread is not None and self.thread.is_alive() and not self.stopping.is_set(),
            inflight=inflight, pending=self.pending, last_tick_at=self.last_tick_at,
            last_error=self.last_error, apply_error=self.apply_error, probes_done=self.probes_done,
        )

    def _serve(self):
        with database_context(self.app):
            asyncio.run(self._run())

    async def _db(self, fn, *args):
        return await run_db(fn, self.write_lock, *args, _pool=pulse_pool())

    def _log_failure(self, field, error):
        # A lifecycle pause blocks new work while keeping this thread available
        # if the database switch is rolled back.
        if isinstance(error, HTTPException) and error.status_code == 503:
            return
        message = type(error).__name__
        if getattr(self, field) != message:
            logger.error("Pulse 后台操作失败 (%s)", field, exc_info=error)
        setattr(self, field, message)

    async def _launch(self, deps, tasks):
        with self.work_lock:
            excluded = self.active.copy()
        capacity = self.settings.prober_concurrency - len(excluded)
        if capacity <= 0:
            return
        due = await self._db(claim_due, capacity, excluded)
        for ep in due:
            if self.reserve(ep.id):
                task = asyncio.create_task(run_round(ep, deps))
                tasks[task] = ep.id
                task.add_done_callback(lambda _: self.wake.set())

    async def _run(self):
        with self.work_lock:
            self.loop = asyncio.get_running_loop()
            self.wake = asyncio.Event()
        deps = make_http_deps(self.settings.prober_concurrency)
        tasks, pending = {}, []
        next_tick = maintenance_due = 0.0
        try:
            while not self.stopping.is_set():
                self.wake.clear()
                for task in list(tasks):
                    if task.done():
                        self.release(tasks.pop(task))
                        result = task.result()
                        if result is not None:
                            pending.append(result)
                self.pending = len(pending)
                clock = self.loop.time()
                if pending:
                    try:
                        applied = await self._db(store_results, pending)
                        self.probes_done += len(applied)
                        self.request_notifications()
                        self.apply_error = None
                        pending.clear()
                        self.pending = 0
                    except Exception as error:
                        self._log_failure("apply_error", error)

                if clock >= next_tick:
                    next_tick = clock + self.settings.prober_tick_seconds
                    try:
                        if not pending and self.settings.prober_enabled:
                            await self._launch(deps, tasks)
                        self.last_tick_at = utcnow()
                        self.last_error = None
                    except Exception as error:
                        self._log_failure("last_error", error)
                    if self.notifications_due.is_set():
                        try:
                            self.notifications_due.clear()
                            if await self._db(deliver_notifications):
                                self.request_notifications()
                        except Exception as error:
                            self.request_notifications()
                            self._log_failure("maintenance_error", error)
                    if clock >= maintenance_due:
                        maintenance_due = clock + self.settings.maintenance_interval_seconds
                        try:
                            more = await self._db(
                                prune, self.settings.result_retention_hours, self.settings.stats_retention_days,
                            )
                            if more:
                                maintenance_due = next_tick
                            self.last_maintenance_at = utcnow()
                            self.maintenance_error = None
                        except Exception as error:
                            self._log_failure("maintenance_error", error)
                try:
                    await asyncio.wait_for(self.wake.wait(), max(0.01, next_tick - self.loop.time()))
                except asyncio.TimeoutError:
                    pass
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            for endpoint_id in tasks.values():
                self.release(endpoint_id)
            self.pending = 0
            await deps.close()
            with self.work_lock:
                self.loop = self.wake = None
