const $ = (id) => document.getElementById(id);
const MAX_UTTERANCES = 20;
const sizes = [30, 38, 46, 54];
const sizeNames = ["中", "大", "特大", "最大"];
let sizeIndex = 1;
let showOriginal = false;
let utterances = [];
// Keep terminal IDs beyond the visible rail, without growing for a long session.
const MAX_REMEMBERED_UTTERANCES = 256;
let remembered = new Map();
let retiredThrough = -1;
let lastSequence = -1;
let socket;
let sessionReady = false;
let serviceReady = false;
let starting = false;
let capturing = false;
let generation = 0;
let stream;
let context;
let worklet;
let wakeLock;
let retryTimer;
let retryDelay = 1000;
let levelTarget = 0;
let levelShown = 0;
let levelFrame;
let pinned = true;
let lastRendered = "";

try {
  const preferences = JSON.parse(
    localStorage.getItem("listening-preferences") || "{}",
  );
  if (
    Number.isInteger(preferences.size) &&
    preferences.size >= 0 &&
    preferences.size < sizes.length
  )
    sizeIndex = preferences.size;
  showOriginal = preferences.original === true;
} catch {
  /* Reading preferences must never prevent listening. */
}

function preferencesChanged() {
  document.documentElement.style.setProperty(
    "--subtitle-size",
    `${sizes[sizeIndex]}px`,
  );
  $("size-value").textContent = sizeNames[sizeIndex];
  $("smaller").disabled = sizeIndex === 0;
  $("larger").disabled = sizeIndex === sizes.length - 1;
  $("show-original").checked = showOriginal;
  try {
    localStorage.setItem(
      "listening-preferences",
      JSON.stringify({ size: sizeIndex, original: showOriginal }),
    );
  } catch {
    /* Private browsing is supported. */
  }
  renderUtterances();
}

function notice(message = "") {
  $("notice").textContent = message;
  $("notice").hidden = !message;
}

function activity(state, detail) {
  const states = {
    listening: ["正在聆听", "麦克风已开启，实时字幕会随说话更新。"],
    processing: ["正在翻译", "正在识别和翻译，请稍候。"],
    paused: ["已暂停", "麦克风已关闭。点开始，继续听英语。"],
  };
  const [label, description] = states[state] || states.paused;
  $("activity").textContent = label;
  $("activity").classList.toggle("live", capturing);
  document.body.dataset.state = state in states ? state : "paused";
  $("listening-detail").textContent = detail || description;
}

// Peak level of one 100 ms PCM frame, curved to make speech visible early.
function sampleLevel(frame) {
  const view = new Int16Array(frame);
  let peak = 0;
  for (let i = 0; i < view.length; i++) {
    const value = view[i] < 0 ? -view[i] : view[i];
    if (value > peak) peak = value;
  }
  const level = Math.max(0, (peak / 32768 - 0.006) / 0.994);
  return Math.min(1, Math.pow(level, 0.65));
}

function startLevel() {
  if (levelFrame) return;
  const tick = () => {
    const rate = levelTarget > levelShown ? 0.55 : 0.16;
    levelShown += (levelTarget - levelShown) * rate;
    document.documentElement.style.setProperty("--level", levelShown.toFixed(4));
    levelFrame = requestAnimationFrame(tick);
  };
  levelFrame = requestAnimationFrame(tick);
}

function stopLevel() {
  if (levelFrame) cancelAnimationFrame(levelFrame);
  levelFrame = undefined;
  levelTarget = 0;
  levelShown = 0;
  document.documentElement.style.setProperty("--level", "0");
}

function updateControls() {
  $("capture").disabled =
    !window.isSecureContext ||
    (!capturing &&
      (starting || !sessionReady || !serviceReady || document.hidden));
  $("capture-label").textContent = starting
    ? "正在开启麦克风…"
    : capturing
      ? "暂停聆听"
      : "开始听英语";
  $("capture").classList.toggle("active", capturing);
  $("capture").setAttribute("aria-pressed", String(capturing));
  $("control-note").textContent = capturing
    ? "正在收音 · 请保持页面在前台"
    : "只需在这部手机上开启麦克风";
}

