import asyncio
import io
import json
import logging
import time
import uuid
import wave
from collections import deque
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from dotenv import load_dotenv
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

from server.access import Access, COOKIE, SESSION_SECONDS
from server.endpointing import Segmenter
from server.models import Models


load_dotenv()
logger = logging.getLogger(__name__)
ROOT = Path(__file__).resolve().parent.parent


def wav_bytes(pcm: bytes) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(pcm)
    return output.getvalue()


class Client:
    def __init__(self, socket: WebSocket):
        self.socket = socket
        self.lock = asyncio.Lock()
        self.segmenter = Segmenter()

    async def send(self, event: dict):
        async with self.lock:
            await asyncio.wait_for(self.socket.send_json(event), timeout=2)


class Session:
    def __init__(self, models: Models):
        self.models = models
        self.clients: set[Client] = set()
        self.owner: Client | None = None
        self.history = deque(maxlen=30)
        self.queue: asyncio.Queue[bytes] = asyncio.Queue(maxsize=4)

    async def broadcast(self, event: dict):
        async def deliver(client):
            try:
                await client.send(event)
            except (TimeoutError, RuntimeError, OSError, WebSocketDisconnect):
                with suppress(Exception):
                    await client.socket.close(code=1011)
        await asyncio.gather(*(deliver(client) for client in tuple(self.clients)))

    async def submit(self, pcm: bytes | None):
        if pcm is None:
            return
        try:
            self.queue.put_nowait(pcm)
        except asyncio.QueueFull:
            await self.broadcast({"type": "error", "code": "overloaded", "message": "处理跟不上说话速度，已跳过一段语音。请稍停片刻。"})

    async def worker(self):
        while True:
            pcm = await self.queue.get()
            started = time.monotonic()
            original = ""
            utterance_id = uuid.uuid4().hex
            try:
                await self.broadcast({"type": "status", "state": "processing"})
                original = (await self.models.transcribe(wav_bytes(pcm))).strip()
                if not original:
                    continue
                context = [(item["original"], item["translation"]) for item in self.history if item["state"] == "final"][-6:]
                translation = (await self.models.translate(original, context)).strip()
                if not translation:
                    raise ValueError("Translation was empty")
                event = {"type": "utterance", "id": utterance_id, "original": original,
                         "translation": translation, "state": "final"}
                self.history.append(event)
                await self.broadcast(event)
                logger.info("Subtitle completed in %.2fs", time.monotonic() - started)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Subtitle processing failed")
                event = {"type": "utterance", "id": utterance_id, "original": original,
                         "translation": "", "state": "error", "detail": "这段语音暂时无法翻译，请重试。"}
                self.history.append(event)
                await self.broadcast(event)
            finally:
                self.queue.task_done()
                await self.broadcast({"type": "status", "state": "listening" if self.owner else "paused"})


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.access = Access()
    models = Models()
    app.state.session = Session(models)
    worker = asyncio.create_task(app.state.session.worker())
    try:
        yield
    finally:
        worker.cancel()
        with suppress(asyncio.CancelledError):
            await worker
        await models.aclose()


app = FastAPI(lifespan=lifespan)


@app.middleware("http")
async def access_gate(request: Request, call_next):
    public = {"/login", "/styles.css", "/icon.svg", "/favicon.ico", "/manifest.webmanifest"}
    if request.url.path not in public and not app.state.access.authenticated(request.cookies):
        if request.url.path.startswith("/api/"):
            return JSONResponse({"detail": "Sign in with the family access code."}, status_code=401)
        return RedirectResponse("/login", status_code=303)
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "same-origin"
    return response


@app.get("/login")
async def login_page(request: Request):
    if app.state.access.authenticated(request.cookies):
        return RedirectResponse("/", status_code=303)
    errors = {"incorrect": "访问码不正确，请再试一次。", "rate": "尝试次数较多，请等一分钟后再试。"}
    content = (ROOT / "web" / "login.html").read_text()
    return HTMLResponse(content.replace("{{error}}", errors.get(request.query_params.get("error"), "")))


@app.post("/login")
async def login(request: Request):
    origin = request.headers.get("origin")
    if origin and urlparse(origin).netloc != request.headers.get("host"):
        return JSONResponse({"detail": "Invalid origin"}, status_code=403)
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 1024:
            return JSONResponse({"detail": "Form too large"}, status_code=413)
    code = parse_qs(body.decode(errors="replace")).get("code", [""])[0].strip()
    result = app.state.access.login(code)
    if result != "ok":
        response = RedirectResponse(f"/login?error={result}", status_code=303)
        if result == "rate":
            response.headers["Retry-After"] = "60"
        return response
    response = RedirectResponse("/", status_code=303)
    response.set_cookie(COOKIE, app.state.access.token(), max_age=SESSION_SECONDS,
                        httponly=True, secure=True, samesite="lax")
    return response


@app.post("/logout")
async def logout(request: Request):
    origin = request.headers.get("origin")
    if origin and urlparse(origin).netloc != request.headers.get("host"):
        return JSONResponse({"detail": "Invalid origin"}, status_code=403)
    response = RedirectResponse("/login", status_code=303)
    response.delete_cookie(COOKIE, secure=True, httponly=True, samesite="lax")
    return response


@app.get("/api/status")
async def status():
    return await app.state.session.models.status()


@app.websocket("/ws")
async def websocket(socket: WebSocket):
    if not app.state.access.authenticated(socket.cookies):
        await socket.close(code=1008)
        return
    # Prevent an unrelated website from opening a capture connection to the LAN service.
    origin = socket.headers.get("origin")
    if origin and urlparse(origin).netloc != socket.headers.get("host"):
        await socket.close(code=1008)
        return
    await socket.accept()
    session: Session = app.state.session
    client = Client(socket)
    session.clients.add(client)
    try:
        await client.send({"type": "session", "capturing": False, "utterances": list(session.history)})
        while True:
            message = await socket.receive()
            if message["type"] == "websocket.disconnect":
                break
            if message.get("bytes") is not None:
                pcm = message["bytes"]
                if session.owner is not client:
                    continue
                if len(pcm) > 64000 or len(pcm) % 2:
                    await client.send({"type": "error", "code": "audio_format", "message": "音频格式错误，请重新开始。"})
                    continue
                for segment in client.segmenter.feed(pcm):
                    await session.submit(segment)
                continue
            try:
                control = json.loads(message.get("text", ""))
                if not isinstance(control, dict) or control.get("type") != "capture" or not isinstance(control.get("on"), bool):
                    raise ValueError("Invalid control")
            except (ValueError, TypeError):
                await client.send({"type": "error", "code": "control_format", "message": "连接指令错误，请刷新页面。"})
                continue
            if control["on"]:
                if session.owner not in (None, client):
                    await client.send({"type": "error", "code": "mic_busy", "message": "另一台设备正在聆听，请先在那台设备上暂停。"})
                    continue
                if session.owner is not client:
                    client.segmenter = Segmenter()
                    session.owner = client
                await client.send({"type": "capture", "on": True})
                await client.send({"type": "status", "state": "listening"})
            else:
                if session.owner is client:
                    session.owner = None
                    await session.submit(client.segmenter.flush())
                await client.send({"type": "capture", "on": False})
    except (WebSocketDisconnect, RuntimeError, OSError, TimeoutError):
        pass
    finally:
        session.clients.discard(client)
        if session.owner is client:
            session.owner = None
            await session.submit(client.segmenter.flush())


@app.get("/")
async def index():
    return FileResponse(ROOT / "web" / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=ROOT / "web", check_dir=False), name="web")
