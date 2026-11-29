from datetime import timedelta
from socketserver import BaseRequestHandler, TCPServer
from threading import Thread
from time import monotonic, sleep

from sqlalchemy import func, select

from app.db import database_context, db
from app.pulse.models import Check, Endpoint, EndpointStatHourly, IdempotencyRecord, Incident, Notification, Probe
from app.pulse.prober.runner import utcnow
from app.pulse.prober.scheduler import claim_due, deliver_notifications, prune, store_results
from app.pulse.prober.state import RoundResult
from app.shared.pools import get_pool

ROOT = "/api/pulse"


def data(response, status=200):
    assert response.status_code == status, response.text
    return response.json()["data"]


def make_server(client, headers, **fields):
    return data(client.post(ROOT + "/servers", headers=headers, json={
        "name": "本机", "host": "127.0.0.1", **fields,
    }), 201)


def make_endpoint(client, headers, server, **fields):
    return data(client.post(f"{ROOT}/servers/{server['id']}/endpoints", headers=headers, json={
        "name": "测试端点", "port": 1024, "checks": [{"type": "tcp"}], **fields,
    }), 201)


def test_auth_crud_validation_and_escaping(client, auth_headers):
    assert client.get(ROOT + "/servers").status_code == 401
    assert data(client.get(ROOT + "/health/ready", headers=auth_headers))["db"]["ok"]
    server = make_server(client, auth_headers, name="Edge %")
    make_server(client, auth_headers, name="Other")
    listed = data(client.get(ROOT + "/servers", headers=auth_headers, params={"q": "%"}))
    assert [item["id"] for item in listed["items"]] == [server["id"]]
    base = f"{ROOT}/servers/{server['id']}/endpoints"
    assert client.post(base, headers=auth_headers, json={
        "name": "invalid", "checks": [{"type": "tcp"}],
    }).status_code == 422
    ep = make_endpoint(client, auth_headers, server, checks=[
        {"type": "http", "config": {"scheme": "https", "expected_statuses": ["200-204"]}},
        {"type": "icmp"},
    ])
    assert [check["type"] for check in ep["checks"]] == ["http", "icmp"]
    assert ep["created_at"].endswith(("Z", "+00:00"))
    assert data(client.get(ROOT + "/endpoints", headers=auth_headers, params={"q": "1024"}))[0]["id"] == ep["id"]
    server_url = f"{ROOT}/servers/{server['id']}"
    paused = data(client.put(server_url, headers=auth_headers, json={
        "name": "Edge %", "host": server["host"], "enabled": False,
    }))
    assert paused["endpoints_paused"] == 1
    assert data(client.get(ROOT + "/endpoints", headers=auth_headers,
                           params={"status": "paused"}))[0]["id"] == ep["id"]
    assert client.post(f"{ROOT}/endpoints/{ep['id']}/probe", headers=auth_headers).status_code == 409
    data(client.delete(server_url, headers=auth_headers))
    assert client.get(f"{ROOT}/endpoints/{ep['id']}", headers=auth_headers).status_code == 404


def test_creates_are_atomic_and_replayable(client, auth_headers):
    headers = {**auth_headers, "Idempotency-Key": "single-create"}
    payload = {"name": "创建一次", "host": "localhost"}

    def post():
        return client.post(ROOT + "/servers", headers=headers, json=payload)

    pool = get_pool("pulse-test", workers=4)
    futures = [pool.submit(post) for _ in range(4)]
    responses = [future.result(timeout=10) for future in futures]
    ids = {data(response, 201)["id"] for response in responses}
    assert len(ids) == 1
    assert sum(response.headers.get("Idempotency-Replayed") == "true" for response in responses) == 3
    assert client.post(ROOT + "/servers", headers=headers, json={**payload, "name": "another"}).status_code == 422
    assert data(client.get(ROOT + "/servers", headers=auth_headers))["total"] == 1