function scrollToLatest() {
  const scroller = $("stage-scroll");
  if (scroller && pinned) scroller.scrollTop = scroller.scrollHeight;
}

function renderUtterances() {
  const latest = utterances.at(-1);
  $("empty-state").hidden = !!latest;
  $("current").hidden = !latest;
  if (latest) {
    $("current").dataset.state = latest.state;
    $("current-label").textContent =
      latest.state === "draft" ? "实时字幕 · 可能修正" : "最新一句";
    // Announce settled lines to screen readers, but not every growing draft.
    $("current-translation").setAttribute(
      "aria-live",
      latest.state === "draft" ? "off" : "polite",
    );
    $("current-translation").textContent =
      latest.translation ||
      (latest.state === "error" ? "这一句暂时没能翻译" : "正在听写…");
    $("current-original").textContent = latest.original || "";
    $("current-original").hidden = !showOriginal || !latest.original;
    $("current-error").textContent =
      latest.state === "error"
        ? latest.detail || "请继续说下一句，或稍后重试。"
        : "";
    $("current-error").hidden = latest.state !== "error";
  }
  // Sequence order keeps a late older final above the newest live line.
  const history = utterances.slice(0, -1);
  // The history hint only makes sense once a conversation has started; showing
  // it in the idle state duplicated the empty-state copy and moved on first use.
  $("history-empty").hidden = history.length > 0 || !latest;
  $("history-list").replaceChildren(
    ...history.map((utterance) => {
      const item = document.createElement("li");
      item.dataset.state = utterance.state;
      if (utterance.state === "draft") {
        const label = document.createElement("span");
        label.className = "eyebrow";
        label.textContent = "实时字幕 · 可能修正";
        item.append(label);
      }
      const translation = document.createElement("p");
      translation.className = "translation";
      translation.textContent =
        utterance.translation ||
        (utterance.state === "draft" ? "正在听写…" : "这一句暂时没能翻译");
      item.append(translation);
      if (showOriginal && utterance.original) {
        const original = document.createElement("p");
        original.className = "original";
        original.lang = "en";
        original.textContent = utterance.original;
        item.append(original);
      }
      if (utterance.state === "error") {
        const error = document.createElement("p");
        error.className = "utterance-error";
        error.textContent = utterance.detail || "翻译未完成";
        item.append(error);
      }
      return item;
    }),
  );
  const line = $("current-translation");
  // Revisions (including draft → final) must never hide a line being read.
  if (latest?.state === "draft" || latest?.id !== lastRendered)
    line.classList.remove("settle");
  if (latest && latest.id !== lastRendered && latest.state !== "draft") {
    void line.offsetWidth;
    line.classList.add("settle");
  }
  lastRendered = latest?.id;
  scrollToLatest();
}

function addUtterance(utterance) {
  if (
    !utterance ||
    !["draft", "final", "error", "discarded"].includes(utterance.state) ||
    utterance.id == null
  )
    return;
  const previous = remembered.get(utterance.id);
  if (previous && previous.state !== "draft") return;
  const versioned =
    Number.isSafeInteger(utterance.sequence) && utterance.sequence >= 0 &&
    Number.isSafeInteger(utterance.revision) && utterance.revision >= 0;
  if (!versioned && (
    utterance.sequence != null || utterance.revision != null ||
    !["final", "error"].includes(utterance.state) || previous
  )) return;
  const sequence = versioned ? utterance.sequence : lastSequence + 1;
  if (sequence <= retiredThrough) return;
  if (previous && (
    sequence !== previous.sequence || utterance.revision <= previous.revision
  )) return;
  const accepted = { ...utterance, sequence };
  lastSequence = Math.max(lastSequence, sequence);
  remembered.set(utterance.id, accepted);
  if (remembered.size > MAX_REMEMBERED_UTTERANCES) {
    const oldest = [...remembered.values()].sort((a, b) => a.sequence - b.sequence)[0];
    remembered.delete(oldest.id);
    retiredThrough = Math.max(retiredThrough, oldest.sequence);
  }
  const index = utterances.findIndex((item) => item.id === utterance.id);
  if (utterance.state === "discarded") {
    if (index >= 0) utterances.splice(index, 1);
    return;
  }
  if (index >= 0) utterances[index] = accepted;
  else utterances.push(accepted);
  utterances.sort((a, b) => a.sequence - b.sequence);
  utterances = utterances.slice(-MAX_UTTERANCES);
}

