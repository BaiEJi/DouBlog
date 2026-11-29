"""Pulse server and endpoint monitoring."""

from app.pulse.models import Check, EndpointStatHourly, Notification
from app.pulse.prober.scheduler import PulseRuntime
from app.pulse.routes import router


def ensure_migrations(engine):
    for model in (Check, EndpointStatHourly, Notification):
        for index in model.__table__.indexes:
            index.create(engine, checkfirst=True)


def start_background(app):
    runtime = PulseRuntime(app)
    app.state.pulse = runtime
    runtime.start()


def stop_background(app, timeout=5.0):
    return app.state.pulse.stop(timeout)
