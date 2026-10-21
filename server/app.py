import asyncio
import io
import json
import logging
import time
import uuid
import wave
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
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
logger.setLevel(logging.INFO)
if not logger.handlers:
    handler = logging.StreamHandler()
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(handler)
logger.propagate = False
ROOT = Path(__file__).resolve().parent.parent


def wav_bytes(pcm: bytes) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        wav.writeframes(pcm)
    return output.getvalue()


@dataclass
class Utterance:
    sequence: int
    id: str = field(default_factory=lambda: uuid.uuid4().hex)
    revision: int = 0
    terminal: bool = False  # Also true while a final is queued/in flight.


@dataclass
class Job:
    utterance: Utterance
    pcm: bytes
    kind: str
    queued_at: float = field(default_factory=time.monotonic)


class Client:
    def __init__(self, socket: WebSocket):
        self.socket = socket
        self.lock = asyncio.Lock()
        self.segmenter = Segmenter()
        self.utterance: Utterance | None = None

    async def send(self, event: dict):
        async with self.lock:
            await asyncio.wait_for(self.socket.send_json(event), timeout=2)


class Session:
    def __init__(self, models: Models):
        self.models = models
        self.clients: set[Client] = set()
        self.owner: Client | None = None
        self.history: dict[str, dict] = {}
        self.sequence = 0
        self.queue: asyncio.Queue[Job] = asyncio.Queue(maxsize=4)
        self.draft: Job | None = None
        self.ready = asyncio.Event()

    def snapshot(self):
        return sorted(self.history.values(), key=lambda item: item["sequence"])

    async def publish(self, utterance: Utterance, state: str, original="", translation=""):
        utterance.revision += 1
        event = {"type": "utterance", "id": utterance.id, "sequence": utterance.sequence,
                 "revision": utterance.revision, "original": original,
                 "translation": translation, "state": state}
        if state == "error":
            event["detail"] = "这段语音暂时无法翻译，请重试。"
        self.history[utterance.id] = event
        if len(self.history) > 30:
            del self.history[min(self.history, key=lambda key: self.history[key]["sequence"])]
        await self.broadcast(event)

    async def broadcast(self, event: dict):
        async def deliver(client):
            try:
                await client.send(event)
            except (TimeoutError, RuntimeError, OSError, WebSocketDisconnect):
                with suppress(Exception):
                    await client.socket.close(code=1011)
        await asyncio.gather(*(deliver(client) for client in tuple(self.clients)))

    async def submit(self, client: Client, pcm: bytes | None, kind="final"):
        if pcm is None:
            return
        if client.utterance is None:
            self.sequence += 1
            client.utterance = Utterance(self.sequence)
        utterance = client.utterance
        job = Job(utterance, pcm, kind)
        if kind == "draft":
            self.draft = job
            self.ready.set()
            return
        client.utterance = None
        utterance.terminal = True
        if self.draft and self.draft.utterance is utterance:
            self.draft = None
        try:
            self.queue.put_nowait(job)
            self.ready.set()
        except asyncio.QueueFull:
            await self.publish(utterance, "discarded")
            await self.broadcast({"type": "error", "code": "overloaded", "message": "处理跟不上说话速度，已跳过一段语音。请稍停片刻。"})

    async def worker(self):
        while True:
            await self.ready.wait()
            if not self.queue.empty():
                job = self.queue.get_nowait()
            elif self.draft is not None:
                job, self.draft = self.draft, None
            else:
                self.ready.clear()
                continue
            utterance = job.utterance
            started = time.monotonic()
            queue_wait = started - job.queued_at
            asr_time = mt_time = 0.0
            original = ""
            try:
                await self.broadcast({"type": "status", "state": "processing"})
                if job.kind == "draft" and utterance.terminal:
                    continue
                stage = time.monotonic()
                try:
                    original = (await self.models.transcribe(wav_bytes(job.pcm))).strip()
                finally:
                    asr_time = time.monotonic() - stage
                if job.kind == "draft" and utterance.terminal:
                    continue
                if not original:
                    if job.kind == "final":
                        await self.publish(utterance, "discarded")
                    continue
                context = [(item["original"], item["translation"]) for item in self.snapshot()
                           if item["state"] == "final"][-6:]
                stage = time.monotonic()
                try:
                    translation = (await self.models.translate(original, context)).strip()
                finally:
                    mt_time = time.monotonic() - stage
                if not translation:
                    raise ValueError("Translation was empty")
                if job.kind == "final" or not utterance.terminal:
                    await self.publish(utterance, job.kind, original, translation)
            except asyncio.CancelledError:
                raise
            except Exception:
                # Model exceptions can contain private request/response data.
                logger.warning("Subtitle processing failed kind=%s", job.kind)
                if job.kind == "final":
                    await self.publish(utterance, "error", original)
            finally:
                logger.info("Subtitle kind=%s audio_s=%.2f queue_s=%.3f asr_s=%.3f mt_s=%.3f",
                            job.kind, len(job.pcm) / 32000, queue_wait, asr_time, mt_time)
                if job.kind == "final":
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
    # Captions, HTML and API responses must never be cached. Static assets are
    # revalidated with their ETag so a phone does not re-download them each visit.
    cacheable = {"/app.js", "/pcm-worklet.js", "/styles.css", "/icon.svg", "/manifest.webmanifest"}
    response.headers["Cache-Control"] = (
        "public, no-cache" if request.url.path in cacheable else "no-store"
    )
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
        await client.send({"type": "session", "capturing": False, "utterances": session.snapshot()})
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
                for kind, segment in client.segmenter.feed(pcm):
                    await session.submit(client, segment, kind)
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
                    await session.submit(client, client.segmenter.flush())
                await client.send({"type": "capture", "on": False})
    except (WebSocketDisconnect, RuntimeError, OSError, TimeoutError):
        pass
    finally:
        session.clients.discard(client)
        if session.owner is client:
            session.owner = None
            await session.submit(client, client.segmenter.flush())


@app.get("/")
async def index():
    return FileResponse(ROOT / "web" / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/", StaticFiles(directory=ROOT / "web", check_dir=False), name="web")