def test_thresholds_statistics_notifications_retention_and_cascade(app, client, auth_headers):
    server = make_server(client, auth_headers)
    endpoint = make_endpoint(client, auth_headers, server, failure_threshold=2, success_threshold=2)
    ep_id = endpoint["id"]
    ep_url = f"{ROOT}/endpoints/{ep_id}"
    now = utcnow() - timedelta(minutes=1)

    def result(at, ok, version=endpoint["version"]):
        return RoundResult(ep_id, version, at, ok, 10, "" if ok else "连接失败", [{
            "check_id": endpoint["checks"][0]["id"], "ok": ok, "latency_ms": 10,
        }])

    with database_context(app):
        lock = app.state.pulse.write_lock
        assert [item.id for item in claim_due(lock, 10, set())] == [ep_id]
        assert not claim_due(lock, 10, set())
        assert store_results(lock, [result(now, False), result(now + timedelta(seconds=1), False)]) == {ep_id}
        assert not store_results(lock, [result(now, True)])
        db.session.remove()

    assert data(client.get(ep_url, headers=auth_headers))["status"] == "down"
    alert = data(client.get(ROOT + "/incidents", headers=auth_headers))["items"][0]

    with database_context(app):
        assert store_results(lock, [
            result(now + timedelta(seconds=2), True), result(now + timedelta(seconds=3), True),
        ]) == {ep_id}
        deliver_notifications(lock)
        assert db.session.scalar(select(func.count()).select_from(Notification).where(Notification.status == "sent")) == 2
        db.session.remove()

    response = data(client.get(ROOT + "/incidents", headers=auth_headers, params={"status": "resolved"}))
    assert response["items"][0]["close_reason"] == "recovered"
    assert response["items"][0]["id"] == alert["id"]
    assert data(client.get(ep_url + "/stats", headers=auth_headers))["h24"] == {
        "total": 4, "up": 2, "uptime": 50.0, "avg_latency_ms": 10,
    }
    assert len(data(client.get(ep_url + "/history", headers=auth_headers))) == 4

    with database_context(app):
        db.session.add_all([
            Probe(endpoint_id=ep_id, checked_at=now - timedelta(hours=25), ok=True, latency_ms=1),
            EndpointStatHourly(endpoint_id=ep_id, bucket=now - timedelta(days=366), total=1, up=1),
            IdempotencyRecord(key="expired", fingerprint="old", expires_at=now, result={}),
        ])
        db.session.commit()
        prune(lock)
        assert db.session.scalar(select(func.count()).select_from(Probe)) == 4
        assert db.session.scalar(select(func.count()).select_from(EndpointStatHourly)) == 1
        assert db.session.get(IdempotencyRecord, "expired") is None
        db.session.remove()

    data(client.delete(ep_url, headers=auth_headers))
    with database_context(app):
        for model in (Endpoint, Check, Probe, EndpointStatHourly, Incident, Notification):
            assert db.session.scalar(select(func.count()).select_from(model)) == 0
        db.session.remove()


def test_single_real_probe_and_config_versions(app, client, auth_headers):
    class Disconnect(BaseRequestHandler):
        def handle(self):
            pass

    server = make_server(client, auth_headers)
    with TCPServer(("127.0.0.1", 0), Disconnect) as listener:
        thread = Thread(target=listener.serve_forever, daemon=True)
        thread.start()
        try:
            endpoint = make_endpoint(client, auth_headers, server, port=listener.server_address[1])
            url = f"{ROOT}/endpoints/{endpoint['id']}"
            result = data(client.post(url + "/probe", headers=auth_headers))
            assert result["result"]["ok"] and result["endpoint"]["status"] == "up"
            with database_context(app):
                assert app.state.pulse.reserve(endpoint["id"])
                try:
                    assert client.post(url + "/probe", headers=auth_headers).status_code == 409
                finally:
                    app.state.pulse.release(endpoint["id"])

            updated = data(client.put(url, headers=auth_headers, json={
                "name": endpoint["name"], "port": endpoint["port"], "checks": [{"type": "tcp"}],
            }))
            assert updated["status"] == "pending"
            assert updated["version"] > endpoint["version"]
            with database_context(app):
                old = RoundResult(endpoint["id"], endpoint["version"], utcnow(), False, 1, "old", [])
                assert not store_results(app.state.pulse.write_lock, [old])
                db.session.remove()
        finally:
            listener.shutdown()
            thread.join(timeout=3)


def test_dense_history_is_bounded(app, client, auth_headers):
    server = make_server(client, auth_headers)
    ep = make_endpoint(client, auth_headers, server)
    with database_context(app):
        start = utcnow() - timedelta(minutes=20)
        db.session.add_all([
            Probe(endpoint_id=ep["id"], checked_at=start + timedelta(seconds=i), ok=i % 3 != 0, latency_ms=5)
            for i in range(200)
        ])
        db.session.commit()
        db.session.remove()
    result = data(client.get(f"{ROOT}/endpoints/{ep['id']}/history", headers=auth_headers,
                             params={"hours": 1, "points": 50}))
    assert len(result) < 50 and sum(point["n"] for point in result) == 200
    assert all(not point["ok"] and point["latency_ms"] == 5 for point in result)


def test_scheduler_runs_due_probes_and_stops(app, client, auth_headers):
    class Disconnect(BaseRequestHandler):
        def handle(self):
            pass

    server = make_server(client, auth_headers)
    runtime = app.state.pulse
    with TCPServer(("127.0.0.1", 0), Disconnect) as listener:
        thread = Thread(target=listener.serve_forever, daemon=True)
        thread.start()
        try:
            ep = make_endpoint(client, auth_headers, server, port=listener.server_address[1])
            runtime.settings.prober_tick_seconds = 0.2
            app.state.testing = False
            runtime.start()
            deadline = monotonic() + 6
            while monotonic() < deadline and not runtime.probes_done:
                sleep(0.05)
            assert runtime.probes_done > 0, runtime.snapshot()
            assert data(client.get(f"{ROOT}/endpoints/{ep['id']}", headers=auth_headers))["status"] == "up"
        finally:
            assert runtime.stop(5)
            listener.shutdown()
            thread.join(timeout=3)
        assert not runtime.snapshot()["running"]
