import asyncio
import io
import math
import struct
import threading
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


def send_audio(socket, seconds=1, stop=True):
    # Deterministic voiced-band signal exercises framing and the real VAD, not ASR quality.
    pcm = b"".join(struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / 16000))) for i in range(int(16000 * seconds)))
    for offset in range(0, len(pcm), 3200):
        socket.send_bytes(pcm[offset:offset + 3200])
    if stop:
        socket.send_json({"type": "capture", "on": False})


@pytest.fixture
def speech_detector(monkeypatch):
    # Keep endpoint timing deterministic; the server's RMS gate still rejects silence.
    monkeypatch.setattr("server.endpointing.webrtcvad.Vad.is_speech", lambda *args: True)


def start_capture(socket):
    socket.send_json({"type": "capture", "on": True})
    while not receive_type(socket, "capture")["on"]:
        pass  # A preceding pause acknowledgement may still be unread.


class GatedModels(WorkingModels):
    def __init__(self, stage="asr"):
        self.stage = stage
        self.entered = threading.Event()
        self.release = asyncio.Event()
        self.durations = []
        self.active = 0

    async def transcribe(self, wav):
        assert self.active == 0, "Model calls must be serial"
        self.active += 1
        try:
            with wave.open(io.BytesIO(wav)) as audio:
                self.durations.append(audio.getnframes() / 16000)
            if len(self.durations) == 1 and self.stage == "asr":
                self.entered.set()
                await self.release.wait()
            return f"English speech {self.durations[-1]}"
        finally:
            self.active -= 1

    async def translate(self, text, context):
        assert self.active == 0, "Model calls must be serial"
        self.active += 1
        try:
            if len(self.durations) == 1 and self.stage == "mt":
                self.entered.set()
                await self.release.wait()
            return "中文 " + text
        finally:
            self.active -= 1


def test_live_draft_revisions_snapshot_pause_and_new_capture(monkeypatch, speech_detector):
    monkeypatch.setattr("server.app.Models", WorkingModels)
    with TestClient(app) as client, client.websocket_connect("/ws") as socket:
        socket.receive_json()
        start_capture(socket)
        send_audio(socket, 2, stop=False)
        draft = receive_type(socket, "utterance")
        assert (draft["state"], draft["sequence"], draft["revision"]) == ("draft", 1, 1)
        assert draft["translation"]
        send_audio(socket, 1.5, stop=False)
        revised = receive_type(socket, "utterance")
        assert (revised["id"], revised["sequence"], revised["revision"]) == (draft["id"], 1, 2)
        with client.websocket_connect("/ws") as viewer:
            assert viewer.receive_json()["utterances"] == [revised]
        socket.send_json({"type": "capture", "on": False})
        final = receive_type(socket, "utterance")
        assert (final["id"], final["sequence"], final["revision"], final["state"]) == (draft["id"], 1, 3, "final")
        start_capture(socket)
        send_audio(socket)
        next_final = receive_type(socket, "utterance")
        assert next_final["sequence"] == 2
        assert next_final["id"] != final["id"]
        with client.websocket_connect("/ws") as viewer:
            assert viewer.receive_json()["utterances"] == [final, next_final]


@pytest.mark.parametrize("stage", ["asr", "mt"])
def test_coalesces_drafts_prioritizes_finals_and_suppresses_delayed_draft(monkeypatch, speech_detector, stage):
    models = GatedModels(stage)
    monkeypatch.setattr("server.app.Models", lambda: models)
    with TestClient(app) as client, client.websocket_connect("/ws") as socket:
        socket.receive_json()
        start_capture(socket)
        send_audio(socket, 2, stop=False)
        assert models.entered.wait(5)
        send_audio(socket, 3, stop=True)  # Replace 3.5 s draft with 5 s, then queue final.
        start_capture(socket)
        send_audio(socket, 1, stop=True)
        start_capture(socket)
        send_audio(socket, 5, stop=False)  # Only the latest of 2, 3.5, 5 s may run.
        start_capture(socket)  # An acknowledgement barriers all preceding audio/control.
        client.portal.call(models.release.set)
        events = [receive_type(socket, "utterance") for _ in range(3)]
        assert [(item["sequence"], item["state"]) for item in events] == [(1, "final"), (2, "final"), (3, "draft")]
        assert [item["original"] for item in events] == ["English speech 5.0", "English speech 1.0", "English speech 5.0"]
        socket.send_json({"type": "capture", "on": False})
        final = receive_type(socket, "utterance")
        assert final["id"] == events[-1]["id"]
        assert final["revision"] == 2
        assert final["state"] == "final"


@pytest.mark.parametrize("outcome", ["", "asr_error", "mt_error"])
def test_terminal_empty_or_failure_replaces_draft_and_recovers(monkeypatch, speech_detector, outcome):
    class RecoveringModels(WorkingModels):
        calls = 0

        async def transcribe(self, wav):
            self.calls += 1
            if self.calls == 2:
                if outcome == "asr_error":
                    raise RuntimeError("Private model response must not be logged")
                if outcome == "":
                    return ""
            return await super().transcribe(wav)

        async def translate(self, text, context):
            if self.calls == 2 and outcome == "mt_error":
                raise RuntimeError("Private translation response must not be logged")
            return await super().translate(text, context)

    monkeypatch.setattr("server.app.Models", RecoveringModels)
    with TestClient(app) as client, client.websocket_connect("/ws") as socket:
        socket.receive_json()
        start_capture(socket)
        send_audio(socket, 2, stop=False)
        draft = receive_type(socket, "utterance")
        socket.send_json({"type": "capture", "on": False})
        terminal = receive_type(socket, "utterance")
        assert terminal["id"] == draft["id"]
        assert terminal["revision"] == 2
        assert terminal["state"] == ("discarded" if outcome == "" else "error")
        start_capture(socket)
        send_audio(socket)
        recovered = receive_type(socket, "utterance")
        assert recovered["state"] == "final"
        with client.websocket_connect("/ws") as viewer:
            assert viewer.receive_json()["utterances"] == [terminal, recovered]


