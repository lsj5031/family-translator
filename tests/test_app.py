import io
import math
import struct
import wave

import pytest
from fastapi import WebSocketDisconnect
from fastapi.testclient import TestClient

from server.app import app


@pytest.fixture(autouse=True)
def local_access(monkeypatch):
    monkeypatch.delenv("ACCESS_CODE", raising=False)
    monkeypatch.delenv("SESSION_SECRET", raising=False)
    monkeypatch.setenv("ALLOW_UNAUTHENTICATED_LOCAL", "1")


class WorkingModels:
    async def status(self):
        return {"ready": True, "asr": {"ready": True, "detail": "ready"}, "translation": {"ready": True, "detail": "ready"}}

    async def transcribe(self, wav):
        with wave.open(io.BytesIO(wav)) as audio:
            assert audio.getframerate() == 16000
            assert audio.getnchannels() == 1
            assert audio.getsampwidth() == 2
        return "We will eat after six, not before."

    async def translate(self, text, context):
        return "我们六点以后吃饭，不是六点以前。"

    async def aclose(self):
        pass


def receive_type(socket, kind):
    while True:
        event = socket.receive_json()
        if event["type"] == kind:
            return event


def send_audio(socket):
    # Deterministic voiced-band signal exercises framing and the real VAD, not ASR quality.
    pcm = b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / 16000))) for i in range(16000))
    for offset in range(0, len(pcm), 3200):
        socket.send_bytes(pcm[offset:offset + 3200])
    socket.send_json({"type": "capture", "on": False})


def test_subtitle_snapshot_and_capture_handoff(monkeypatch):
    monkeypatch.setattr("server.app.Models", WorkingModels)
    with TestClient(app) as client:
        assert client.get("/api/status").json()["ready"]
        with client.websocket_connect("/ws") as first, client.websocket_connect("/ws") as second:
            assert first.receive_json()["utterances"] == []
            second.receive_json()
            first.send_json({"type": "capture", "on": True})
            assert receive_type(first, "capture")["on"] is True
            second.send_json({"type": "capture", "on": True})
            assert receive_type(second, "error")["code"] == "mic_busy"
            send_audio(first)
            subtitle = receive_type(first, "utterance")
            assert subtitle["translation"] == "我们六点以后吃饭，不是六点以前。"
            assert subtitle["state"] == "final"
            assert receive_type(second, "utterance")["id"] == subtitle["id"]
            first.send_json({"type": "capture", "on": False})
            assert receive_type(first, "capture")["on"] is False
            second.send_json({"type": "capture", "on": True})
            assert receive_type(second, "capture")["on"] is True
        with client.websocket_connect("/ws") as reconnected:
            snapshot = reconnected.receive_json()
            assert snapshot["capturing"] is False
            assert snapshot["utterances"][0]["translation"] == subtitle["translation"]


def test_failure_is_visible_and_worker_recovers(monkeypatch):
    class RecoveringModels(WorkingModels):
        calls = 0

        async def transcribe(self, wav):
            self.calls += 1
            if self.calls == 1:
                raise RuntimeError("ASR temporarily unavailable")
            return await super().transcribe(wav)

    monkeypatch.setattr("server.app.Models", RecoveringModels)
    with TestClient(app) as client, client.websocket_connect("/ws") as socket:
        socket.receive_json()
        socket.send_json({"type": "capture", "on": True})
        assert receive_type(socket, "capture")["on"]
        send_audio(socket)
        assert receive_type(socket, "utterance")["state"] == "error"
        socket.send_json({"type": "capture", "on": True})
        assert receive_type(socket, "capture")["on"]
        send_audio(socket)
        assert receive_type(socket, "utterance")["state"] == "final"


def test_rejects_other_website_origin(monkeypatch):
    monkeypatch.setattr("server.app.Models", WorkingModels)
    with TestClient(app) as client:
        with pytest.raises(WebSocketDisconnect) as error:
            with client.websocket_connect("/ws", headers={"origin": "https://unrelated.example"}):
                pass
        assert error.value.code == 1008


def test_access_code_protects_history_api_and_websocket(monkeypatch):
    monkeypatch.setattr("server.app.Models", WorkingModels)
    monkeypatch.setenv("ACCESS_CODE", "3141592653")
    monkeypatch.setenv("SESSION_SECRET", "test-only-secret-that-is-at-least-32-characters")
    with TestClient(app, base_url="https://testserver") as client:
        assert client.get("/", follow_redirects=False).headers["location"] == "/login"
        assert client.get("/api/status").status_code == 401
        assert client.get("/app.js", follow_redirects=False).status_code == 303
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("wss://testserver/ws"):
                pass
        assert client.post("/login", data={"code": "0000000000"}, follow_redirects=False).headers["location"] == "/login?error=incorrect"
        assert client.get("/api/status").status_code == 401
        response = client.post("/login", data={"code": "3141592653"}, follow_redirects=False)
        cookie = response.headers["set-cookie"]
        assert "HttpOnly" in cookie and "Secure" in cookie and "SameSite=lax" in cookie
        assert "3141592653" not in cookie
        assert client.get("/api/status").json()["ready"] is True
        with client.websocket_connect("wss://testserver/ws", headers={"origin": "https://testserver"}) as ws:
            assert ws.receive_json()["type"] == "session"
        token = client.cookies.get("family_session")
        client.cookies.set("family_session", token[:-1] + ("0" if token[-1] != "0" else "1"), domain="testserver.local", path="/")
        assert client.get("/api/status").status_code == 401
        client.cookies.clear()
        client.post("/login", data={"code": "3141592653"})
        client.post("/logout")
        assert client.get("/api/status").status_code == 401


def test_access_code_attempts_are_bounded_and_expired_session_rejected(monkeypatch):
    monkeypatch.setattr("server.app.Models", WorkingModels)
    monkeypatch.setenv("ACCESS_CODE", "3141592653")
    monkeypatch.setenv("SESSION_SECRET", "test-only-secret-that-is-at-least-32-characters")
    with TestClient(app, base_url="https://testserver") as client:
        client.post("/login", data={"code": "3141592653"})
        monkeypatch.setattr("server.access.time.time", lambda: 9999999999)
        assert client.get("/api/status").status_code == 401
        client.cookies.clear()
        for _ in range(8):
            response = client.post("/login", data={"code": "wrong"}, follow_redirects=False)
            assert response.headers["location"] == "/login?error=incorrect"
        response = client.post("/login", data={"code": "3141592653"}, follow_redirects=False)
        assert response.headers["location"] == "/login?error=rate"
        assert response.headers["retry-after"] == "60"
