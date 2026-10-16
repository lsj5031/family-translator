import json

import httpx
import pytest

from server.models import ModelError, Models


async def test_local_audio_to_translation_contract(monkeypatch):
    monkeypatch.setenv("ASR_BASE_URL", "http://asr.test/v1/")
    monkeypatch.setenv("MT_BASE_URL", "http://mt.test/v1/")
    monkeypatch.setenv("ASR_MODEL", "english-asr")
    monkeypatch.setenv("MT_MODEL", "chinese-mt")

    def serve(request):
        if request.url.path == "/v1/audio/transcriptions":
            assert request.url.host == "asr.test"
            assert b"audio/wav" in request.content
            assert b"RIFF-real-audio" in request.content
            assert b"english-asr" in request.content
            assert b"English" in request.content
            return httpx.Response(200, json={"text": " Don't give him peanuts. "})
        assert request.url.host == "mt.test"
        assert request.url.path == "/v1/chat/completions"
        payload = json.loads(request.content)
        assert payload["model"] == "chinese-mt"
        prompt = payload["messages"][-1]["content"]
        assert "Simplified Chinese" in prompt
        assert prompt.endswith("Don't give him peanuts.")
        assert "old-excluded-turn" not in prompt
        assert "recent-turn-6" in prompt
        assert "recent-turn-1" in prompt
        assert "z" * 501 not in prompt
        assert len(prompt) < 7000
        assert payload["stream"] is False
        return httpx.Response(200, json={"choices": [{
            "message": {"content": " 不要给他吃花生。 "}, "finish_reason": "stop"}]})

    models = Models(httpx.AsyncClient(transport=httpx.MockTransport(serve)))
    try:
        transcript = await models.transcribe(b"RIFF-real-audio")
        history = [("old-excluded-turn", "旧" * 1000)] + [
            (f"recent-turn-{i}" + "z" * 1000, "中" * 1000) for i in range(1, 7)
        ]
        assert await models.translate(transcript, history) == "不要给他吃花生。"
    finally:
        await models.aclose()
    assert models.client.is_closed


async def test_readiness_requires_both_configured_models(monkeypatch):
    monkeypatch.setenv("ASR_MODEL", "available-asr")
    monkeypatch.setenv("MT_MODEL", "missing-mt")
    models = Models(httpx.AsyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, json={"data": [{"id": "available-asr"}]})
    )))
    try:
        status = await models.status()
        assert status["ready"] is False
        assert status["asr"]["ready"] is True
        assert status["translation"]["ready"] is False
        assert "missing-mt" in status["translation"]["detail"]
    finally:
        await models.aclose()


@pytest.mark.parametrize("failure", ["timeout", "connection", "http", "json"])
async def test_upstream_failures_are_actionable_and_status_unready(failure):
    def serve(request):
        if failure == "timeout":
            raise httpx.ReadTimeout("slow", request=request)
        if failure == "connection":
            raise httpx.ConnectError("offline", request=request)
        if failure == "http":
            return httpx.Response(503)
        return httpx.Response(200, text="not JSON")

    models = Models(httpx.AsyncClient(transport=httpx.MockTransport(serve)))
    try:
        with pytest.raises(ModelError, match="English recognition"):
            await models.transcribe(b"audio")
        with pytest.raises(ModelError, match="Chinese translation"):
            await models.translate("Hello", [])
        status = await models.status()
        assert status["ready"] is False
        assert status["asr"]["ready"] is False
        assert status["translation"]["ready"] is False
    finally:
        await models.aclose()


@pytest.mark.parametrize("response", [
    {}, {"choices": []}, {"choices": [{"message": {"content": None}}]},
    {"choices": [{"message": {"content": "半句"}, "finish_reason": "length"}]},
])
async def test_translation_rejects_missing_or_truncated_output(response):
    models = Models(httpx.AsyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, json=response)
    )))
    try:
        with pytest.raises(ModelError, match="no complete translation"):
            await models.translate("Can we go after dinner?", [])
    finally:
        await models.aclose()


async def test_silence_does_not_generate_translation():
    def serve(request):
        assert request.url.path.endswith("audio/transcriptions")
        return httpx.Response(200, json={"text": "  "})

    models = Models(httpx.AsyncClient(transport=httpx.MockTransport(serve)))
    try:
        assert await models.translate(await models.transcribe(b"silence"), []) == ""
    finally:
        await models.aclose()