function sendCapture(on) {
  if (socket?.readyState === WebSocket.OPEN)
    socket.send(JSON.stringify({ type: "capture", on }));
}

function stopCapture(detail, notify = true) {
  generation++;
  capturing = false;
  starting = false;
  stopLevel();
  if (worklet) {
    worklet.port.onmessage = null;
    worklet.disconnect();
    worklet = undefined;
  }
  stream?.getTracks().forEach((track) => track.stop());
  stream = undefined;
  const previousContext = context;
  context = undefined;
  previousContext?.close().catch(() => {});
  const previousLock = wakeLock;
  wakeLock = undefined;
  previousLock?.release().catch(() => {});
  if (notify) sendCapture(false);
  activity("paused", detail);
  updateControls();
}

async function requestWakeLock(token) {
  if (!("wakeLock" in navigator)) return;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (token !== generation || !capturing) await lock.release();
    else wakeLock = lock;
  } catch {
    /* Capture works even when battery policy denies the wake lock. */
  }
}

async function startCapture() {
  if (starting || capturing || !sessionReady || !serviceReady) return;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    notice(
      "无法使用麦克风。请通过已受信任的 HTTPS 地址打开本页，并允许浏览器使用麦克风。",
    );
    return;
  }
  if (!window.AudioWorkletNode) {
    notice("此浏览器不支持实时收音。请更新 Safari 或 Chrome 后重试。");
    return;
  }
  const token = ++generation;
  starting = true;
  notice();
  updateControls();
  try {
    // Create/resume within the user's gesture for iOS audio activation.
    context = new AudioContext();
    await context.resume();
    if (token !== generation) return;
    const acquired = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    if (token !== generation) {
      acquired.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = acquired;
    await context.audioWorklet.addModule("/pcm-worklet.js");
    if (token !== generation) return;
    const source = context.createMediaStreamSource(stream);
    worklet = new AudioWorkletNode(context, "pcm16-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    const silent = context.createGain();
    silent.gain.value = 0;
    source.connect(worklet).connect(silent).connect(context.destination);
    worklet.port.onmessage = ({ data }) => {
      if (!capturing || token !== generation) return;
      levelTarget = sampleLevel(data);
      if (socket?.readyState !== WebSocket.OPEN) {
        stopCapture("连接已中断，麦克风已关闭。重新连接后请点开始。", false);
      } else if (socket.bufferedAmount + data.byteLength > 32000) {
        stopCapture("网络传输跟不上收音，已暂停。请检查 Wi-Fi 后点开始。");
        notice("音频发送积压，已停止麦克风，避免继续积累延迟。");
      } else socket.send(data);
    };
    worklet.onprocessorerror = () => {
      stopCapture();
      notice("音频处理出现问题，请点开始重试。");
    };
    stream.getAudioTracks().forEach((track) =>
      track.addEventListener("ended", () => {
        if (token === generation) {
          stopCapture();
          notice("麦克风已被系统关闭。请检查权限后重新开始。");
        }
      }),
    );
    context.addEventListener("statechange", () => {
      if (token === generation && capturing && context?.state !== "running") {
        stopCapture("系统暂停了收音。请保持页面在前台，再点开始。");
      }
    });
    capturing = true;
    starting = false;
    pinned = true;
    sendCapture(true);
    activity("listening");
    updateControls();
    startLevel();
    void requestWakeLock(token);
  } catch (error) {
    if (token !== generation) return;
    stopCapture();
    const messages = {
      NotAllowedError:
        "麦克风未获允许。请在浏览器的网站设置中允许麦克风，然后点开始重试。",
      NotFoundError: "没有找到可用的麦克风。请检查手机或耳机后重试。",
      NotReadableError:
        "麦克风暂时无法使用，可能正被其他应用占用。请关闭其他录音应用后重试。",
    };
    notice(
      messages[error.name] ||
        "无法开启收音。请检查麦克风权限，保持页面在前台后重试。",
    );
  }
}

async function checkService() {
  try {
    const response = await fetch("/api/status", {
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401) {
      stopCapture(undefined, false);
      location.replace("/login");
      return;
    }
    if (!response.ok) throw new Error("status");
    const status = await response.json();
    serviceReady = status.ready === true;
    if (serviceReady) notice();
    if (!serviceReady) {
      const unavailable = [
        !status.asr?.ready && `英语识别：${status.asr?.detail || "尚未就绪"}`,
        !status.translation?.ready &&
          `中文翻译：${status.translation?.detail || "尚未就绪"}`,
      ]
        .filter(Boolean)
        .join("；");
      notice(`家庭服务器还未准备好。${unavailable}。请稍后重试。`);
    }
  } catch {
    serviceReady = false;
    notice("暂时无法检查家庭服务器。请确认手机与服务器在同一网络，然后重试。");
  }
  $("retry").hidden = serviceReady && sessionReady;
  updateControls();
}

function connect() {
  clearTimeout(retryTimer);
  if (
    socket &&
    [WebSocket.OPEN, WebSocket.CONNECTING].includes(socket.readyState)
  )
    return;
  sessionReady = false;
  $("connection-text").textContent = "正在连接家庭服务器…";
  socket = new WebSocket(
    `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws`,
  );
  socket.addEventListener("message", ({ data }) => {
    let message;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (message.type === "session") {
      utterances = [];
      remembered = new Map();
      retiredThrough = -1;
      lastSequence = -1;
      lastRendered = undefined;
      for (const utterance of (Array.isArray(message.utterances)
        ? message.utterances
        : []
      ))
        addUtterance(utterance);
      renderUtterances();
      sessionReady = true;
      retryDelay = 1000;
      $("connection-text").textContent = "已连接家庭服务器";
      $("connection-dot").classList.add("online");
      // A recovered server session is never permission to reopen the mic.
      if (message.capturing && !capturing) sendCapture(false);
      updateControls();
      $("retry").hidden = serviceReady;
    } else if (message.type === "utterance") {
      addUtterance(message);
      renderUtterances();
    } else if (message.type === "status") {
      if (
        capturing ||
        message.state === "processing" ||
        message.state === "paused"
      )
        activity(message.state, message.detail);
    } else if (
      message.type === "capture" &&
      message.on === false &&
      (capturing || starting)
    ) {
      stopCapture("服务器已暂停收音。点开始可重新聆听。", false);
    } else if (message.type === "error") {
      stopCapture();
      notice(message.message || "服务器处理出现问题，请稍后重试。");
    }
  });
  socket.addEventListener("close", () => {
    sessionReady = false;
    stopCapture("连接已中断，麦克风已关闭。重新连接后请点开始。", false);
    $("connection-text").textContent = "连接中断 · 正在重新连接";
    $("connection-dot").classList.remove("online");
    $("retry").hidden = false;
    retryTimer = setTimeout(() => {
      connect();
      void checkService();
    }, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15000);
  });
  socket.addEventListener("error", () => socket.close());
}

$("capture").addEventListener("click", () =>
  capturing ? stopCapture() : void startCapture(),
);
$("retry").addEventListener("click", () => {
  notice();
  connect();
  void checkService();
});
// Stop auto-following once the reader scrolls back to re-read an older line.
$("stage-scroll").addEventListener("scroll", () => {
  const scroller = $("stage-scroll");
  pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 72;
});
$("show-original").addEventListener("change", (event) => {
  showOriginal = event.target.checked;
  preferencesChanged();
});
$("smaller").addEventListener("click", () => {
  sizeIndex = Math.max(0, sizeIndex - 1);
  preferencesChanged();
});
$("larger").addEventListener("click", () => {
  sizeIndex = Math.min(sizes.length - 1, sizeIndex + 1);
  preferencesChanged();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && (capturing || starting))
    stopCapture("页面进入后台，麦克风已关闭。回来后请点开始。");
  updateControls();
});
window.addEventListener("pagehide", () => stopCapture(undefined));
window.addEventListener("online", () => {
  connect();
  void checkService();
});
preferencesChanged();
connect();
void checkService();
$("insecure-guidance").hidden = window.isSecureContext;