def test_failed_draft_does_not_poison_final(monkeypatch, speech_detector):
    class Models(WorkingModels):
        calls = 0

        async def translate(self, text, context):
            self.calls += 1
            if self.calls == 1:
                raise RuntimeError("Draft unavailable")
            return await super().translate(text, context)

    monkeypatch.setattr("server.app.Models", Models)
    with TestClient(app) as client, client.websocket_connect("/ws") as socket:
        socket.receive_json()
        start_capture(socket)
        send_audio(socket, 2, stop=False)
        # Processing then listening proves draft work finished before finalization.
        assert receive_type(socket, "status")["state"] == "listening"
        assert receive_type(socket, "status")["state"] == "processing"
        assert receive_type(socket, "status")["state"] == "listening"
        socket.send_json({"type": "capture", "on": False})
        final = receive_type(socket, "utterance")
        assert (final["state"], final["revision"]) == ("final", 1)


def test_overload_terminal_snapshot_order_and_bounded_history(monkeypatch, speech_detector):
    models = GatedModels()
    monkeypatch.setattr("server.app.Models", lambda: models)
    with TestClient(app) as client, client.websocket_connect("/ws") as socket:
        socket.receive_json()
        start_capture(socket)
        send_audio(socket)
        assert models.entered.wait(5)
        for _ in range(4):
            start_capture(socket)
            send_audio(socket)
        start_capture(socket)
        send_audio(socket, 2)  # Pending draft must also be invalidated by overload.
        discarded = receive_type(socket, "utterance")
        assert (discarded["sequence"], discarded["state"]) == (6, "discarded")
        assert receive_type(socket, "error")["code"] == "overloaded"
        client.portal.call(models.release.set)
        finals = [receive_type(socket, "utterance") for _ in range(5)]
        assert [item["sequence"] for item in finals] == [1, 2, 3, 4, 5]
        assert all(item["state"] == "final" for item in finals)
        with client.websocket_connect("/ws") as viewer:
            assert viewer.receive_json()["utterances"] == finals + [discarded]
        for _ in range(26):
            start_capture(socket)
            send_audio(socket)
            assert receive_type(socket, "utterance")["state"] == "final"
        with client.websocket_connect("/ws") as viewer:
            history = viewer.receive_json()["utterances"]
            assert len(history) == 30
            assert [item["sequence"] for item in history] == list(range(3, 33))


def test_silence_endpoint_and_disconnect_flush(monkeypatch, speech_detector):
    monkeypatch.setattr("server.app.Models", WorkingModels)
    with TestClient(app) as client, client.websocket_connect("/ws") as viewer:
        viewer.receive_json()
        with client.websocket_connect("/ws") as capture:
            capture.receive_json()
            start_capture(capture)
            send_audio(capture, 1, stop=False)
            capture.send_bytes(bytes(32000 * 580 // 1000))
            # Same-owner acknowledgement confirms 580 ms did not end the turn.
            start_capture(capture)
            with client.websocket_connect("/ws") as check:
                assert check.receive_json()["utterances"] == []
            capture.send_bytes(bytes(640))
            final = receive_type(viewer, "utterance")
            assert final["state"] == "final"
            send_audio(capture, 2, stop=False)
            draft = receive_type(viewer, "utterance")
            assert draft["state"] == "draft"
        flushed = receive_type(viewer, "utterance")
        assert flushed["id"] == draft["id"]
        assert (flushed["state"], flushed["revision"]) == ("final", 2)
        start_capture(viewer)
        send_audio(viewer)
        assert receive_type(viewer, "utterance")["sequence"] == 3


def test_fifteen_second_limit_preserves_remainder_of_audio_chunk(monkeypatch, speech_detector):
    models = GatedModels(stage="none")
    monkeypatch.setattr("server.app.Models", lambda: models)
    with TestClient(app) as client, client.websocket_connect("/ws") as socket:
        socket.receive_json()
        start_capture(socket)
        for _ in range(8):
            socket.send_bytes(struct.pack("<h", 8000) * 32000)  # 2 s per message.
        socket.send_json({"type": "capture", "on": False})
        finals = []
        while len(finals) < 2:
            event = receive_type(socket, "utterance")
            if event["state"] == "final":
                finals.append(event)
        assert [item["sequence"] for item in finals] == [1, 2]
        assert [item["original"] for item in finals] == ["English speech 15.0", "English speech 1.0"]
        assert finals[0]["id"] != finals[1]["id"]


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
        for path in ("/", "/api/status"):
            assert client.get(path).headers["cache-control"] == "no-store"
        asset = client.get("/app.js")
        assert asset.headers["cache-control"] == "public, no-cache"
        assert client.get("/app.js", headers={"if-none-match": asset.headers["etag"]}).status_code == 304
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
