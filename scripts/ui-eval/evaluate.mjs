/**
 * UI/UX/performance evaluation for Family Translator.
 *
 * Runs the real app (real auth, real assets, real WebSocket) in headless
 * Chromium and records:
 *   - screenshots of every meaningful UI state at phone/tablet/desktop sizes,
 *     light and dark, plus login and focus/keyboard states
 *   - HAR archives and WebSocket frame timelines
 *   - contrast, touch-target, font-size, overflow and layout geometry audits
 *   - page-load metrics (FCP/LCP/CLS/TBT/transfer) plain and with CPU/network
 *     throttling that approximates a mid-range phone
 *   - a live end-to-end run with the real local models via a fake microphone,
 *     timing the first draft, the settled final, layout jumps and frame rate
 *
 * Usage:
 *   node evaluate.mjs                 # spawns its own app on 127.0.0.1:8099
 *   node evaluate.mjs --fixture-only
 *   node evaluate.mjs --live-only
 *   node evaluate.mjs --base-url http://127.0.0.1:8080 --access-code ...
 *
 * Optional: --audio path.wav (fake microphone input, 16 kHz mono PCM).
 */

import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, webkit } from "playwright";

import { writeGallery } from "./gallery.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const PORT = Number(option("port", "8099"));
const BASE = option("base-url", `http://127.0.0.1:${PORT}`);
const ACCESS_CODE = option("access-code", "24681357");
const SESSION_SECRET = option("session-secret", "eval-only-secret-0123456789abcdef");
const AUDIO = path.resolve(option("audio", path.join(ROOT, ".amp/in/audio/eval-speech.wav")));
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = path.resolve(option("out", path.join(ROOT, ".amp/out", `ui-eval-${STAMP}`)));
const FIXTURE_ONLY = flag("fixture-only");
const LIVE_ONLY = flag("live-only");
const STRESS_ONLY = flag("stress-only");
const WEBKIT_ONLY = flag("webkit-only");
const MERGE = flag("merge");

const VIEWPORTS = [
  { name: "iphone-se", width: 375, height: 667, dpr: 2, mobile: true },
  { name: "iphone-15", width: 393, height: 852, dpr: 3, mobile: true },
  { name: "android-360", width: 360, height: 740, dpr: 3, mobile: true },
  { name: "pixel-7", width: 412, height: 915, dpr: 2.625, mobile: true },
  { name: "ipad", width: 768, height: 1024, dpr: 2, mobile: true },
  { name: "desktop", width: 1280, height: 800, dpr: 1, mobile: false },
];

const PHONE_SCENARIOS = [
  "login",
  "empty",
  "listening",
  "draft",
  "history",
  "error",
  "offline",
  "not-ready",
  "mic-denied",
  "help",
  "focus",
];

const LINES = [
  ["Please turn left after the school, not before it.", "过了学校再左转，不要在学校前左转。"],
  ["We will have dinner after six.", "我们六点以后吃晚饭。"],
  ["Do not give him peanuts because he is allergic.", "不要给他花生，因为他过敏。"],
  ["The bus stops just past the pharmacy on the right.", "公交车就停在右边药店过去一点。"],
  ["Can you bring the blue umbrella from the hallway?", "你能把走廊里那把蓝伞拿过来吗？"],
  ["Grandma is resting, so please keep your voice down.", "奶奶在休息，请把声音放低一点。"],
  ["We need to take the second exit at the roundabout.", "我们在环岛要走第二个出口。"],
  ["Thank you for waiting, the doctor will see you soon.", "谢谢您等候，医生马上会给您看。"],
  ["It might rain later, so take a jacket.", "待会儿可能会下雨，带件外套吧。"],
  ["The keys are in the drawer beside the door.", "钥匙在门旁边的抽屉里。"],
];

function fixtureSession() {
  const history = LINES.slice(0, 6).map(([original, translation], index) => ({
    type: "utterance",
    id: `fixture-${index + 1}`,
    sequence: index + 1,
    revision: 2,
    state: "final",
    original,
    translation,
  }));
  const draft = {
    type: "utterance",
    id: "fixture-draft",
    sequence: history.length + 1,
    revision: 1,
    state: "draft",
    original: "We are walking past the school and then turning left toward the library because",
    translation: "我们正走过学校，然后向左转去图书馆，因为……",
  };
  return { history, draft };
}

/* ── shared init script: perf observers, frame sampler, timings ────────── */

function perfScript() {
  const log = (window.__eval = {
    t0: performance.now(),
    navStart: performance.timeOrigin,
    lcp: [],
    cls: [],
    longTasks: [],
    frames: [],
    rects: [],
    events: [],
    sent: [],
    errors: [],
  });
  window.addEventListener("error", (event) => {
    log.errors.push({ t: performance.now() - log.t0, message: String(event.message) });
  });
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        log.lcp.push({ t: entry.startTime, size: entry.size, element: entry.element?.tagName || null });
    }).observe({ type: "largest-contentful-paint", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.hadRecentInput) continue;
        log.cls.push({ t: entry.startTime, value: entry.value });
      }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        log.longTasks.push({ t: entry.startTime, duration: entry.duration, name: entry.name });
    }).observe({ type: "longtask", buffered: true });
  } catch {}
  const tick = (time) => {
    log.frames.push(time);
    if (log.frames.length > 2400) log.frames.shift();
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const sample = () => {
    const line = document.querySelector("#current-translation");
    const rect = line?.getBoundingClientRect();
    log.rects.push({
      t: performance.now() - log.t0,
      text: (line?.textContent || "").slice(0, 32),
      state: document.body.dataset.state,
      label: document.querySelector("#current-label")?.textContent || "",
      top: rect ? Math.round(rect.top) : null,
      height: rect ? Math.round(rect.height) : null,
      lines: rect ? Math.round(rect.height / (parseFloat(getComputedStyle(line).lineHeight) || rect.height)) : null,
      scrollTop: document.querySelector("#stage-scroll")?.scrollTop ?? null,
      scrollHeight: document.querySelector("#stage-scroll")?.scrollHeight ?? null,
    });
    if (log.rects.length > 4000) log.rects.shift();
    setTimeout(sample, 120);
  };
  window.addEventListener("load", () => setTimeout(sample, 100));
}

/* ── fixture mode: scripted WebSocket so every UI state is reproducible ── */

function fixtureScript(config) {
  const log = window.__eval;
  log.mode = "fixture";
  log.received = [];
  Object.assign(log, { fixtureConfig: config });
  let socket = null;
  class FakeSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url) {
      super();
      this.url = String(url);
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.binaryType = "blob";
      socket = this;
      log.socket = this;
      setTimeout(() => {
        if (this.readyState !== 0) return;
        if (config.dead) return this._close();
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        this._emit({ type: "session", capturing: false, utterances: config.session || [] });
      }, 25);
    }
    send(data) {
      const text = typeof data === "string";
      log.sent.push({
        t: Math.round(performance.now() - log.t0),
        kind: text ? "text" : "audio",
        size: text ? data.length : data.byteLength,
      });
      if (text && config.echoCapture) {
        try {
          const message = JSON.parse(data);
          if (message.type === "capture") setTimeout(() => this._emit({ type: "capture", on: message.on }), 5);
        } catch {}
      }
    }
    _emit(event) {
      log.received.push({ t: Math.round(performance.now() - log.t0), ...event });
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
    }
    _close() {
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent("close", { code: 1006 }));
    }
    close() {
      this._close();
    }
  }
  window.WebSocket = FakeSocket;
  log.push = (event) => socket?._emit(event);
  log.drop = () => {
    config.dead = true;
    socket?._close();
  };
}

/* ── live mode: instrument the real WebSocket without changing behaviour ─ */

function liveScript() {
  const log = window.__eval;
  log.mode = "live";
  const Native = window.WebSocket;
  const parse = (data) => {
    if (typeof data !== "string") return null;
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  };
  const record = (direction, data) => {
    const text = typeof data === "string";
    log.events.push({
      t: Math.round(performance.now() - log.t0),
      direction,
      kind: text ? "text" : "audio",
      size: text ? data.length : data.byteLength,
      body: text ? parse(data) : null,
    });
    if (log.events.length > 3000) log.events.shift();
  };
  function Wrapped(url, protocols) {
    const socket = protocols === undefined ? new Native(url) : new Native(url, protocols);
    socket.addEventListener("message", (event) => record("in", event.data));
    const send = Native.prototype.send;
    socket.send = function (data) {
      record("out", data);
      return send.call(this, data);
    };
    return socket;
  }
  Wrapped.prototype = Native.prototype;
  for (const key of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) Wrapped[key] = Native[key];
  window.WebSocket = Wrapped;
}

/* ── page helpers ──────────────────────────────────────────────────────── */

function contextOptions(viewport, scheme, storageState, harPath) {
  return {
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: viewport.dpr,
    isMobile: viewport.mobile,
    hasTouch: viewport.mobile,
    colorScheme: scheme,
    storageState: storageState || undefined,
    permissions: ["microphone"],
    ignoreHTTPSErrors: true,
    recordHar: harPath ? { path: harPath, content: "embed", mode: "full" } : undefined,
  };
}

async function settle(page, delay = 700) {
  await page.waitForLoadState("load").catch(() => {});
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
  await page.waitForTimeout(delay);
}

async function focusRing(page) {
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    const id = await page.evaluate(() => document.activeElement?.id || document.activeElement?.className || "");
    if (String(id).includes("capture")) return true;
  }
  return false;
}

/* ── audits ────────────────────────────────────────────────────────────── */

function auditPage() {
  const parse = (value) => {
    const text = String(value).trim();
    const rgb = text.match(/rgba?\(([^)]+)\)/);
    if (rgb) {
      const parts = rgb[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
    }
    // Chrome serializes some resolved custom properties as color(srgb 0..1 0..1 0..1).
    const srgb = text.match(/color\(\s*srgb\s+([^)]+)\)/);
    if (srgb) {
      const parts = srgb[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return { r: parts[0] * 255, g: parts[1] * 255, b: parts[2] * 255, a: parts.length > 3 ? parts[3] : 1 };
    }
    return null;
  };
  const over = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  const background = (element) => {
    let node = element;
    let result = null;
    while (node && node !== document.documentElement) {
      const color = parse(getComputedStyle(node).backgroundColor);
      if (color && color.a > 0) {
        result = result ? over(result, color) : color;
        if (color.a >= 1) return result;
      }
      node = node.parentElement;
    }
    return result || { r: 243, g: 241, b: 233, a: 1 };
  };
  const channel = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (c) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  const ratio = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const describe = (element) => {
    if (element.id) return `#${element.id}`;
    const classes = (element.getAttribute("class") || "")
      .split(" ")
      .filter(Boolean)
      .map((name) => `.${name}`)
      .join("");
    return classes || element.tagName.toLowerCase();
  };
  const selectorLabels = [
    [".brand-text", "brand"],
    [".brand-text small", "brand tagline"],
    [".language", "language pill"],
    ["#connection-text", "connection status"],
    [".stage-title", "stage title"],
    [".empty-title", "empty headline"],
    [".empty-detail", "empty detail"],
    [".rail-note", "rail note"],
    ["#current-label", "current label"],
    ["#current-translation", "current subtitle"],
    ["#current-original", "current original"],
    ["#current .utterance-error", "current error"],
    ["#history-list li:nth-last-child(1) .translation", "history newest"],
    ["#history-list li:nth-last-child(2) .translation", "history 2nd"],
    ["#history-list li:nth-last-child(3) .translation", "history 3rd"],
    ["#history-list li:nth-last-child(4) .translation", "history 4th"],
    ["#history-list .original", "history original"],
    ["#activity", "activity badge"],
    ["#listening-detail", "activity detail"],
    [".control-note", "control note"],
    [".prefs .toggle span:last-child", "original toggle label"],
    ["#size-label", "size label"],
    ["#size-value", "size value"],
    [".help summary", "help summary"],
    [".help p", "help body"],
    ["footer", "footer"],
    ["#notice", "notice"],
    [".capture", "capture button"],
    [".text-button", "text button"],
  ];
  const contrast = [];
  for (const [selector, label] of selectorLabels) {
    const element = document.querySelector(selector);
    if (!visible(element)) continue;
    const style = getComputedStyle(element);
    const foreground = parse(style.color);
    if (!foreground) continue;
    const behind = background(element);
    const composed = foreground.a < 1 ? over(foreground, behind) : foreground;
    const size = parseFloat(style.fontSize);
    const weight = Number(style.fontWeight) || 400;
    const large = size >= 24 || (size >= 18.66 && weight >= 700);
    const need = large ? 3 : 4.5;
    const value = ratio(composed, behind);
    contrast.push({
      label,
      selector,
      ratio: Math.round(value * 100) / 100,
      required: need,
      passes: value >= need,
      fontPx: Math.round(size * 10) / 10,
      weight,
      color: style.color,
      background: `rgb(${Math.round(behind.r)}, ${Math.round(behind.g)}, ${Math.round(behind.b)})`,
    });
  }

  const interactive = [...document.querySelectorAll("button, a, input, summary")].filter(visible);
  const targets = interactive.map((element) => {
    const rect = element.getBoundingClientRect();
    return {
      name: describe(element),
      tag: element.tagName.toLowerCase(),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      meets44: rect.width >= 44 && rect.height >= 44,
      meets24: rect.width >= 24 && rect.height >= 24,
      disabled: element.disabled === true,
    };
  });

  const textSizes = [...document.querySelectorAll(".app *")].filter((element) => {
    if (!visible(element)) return false;
    return [...element.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim().length > 1);
  }).map((element) => ({
    name: describe(element),
    px: Math.round(parseFloat(getComputedStyle(element).fontSize) * 10) / 10,
  }));

  const scroll = document.scrollingElement || document.documentElement;
  const box = (selector) => {
    const element = document.querySelector(selector);
    if (!element || !visible(element)) return null;
    const rect = element.getBoundingClientRect();
    return {
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      height: Math.round(rect.height),
      width: Math.round(rect.width),
      inViewport: rect.top >= 0 && rect.bottom <= window.innerHeight + 1,
    };
  };
  const capture = document.querySelector("#capture");
  const captureRect = capture?.getBoundingClientRect();
  const recent = document.querySelector("#history-list li:nth-last-child(1) .translation");
  const recentStyle = recent ? getComputedStyle(recent) : null;

  return {
    viewport: { width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio },
    document: {
      scrollWidth: scroll.scrollWidth,
      scrollHeight: scroll.scrollHeight,
      horizontalOverflow: scroll.scrollWidth > window.innerWidth + 1,
      pageHeight: Math.round(scroll.scrollHeight),
    },
    layout: {
      topbar: box(".topbar"),
      stage: box(".stage"),
      statusline: box(".statusline"),
      dock: box(".dock"),
      prefs: box(".prefs"),
      help: box(".help"),
      footer: box("footer"),
      capture: captureRect
        ? {
            top: Math.round(captureRect.top),
            bottom: Math.round(captureRect.bottom),
            height: Math.round(captureRect.height),
            width: Math.round(captureRect.width),
            inViewport: captureRect.top >= 0 && captureRect.bottom <= window.innerHeight + 1,
          }
        : null,
      captureBelowFold: captureRect ? captureRect.top >= window.innerHeight : null,
      stageHeightRatio: document.querySelector(".stage")
        ? Math.round((document.querySelector(".stage").getBoundingClientRect().height / window.innerHeight) * 100) / 100
        : null,
    },
    typography: {
      rootPx: parseFloat(getComputedStyle(document.documentElement).fontSize),
      subtitlePx: document.querySelector("#current-translation")
        ? parseFloat(getComputedStyle(document.querySelector("#current-translation")).fontSize)
        : null,
      historyNewestPx: recentStyle ? parseFloat(recentStyle.fontSize) : null,
      below12: textSizes.filter((item) => item.px < 12),
      below14: textSizes.filter((item) => item.px < 14),
    },
    contrast,
    targets,
    targetViolations44: targets.filter((item) => !item.meets44 && !item.disabled),
    targetViolations24: targets.filter((item) => !item.meets24 && !item.disabled),
    textSamples: textSizes.slice(0, 80),
  };
}

function metricsInPage() {
  const navigation = performance.getEntriesByType("navigation")[0];
  const resources = performance.getEntriesByType("resource").map((entry) => ({
    name: entry.name.replace(location.origin, ""),
    type: entry.initiatorType,
    transfer: entry.transferSize || 0,
    encoded: entry.encodedBodySize || 0,
    decoded: entry.decodedBodySize || 0,
    duration: Math.round(entry.duration * 10) / 10,
  }));
  const paint = performance.getEntriesByType("paint").map((entry) => ({
    name: entry.name,
    t: Math.round(entry.startTime * 10) / 10,
  }));
  const log = window.__eval;
  const clsTotal = log.cls.reduce((sum, item) => sum + item.value, 0);
  const longTasks = log.longTasks || [];
  return {
    url: location.href,
    paint,
    nav: navigation
      ? {
          ttfb: Math.round(navigation.responseStart * 10) / 10,
          domContentLoaded: Math.round(navigation.domContentLoadedEventEnd * 10) / 10,
          load: Math.round(navigation.loadEventEnd * 10) / 10,
          transfer: navigation.transferSize,
          decoded: navigation.decodedBodySize,
        }
      : null,
    fcp: paint.find((entry) => entry.name === "first-contentful-paint")?.t ?? null,
    lcp: log.lcp.length ? Math.round(log.lcp.at(-1).t * 10) / 10 : null,
    lcpElement: log.lcp.at(-1)?.element ?? null,
    cls: Math.round(clsTotal * 1000) / 1000,
    clsShifts: log.cls.filter((item) => item.value > 0.001).map((item) => ({ t: Math.round(item.t), value: Math.round(item.value * 1000) / 1000 })),
    tbt: Math.round(longTasks.reduce((sum, item) => sum + Math.max(0, item.duration - 50), 0)),
    longTasks: longTasks.map((item) => ({ t: Math.round(item.t), duration: Math.round(item.duration) })),
    domNodes: document.getElementsByTagName("*").length,
    heapMB: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : null,
    resources,
    transferTotal: resources.reduce((sum, item) => sum + item.transfer, 0),
    resourceCount: resources.length,
    errors: log.errors,
  };
}

/* ── fixture scenarios ─────────────────────────────────────────────────── */

async function runFixtureScenario(browser, viewport, scheme, scenario, storageState) {
  const harPath =
    scenario === "empty" ? path.join(OUT, "har", `${viewport.name}-${scheme}.har`) : null;
  const context = await browser.newContext(
    contextOptions(viewport, scheme, scenario === "login" ? undefined : storageState, harPath),
  );
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(String(error.message)));
  const { history, draft } = fixtureSession();
  const config = { session: [] };
  if (scenario === "draft") config.session = history.concat(draft);
  if (scenario === "history") config.session = history.concat(
    history.map((item, index) => ({ ...item, id: `fixture-older-${index}`, sequence: index + 7 })),
  );
  if (scenario === "not-ready") config.session = history;
  await context.addInitScript(perfScript);
  if (scenario === "mic-denied")
    await context.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = async () => {
        throw new DOMException("Permission denied", "NotAllowedError");
      };
    });
  await context.addInitScript(fixtureScript, config);

  const shots = [];
  const capture = async (label, options = {}) => {
    const dir = path.join(OUT, "screenshots", viewport.name);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${label}-${scheme}.png`);
    await page.screenshot({ path: file, animations: "disabled", ...options });
    shots.push(file);
  };

  if (scenario === "login") {
    await page.goto(`${BASE}/login`);
    await settle(page);
    await capture("sign-in");
    await page.fill("#access-code", "00000000");
    await page.click("button[type=submit]");
    await page.waitForURL(/error=incorrect/).catch(() => {});
    await settle(page, 400);
    await capture("sign-in-error");
    await page.goto(`${BASE}/login`);
    await settle(page, 300);
    const audit = await page.evaluate(auditPage);
    const metrics = await page.evaluate(metricsInPage);
    await context.close();
    return { scenario, shots, screenshots: shots, audit, metrics, consoleErrors, warnings: [] };
  }

  if (scenario === "not-ready") {
    await context.route("**/api/status", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ready: false,
          asr: { ready: false, detail: "English recognition is unavailable" },
          translation: { ready: true, detail: "ready" },
        }),
      }),
    );
  }

  await page.goto(`${BASE}/`);
  await settle(page, scenario === "offline" ? 400 : 800);

  let extra = "";
  if (scenario === "listening") {
    await page.click("#capture");
    await page.waitForFunction(() => document.body.dataset.state === "listening", null, { timeout: 15000 });
    await page.waitForTimeout(1200);
    await capture("listening");
  } else if (scenario === "draft") {
    await page.click("#capture").catch(() => {});
    await page.waitForTimeout(400);
    await page.evaluate(() => window.__eval.push({ type: "status", state: "listening" }));
    await page.waitForTimeout(500);
    await capture("draft");
    extra = "draft";
  } else if (scenario === "history") {
    await page.click("#show-original");
    // Default size is index 1 ("大"); two steps reach the largest setting.
    for (let i = 0; i < 2; i++) await page.click("#larger");
    await page.waitForTimeout(500);
    await capture("history");
    await capture("history-full", { fullPage: true });
  } else if (scenario === "error") {
    await page.evaluate(() =>
      window.__eval.push({ type: "error", code: "overloaded", message: "处理跟不上说话速度，已跳过一段语音。请稍停片刻。" }),
    );
    await page.evaluate(() =>
      window.__eval.push({
        type: "utterance",
        id: "fixture-error",
        sequence: 99,
        revision: 1,
        state: "error",
        original: "We need to take the second exit at the roundabout.",
        translation: "",
        detail: "这段语音暂时无法翻译，请重试。",
      }),
    );
    await page.waitForTimeout(400);
    await capture("error");
  } else if (scenario === "offline") {
    await page.evaluate(() => window.__eval.drop());
    await page.waitForTimeout(350);
    await capture("offline");
  } else if (scenario === "help") {
    await page.click(".help summary");
    await page.waitForTimeout(400);
    await capture("help");
    await capture("help-full", { fullPage: true });
  } else if (scenario === "focus") {
    const found = await focusRing(page);
    await capture("focus-capture");
    if (!found) consoleErrors.push("focus: capture button never received keyboard focus");
  } else if (scenario === "not-ready") {
    await page.waitForTimeout(600);
    await capture("not-ready");
  } else if (scenario === "mic-denied") {
    await page.click("#capture");
    await page.waitForTimeout(500);
    await capture("mic-denied");
  } else {
    await capture("empty");
    if (viewport.mobile) await capture("empty-full", { fullPage: true });
  }

  const audit = await page.evaluate(auditPage);
  const metrics = await page.evaluate(metricsInPage);

  const warnings = [];
  if (consoleErrors.length) warnings.push(...consoleErrors);
  if (audit.contrast.some((item) => !item.passes))
    warnings.push(`contrast: ${audit.contrast.filter((item) => !item.passes).map((item) => item.label).join(", ")}`);
  if (audit.layout.capture && !audit.layout.capture.inViewport)
    warnings.push(`capture button starts below the fold (top ${audit.layout.capture.top} of ${audit.viewport.height})`);
  if (audit.document.horizontalOverflow)
    warnings.push(`horizontal overflow: ${audit.document.scrollWidth} > ${audit.viewport.width}`);

  await context.close();
  return {
    scenario,
    shots,
    screenshots: shots,
    audit,
    metrics,
    consoleErrors,
    warnings,
    extra,
  };
}

/* ── WebKit (Safari engine) layout pass ────────────────────────────────── */

async function runWebkitPass(storageState) {
  const browser = await webkit.launch();
  const results = [];
  const scenarios = [
    ["light", ["login", "empty", "listening", "draft", "history"]],
    ["dark", ["empty", "history"]],
  ];
  const lines = LINES.slice(0, 6).map(([original, translation], index) => ({
    type: "utterance",
    id: `wk-${index}`,
    sequence: index + 1,
    revision: 2,
    state: "final",
    original,
    translation,
  }));
  const draft = {
    type: "utterance",
    id: "wk-draft",
    sequence: lines.length + 1,
    revision: 1,
    state: "draft",
    original: "We are walking past the school and then turning left toward the library because",
    translation: "我们正走过学校，然后向左转去图书馆，因为……",
  };

  for (const [scheme, names] of scenarios) {
    for (const scenario of names) {
      const context = await browser.newContext({
        viewport: { width: 393, height: 852 },
        deviceScaleFactor: 3,
        isMobile: true,
        hasTouch: true,
        colorScheme: scheme,
        permissions: ["microphone"],
        storageState: scenario === "login" ? undefined : storageState,
      });
      const page = await context.newPage();
      const errors = [];
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      page.on("pageerror", (error) => errors.push(error.message));
      const config = { session: [] };
      if (scenario === "draft") config.session = lines.concat(draft);
      if (scenario === "history") config.session = lines.concat(lines.map((item, index) => ({ ...item, id: `wk-older-${index}`, sequence: index + 100 })));
      await context.addInitScript(perfScript);
      await context.addInitScript(fixtureScript, config);

      if (scenario === "login") {
        await page.goto(`${BASE}/login`);
        await settle(page);
      } else {
        await page.goto(`${BASE}/`);
        await settle(page, 900);
        if (scenario === "listening") {
          // WebKit supplies a mock microphone that emits silence, so this
          // captures the listening layout, not a moving level meter.
          await page.click("#capture");
          await page.waitForFunction(() => document.body.dataset.state === "listening", null, { timeout: 8000 }).catch(() => {});
          await page.waitForTimeout(800);
        } else if (scenario === "draft") {
          await page.evaluate(() => window.__eval.push({ type: "status", state: "listening" }));
          await page.waitForTimeout(400);
        } else if (scenario === "history") {
          await page.click("#show-original");
          for (let i = 0; i < 2; i++) await page.click("#larger");
          await page.waitForTimeout(400);
        }
      }
      const dir = path.join(OUT, "screenshots", "webkit");
      await fs.mkdir(dir, { recursive: true });
      const file = path.join(dir, `${scenario}-${scheme}.png`);
      await page.screenshot({ path: file, animations: "disabled" });
      if (scenario === "history") await page.screenshot({ path: path.join(dir, `history-full-${scheme}.png`), animations: "disabled", fullPage: true });
      const audit = await page.evaluate(auditPage);
      await context.close();
      results.push({ scenario, scheme, screenshot: file, audit, errors });
      process.stdout.write(`[webkit] ${scheme} ${scenario}\n`);
    }
  }
  await browser.close();
  return results;
}

/* ── render stress: full transcript, max text, scrolling and revisions ──── */

function frameStats(times) {
  const gaps = [];
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    if (gap > 0 && gap < 1000) gaps.push(gap);
  }
  gaps.sort((a, b) => a - b);
  if (!gaps.length) return { frames: 0 };
  return {
    frames: gaps.length,
    median: Math.round(gaps[Math.floor(gaps.length / 2)] * 10) / 10,
    p95: Math.round(gaps[Math.floor(gaps.length * 0.95)] * 10) / 10,
    worst: Math.round(gaps.at(-1) * 10) / 10,
  };
}

async function runRenderStress(browser, storageState) {
  const viewport = VIEWPORTS.find((item) => item.name === "iphone-15");
  const context = await browser.newContext(contextOptions(viewport, "light", storageState));
  const page = await context.newPage();
  await context.addInitScript(perfScript);
  const lines = Array.from({ length: 20 }, (_, index) => ({
    type: "utterance",
    id: `stress-${index}`,
    sequence: index + 1,
    revision: 2,
    state: "final",
    original: LINES[index % LINES.length][0],
    translation: LINES[index % LINES.length][1],
  }));
  await context.addInitScript(fixtureScript, { session: lines });
  await page.goto(`${BASE}/`);
  await settle(page, 900);
  await page.click("#show-original");
  for (let i = 0; i < 2; i++) await page.click("#larger");
  await page.waitForTimeout(400);
  const beforeAudit = await page.evaluate(auditPage);
  const before = await page.evaluate(metricsInPage);

  const scroll = await page.evaluate(async () => {
    const log = window.__eval;
    const startIndex = log.frames.length;
    log.cls.length = 0;
    log.longTasks.length = 0;
    const element = document.querySelector("#stage-scroll");
    const start = performance.now();
    await new Promise((resolve) => {
      const step = () => {
        const progress = (performance.now() - start) / 1600;
        element.scrollTop = (Math.sin(progress * Math.PI * 2) * 0.5 + 0.5) * (element.scrollHeight - element.clientHeight);
        if (progress < 1) requestAnimationFrame(step);
        else resolve();
      };
      step();
    });
    return {
      frames: log.frames.slice(startIndex),
      cls: log.cls.reduce((sum, item) => sum + item.value, 0),
      longTasks: log.longTasks.map((item) => Math.round(item.duration)),
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    };
  });

  const updates = await page.evaluate(async () => {
    const log = window.__eval;
    const startIndex = log.frames.length;
    log.cls.length = 0;
    log.longTasks.length = 0;
    const line =
      "我们正走过学校，然后向左转去图书馆，因为前面的路封了。";
    for (let revision = 1; revision <= 24; revision++) {
      log.push({
        type: "utterance",
        id: "stress-draft",
        sequence: 21,
        revision,
        state: "draft",
        original:
          "We are walking past the school and then turning left toward the library because the road before it is closed",
        translation: line.repeat(1 + (revision % 3)),
      });
      await new Promise((resolve) => setTimeout(resolve, 80));
    }
    log.push({
      type: "utterance",
      id: "stress-draft",
      sequence: 21,
      revision: 99,
      state: "final",
      original:
        "We are walking past the school and then turning left toward the library because the road before it is closed",
      translation: line,
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    return {
      frames: log.frames.slice(startIndex),
      cls: log.cls.reduce((sum, item) => sum + item.value, 0),
      longTasks: log.longTasks.map((item) => Math.round(item.duration)),
    };
  });

  await page.screenshot({ path: path.join(OUT, "screenshots", viewport.name, "stress-20-lines.png"), animations: "disabled" });
  await page.screenshot({ path: path.join(OUT, "screenshots", viewport.name, "stress-20-lines-full.png"), animations: "disabled", fullPage: true });
  const after = await page.evaluate(metricsInPage);
  await context.close();

  return {
    lines: 20,
    textSizePx: beforeAudit.typography.subtitlePx,
    pageHeight: beforeAudit.document.pageHeight,
    stageScroll: { height: scroll.scrollHeight, client: scroll.clientHeight },
    scroll: {
      ...frameStats(scroll.frames),
      cls: Math.round(scroll.cls * 1000) / 1000,
      longTasks: scroll.longTasks,
    },
    rapidRevisions: {
      revisions: 24,
      ...frameStats(updates.frames),
      cls: Math.round(updates.cls * 1000) / 1000,
      longTasks: updates.longTasks,
    },
    heapMB: { before: before.heapMB, after: after.heapMB },
    domNodes: after.domNodes,
    screenshots: [
      path.join(OUT, "screenshots", viewport.name, "stress-20-lines.png"),
      path.join(OUT, "screenshots", viewport.name, "stress-20-lines-full.png"),
    ],
  };
}

/* ── load performance ──────────────────────────────────────────────────── */

async function runLoadPass(browser, viewport, storageState, throttled) {
  const harPath = path.join(OUT, "har", `load-${viewport.name}-${throttled ? "throttled" : "plain"}.har`);
  const context = await browser.newContext(contextOptions(viewport, "light", storageState, harPath));
  const page = await context.newPage();
  await context.addInitScript(perfScript);
  if (throttled) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 150,
      downloadThroughput: (1.6 * 1024 * 1024) / 8,
      uploadThroughput: (750 * 1024) / 8,
    });
  }
  const started = Date.now();
  await page.goto(`${BASE}/`, { waitUntil: "load" });
  await page.waitForFunction(() => window.__eval?.lcp?.length > 0 || performance.getEntriesByType("paint").length > 0, null, { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const metrics = await page.evaluate(metricsInPage);
  metrics.wallClockLoadMs = Date.now() - started;
  metrics.viewport = { name: viewport.name, width: viewport.width, height: viewport.height, dpr: viewport.dpr };
  metrics.throttled = throttled;
  if (!throttled) {
    const dir = path.join(OUT, "screenshots", viewport.name);
    await fs.mkdir(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `load-${viewport.name}.png`), animations: "disabled" });
  }
  await context.close();
  return metrics;
}

/* ── live end-to-end run with the real models ──────────────────────────── */

async function runLive(browser, storageState, { name, throttled = false } = {}) {
  const viewport = VIEWPORTS.find((item) => item.name === "iphone-15");
  const harPath = path.join(OUT, "har", `live-${name}.har`);
  const context = await browser.newContext(contextOptions(viewport, "light", storageState, harPath));
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(error.message));
  await context.addInitScript(perfScript);
  await context.addInitScript(liveScript);
  if (throttled) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 150,
      downloadThroughput: (1.6 * 1024 * 1024) / 8,
      uploadThroughput: (750 * 1024) / 8,
    });
  }
  await page.goto(`${BASE}/`);
  await settle(page, 1200);
  await page.waitForFunction(() => document.querySelector("#connection-text")?.textContent?.includes("已连接"), null, { timeout: 15000 }).catch(() => {});
  const status = await page.evaluate(async () => {
    const response = await fetch("/api/status");
    return response.json();
  }).catch(() => null);

  const frameDir = path.join(OUT, "frames", name);
  await fs.mkdir(frameDir, { recursive: true });
  const captureStart = await page.evaluate(() => {
    window.__eval.captureStart = performance.now();
    return window.__eval.captureStart;
  });
  await page.click("#capture");
  let frame = 0;
  const started = Date.now();
  while (Date.now() - started < 32000) {
    await page.screenshot({ path: path.join(frameDir, `frame-${String(frame).padStart(3, "0")}.png`), animations: "allow" });
    frame += 1;
    const finals = await page.evaluate(() =>
      window.__eval.events.filter((event) => event.direction === "in" && event.body?.state === "final").length,
    );
    if (finals >= 2) break;
    await page.waitForTimeout(600);
  }
  await page.click("#capture").catch(() => {});
  await page.waitForTimeout(3500);
  await page.screenshot({ path: path.join(OUT, "screenshots", "live", `${name}-final.png`), animations: "disabled" });

  const data = await page.evaluate(() => {
    const log = window.__eval;
    const events = log.events.filter((event) => event.direction === "in" && event.body);
    return {
      captureStart: log.captureStart - log.t0,
      events,
      sent: log.events.filter((item) => item.direction === "out" && item.kind === "text"),
      audioFrames: log.events.filter((item) => item.direction === "out" && item.kind === "audio").length,
      cls: log.cls,
      longTasks: log.longTasks,
      rects: log.rects,
      frames: log.frames.map((time, index, list) => (index ? Math.round(time - list[index - 1]) : 0)).filter((ms) => ms > 0),
      errors: log.errors,
      metrics: null,
    };
  });
  data.metrics = await page.evaluate(metricsInPage);
  data.status = status;
  data.consoleErrors = consoleErrors;

  const messages = data.events
    .filter((event) => event.body.type === "utterance")
    .map((event) => ({
      at: event.t,
      state: event.body.state,
      sequence: event.body.sequence,
      revision: event.body.revision,
      translation: event.body.translation,
      original: event.body.original,
      id: event.body.id,
    }));
  const firstDraft = messages.find((item) => item.state === "draft");
  const firstFinal = messages.find((item) => item.state === "final");
  data.timeline = {
    captureStart: Math.round(data.captureStart),
    firstDraftMs: firstDraft ? firstDraft.at - Math.round(data.captureStart) : null,
    firstFinalMs: firstFinal ? firstFinal.at - Math.round(data.captureStart) : null,
    draftCount: messages.filter((item) => item.state === "draft").length,
    finalCount: messages.filter((item) => item.state === "final").length,
    messages,
  };
  const deltas = [];
  for (let i = 1; i < data.rects.length; i++) {
    const previous = data.rects[i - 1];
    const current = data.rects[i];
    if (previous.top == null || current.top == null) continue;
    if (previous.text !== current.text) {
      deltas.push({
        from: previous.text,
        to: current.text,
        shiftPx: current.top - previous.top,
        heightBefore: previous.height,
        heightAfter: current.height,
        label: current.label,
      });
    }
  }
  data.layoutJumps = deltas;
  const gaps = data.frames.slice(1);
  gaps.sort((a, b) => a - b);
  data.render = {
    sampledFrames: gaps.length,
    medianFrameMs: gaps.length ? gaps[Math.floor(gaps.length / 2)] : null,
    p95FrameMs: gaps.length ? gaps[Math.floor(gaps.length * 0.95)] : null,
    worstFrameMs: gaps.length ? gaps.at(-1) : null,
    longTasks: data.longTasks.map((item) => ({ t: Math.round(item.t), duration: Math.round(item.duration) })),
    clsTotal: Math.round(data.cls.reduce((sum, item) => sum + item.value, 0) * 1000) / 1000,
  };
  delete data.frames;
  await context.close();
  return data;
}

/* ── server lifecycle ──────────────────────────────────────────────────── */

async function waitForServer(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/login`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`App did not become ready at ${url}`);
}

function startServer() {
  const logPath = path.join(OUT, "server.log");
  const child = spawn(
    path.join(ROOT, ".venv/bin/python"),
    ["-m", "uvicorn", "server.app:app", "--host", "127.0.0.1", "--port", String(PORT), "--ws-max-size", "65536"],
    {
      cwd: ROOT,
      env: { ...process.env, ACCESS_CODE, SESSION_SECRET },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  const collect = (chunk) => {
    output += chunk.toString();
    if (output.length > 400000) output = output.slice(-200000);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return {
    child,
    async stop() {
      await fs.writeFile(logPath, output).catch(() => {});
      if (child.exitCode === null) child.kill("SIGTERM");
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("exit", resolve);
        setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 4000);
      });
      return output;
    },
  };
}

function parseServerLog(output) {
  return output
    .split("\n")
    .filter((line) => line.includes("Subtitle "))
    .map((line) => {
      const match = line.match(/Subtitle kind=(\w+) audio_s=([\d.]+) queue_s=([\d.]+) asr_s=([\d.]+) mt_s=([\d.]+)/);
      return match
        ? { kind: match[1], audioSeconds: Number(match[2]), queueSeconds: Number(match[3]), asrSeconds: Number(match[4]), mtSeconds: Number(match[5]) }
        : { raw: line };
    });
}

/* ── report ────────────────────────────────────────────────────────────── */

function round(value, places = 1) {
  return typeof value === "number" ? Math.round(value * 10 ** places) / 10 ** places : value;
}

function markdown(report) {
  const lines = [];
  lines.push(`# UI/UX & performance evaluation`, "");
  lines.push(`- Date: ${report.meta.startedAt}`);
  lines.push(`- App: ${report.meta.baseUrl} (commit ${report.meta.gitHead})`);
  lines.push(`- Browser: ${report.meta.browser}`);
  lines.push(`- Fake microphone input: ${report.meta.audio} (synthetic macOS speech, not household audio)`);
  lines.push(`- Artifacts: screenshots/, har/, frames/, server.log, report.json`, "");

  lines.push(`## Load performance`, "");
  lines.push(`| Viewport | Condition | FCP | LCP | CLS | TBT | DOM nodes | Transfer | Requests |`);
  lines.push(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
  for (const pass of report.load) {
    lines.push(
      `| ${pass.viewport.name} ${pass.viewport.width}×${pass.viewport.height} | ${pass.throttled ? "4× CPU, 1.6 Mbps/150 ms" : "unthrottled"} | ${pass.fcp ?? "—"} ms | ${pass.lcp ?? "—"} ms | ${pass.cls} | ${pass.tbt} ms | ${pass.domNodes} | ${Math.round(pass.transferTotal / 1024)} KB | ${pass.resourceCount} |`,
    );
  }
  lines.push("");

  if (report.stress && !report.stress.error) {
    lines.push(`## Render stress`, "");
    lines.push(`20 subtitle lines at ${report.stress.textSizePx}px with English originals (page ${report.stress.pageHeight}px tall).`);
    lines.push(`- Scroll through the whole transcript: median frame ${report.stress.scroll.median} ms, p95 ${report.stress.scroll.p95} ms, worst ${report.stress.scroll.worst} ms, long tasks ${report.stress.scroll.longTasks.length ? report.stress.scroll.longTasks.join(", ") : "none"}, CLS ${report.stress.scroll.cls}`);
    lines.push(`- 24 rapid draft revisions: median frame ${report.stress.rapidRevisions.median} ms, p95 ${report.stress.rapidRevisions.p95} ms, worst ${report.stress.rapidRevisions.worst} ms, long tasks ${report.stress.rapidRevisions.longTasks.length ? report.stress.rapidRevisions.longTasks.join(", ") : "none"}, CLS ${report.stress.rapidRevisions.cls}`);
    lines.push(`- DOM nodes ${report.stress.domNodes}; JS heap ${report.stress.heapMB.before} MB → ${report.stress.heapMB.after} MB`);
    lines.push("");
  }

  if (Array.isArray(report.webkit) && report.webkit.length) {
    lines.push(`## WebKit / Safari engine pass`, "");
    lines.push(`iPhone-sized viewport (393×852), real page and CSS in WebKit. WebKit's mock microphone emits silence, so the listening state shows layout only.`, "");
    lines.push(`| State | Scheme | Page height | Capture in first screen | Subtitle | Contrast failures | Page errors |`);
    lines.push(`| --- | --- | --- | --- | --- | --- | --- |`);
    for (const item of report.webkit) {
      const failures = item.audit.contrast.filter((check) => !check.passes).map((check) => `${check.label} ${check.ratio}:1`);
      lines.push(
        `| ${item.scenario} | ${item.scheme} | ${item.audit.document.pageHeight}px | ${item.audit.layout.capture?.inViewport ?? "—"} | ${item.audit.typography.subtitlePx ?? "—"}px | ${failures.length ? failures.join(", ") : "none"} | ${item.errors.length ? item.errors.join("; ") : "none"} |`,
      );
    }
    lines.push("");
  } else if (report.webkit && report.webkit.error) {
    lines.push(`## WebKit / Safari engine pass`, "", `Failed: ${report.webkit.error}`, "");
  }

  lines.push(`## Live model run`, "");
  for (const run of report.live) {
    lines.push(`### ${run.name}${run.metrics?.throttled ? " (4× CPU, 1.6 Mbps)" : ""}`);
    if (run.error) {
      lines.push(`Failed: ${run.error}`, "");
      continue;
    }
    lines.push(`- First Chinese draft: ${run.timeline.firstDraftMs} ms after pressing start`);
    lines.push(`- First settled final: ${run.timeline.firstFinalMs} ms after pressing start`);
    lines.push(`- Draft updates: ${run.timeline.draftCount}, finals: ${run.timeline.finalCount}`);
    lines.push(`- Frame pacing: median ${run.render.medianFrameMs} ms, p95 ${run.render.p95FrameMs} ms, worst ${run.render.worstFrameMs} ms (${run.render.sampledFrames} frames)`);
    lines.push(`- Long tasks: ${run.render.longTasks.length ? run.render.longTasks.map((item) => `${item.duration}ms@${item.t}ms`).join(", ") : "none"}`);
    lines.push(`- CLS during listening: ${run.render.clsTotal}`);
    lines.push("");
    if (run.timeline.messages.length) {
      lines.push(`| Received | State | Seq | Rev | Translation |`);
      lines.push(`| --- | --- | --- | --- | --- |`);
      for (const message of run.timeline.messages.slice(0, 14)) {
        lines.push(`| ${message.at} ms | ${message.state} | ${message.sequence} | ${message.revision} | ${String(message.translation || "").replace(/\|/g, "\\|")} |`);
      }
      lines.push("");
    }
    if (run.layoutJumps.length) {
      lines.push(`Layout jumps when the newest line changes: ${run.layoutJumps.length}`);
      for (const jump of run.layoutJumps.slice(0, 6)) {
        lines.push(`- ${jump.heightBefore}px → ${jump.heightAfter}px, top moved ${jump.shiftPx}px (${jump.label})`);
      }
      lines.push("");
    }
  }

  const audits = report.audits.filter((item) => item.audit);
  lines.push(`## Accessibility audit`, "");
  const contrastProblems = [];
  for (const item of audits) {
    for (const check of item.audit.contrast) {
      if (!check.passes)
        contrastProblems.push({ where: `${item.viewport}/${item.scenario}/${item.scheme}`, ...check });
    }
  }
  const seen = new Set();
  const uniqueContrast = contrastProblems.filter((item) => {
    const key = `${item.label}|${item.fontPx}|${item.ratio}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (uniqueContrast.length) {
    lines.push(`| Element | Font | Ratio | Needs | Color on background | Example state |`);
    lines.push(`| --- | --- | --- | --- | --- | --- |`);
    for (const item of uniqueContrast) {
      lines.push(`| ${item.label} | ${item.fontPx}px | ${item.ratio}:1 | ${item.required}:1 | ${item.color} on ${item.background} | ${item.where} |`);
    }
  } else {
    lines.push(`All sampled text met its WCAG contrast threshold.`);
  }
  lines.push("");

  const targetProblems = [];
  for (const item of audits) {
    for (const target of item.audit.targets) {
      if (!target.meets44 && !target.disabled && target.height > 0)
        targetProblems.push({ where: `${item.viewport}/${item.scenario}/${item.scheme}`, ...target });
    }
  }
  const targetSeen = new Set();
  const uniqueTargets = targetProblems.filter((item) => {
    const key = `${item.name}|${item.width}|${item.height}`;
    if (targetSeen.has(key)) return false;
    targetSeen.add(key);
    return true;
  });
  lines.push(`### Touch targets below 44×44 px`, "");
  if (uniqueTargets.length) {
    lines.push(`| Control | Size | Example state |`);
    lines.push(`| --- | --- | --- |`);
    for (const item of uniqueTargets) lines.push(`| ${item.name} | ${item.width}×${item.height} | ${item.where} |`);
  } else {
    lines.push(`All enabled controls met 44×44 px.`);
  }
  lines.push("");

  lines.push(`### Layout / typography`, "");
  lines.push(`| Viewport | State | Page height | Capture in first screen | Stage ratio | Subtitle | History newest | <12px text | Horizontal overflow |`);
  lines.push(`| --- | --- | --- | --- | --- | --- | --- | --- | --- |`);
  for (const item of audits) {
    const a = item.audit;
    lines.push(
      `| ${item.viewport} | ${item.scenario} | ${a.document.pageHeight}px | ${a.layout.capture?.inViewport ?? "—"} | ${a.layout.stageHeightRatio ?? "—"} | ${a.typography.subtitlePx ?? "—"}px | ${a.typography.historyNewestPx ?? "—"}px | ${a.typography.below12.length} | ${a.document.horizontalOverflow} |`,
    );
  }
  lines.push("");

  lines.push(`## Warnings`, "");
  const warnings = report.audits.flatMap((item) => item.warnings.map((warning) => `${item.viewport}/${item.scenario}/${item.scheme}: ${warning}`));
  const uniqueWarnings = [...new Set(warnings)];
  lines.push(uniqueWarnings.length ? uniqueWarnings.map((warning) => `- ${warning}`).join("\n") : `None.`);
  lines.push("");
  lines.push(`## Screenshots`, "");
  const grouped = {};
  for (const item of report.audits) (grouped[item.viewport] ||= []).push(...(item.shots || []));
  for (const [viewport, paths] of Object.entries(grouped)) {
    lines.push(`### ${viewport}`);
    for (const item of paths) lines.push(`- ${path.relative(OUT, item)}`);
    lines.push("");
  }
  return lines.join("\n");
}

/* ── main ──────────────────────────────────────────────────────────────── */

async function main() {
  await fs.mkdir(path.join(OUT, "screenshots", "live"), { recursive: true });
  await fs.mkdir(path.join(OUT, "har"), { recursive: true });

  let server = null;
  if (!option("base-url", null)) {
    server = startServer();
  }
  await waitForServer(BASE);

  const browser = await chromium.launch({
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${AUDIO}`,
      "--autoplay-policy=no-user-gesture-required",
    ],
  });
  const browserVersion = browser.version();
  let gitHead = "unknown";
  try {
    gitHead = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT }).toString().trim();
  } catch {}

  // One real sign-in; reuse the signed session for every state capture.
  const setup = await browser.newContext({ ...contextOptions(VIEWPORTS[1], "light") });
  const setupPage = await setup.newPage();
  await setupPage.goto(`${BASE}/login`);
  await setupPage.fill("#access-code", ACCESS_CODE);
  await Promise.all([setupPage.waitForURL(`${BASE}/`), setupPage.click("button[type=submit]")]);
  await setupPage.waitForTimeout(600);
  const storageState = await setup.storageState();
  await setup.close();

  let existing = null;
  if (MERGE) {
    try {
      existing = JSON.parse(await fs.readFile(path.join(OUT, "report.json"), "utf8"));
    } catch {}
  }

  const meta = {
    startedAt: new Date().toISOString(),
    baseUrl: BASE,
    browser: browserVersion,
    gitHead,
    audio: path.relative(ROOT, AUDIO),
    viewports: VIEWPORTS.map((item) => `${item.name} ${item.width}×${item.height} @${item.dpr}x`),
    note: "Synthetic macOS speech through Chromium's fake microphone; not household acoustics, not a physical iPhone.",
  };
  const report = existing
    ? {
        ...existing,
        meta: {
          ...meta,
          ...existing.meta,
          startedAt: existing.meta?.startedAt || meta.startedAt,
          updatedAt: meta.startedAt,
        },
      }
    : { meta, audits: [], load: [], live: [], screenshots: [] };
  report.audits ||= [];
  report.load ||= [];
  report.live ||= [];
  report.screenshots ||= [];
  report.webkit = report.webkit || [];

  if (!LIVE_ONLY && !STRESS_ONLY && !WEBKIT_ONLY) {
    const combos = [];
    for (const viewport of VIEWPORTS) {
      const schemes = ["light"];
      if (["iphone-15", "android-360", "desktop"].includes(viewport.name)) schemes.push("dark");
      const scenarios = viewport.name === "desktop" ? ["login", "empty", "listening", "history"] : PHONE_SCENARIOS;
      for (const scheme of schemes) for (const scenario of scenarios) combos.push({ viewport, scheme, scenario });
    }
    for (const [index, combo] of combos.entries()) {
      process.stdout.write(`[fixture ${index + 1}/${combos.length}] ${combo.viewport.name} ${combo.scheme} ${combo.scenario}\n`);
      try {
        const result = await runFixtureScenario(browser, combo.viewport, combo.scheme, combo.scenario, storageState);
        report.audits.push({
          viewport: combo.viewport.name,
          scheme: combo.scheme,
          ...result,
          metrics: { ...result.metrics, lcpElement: result.metrics.lcpElement },
        });
        report.screenshots.push(...(result.screenshots || [result.screenshot]));
      } catch (error) {
        process.stdout.write(`  ! failed: ${error.message}\n`);
        report.audits.push({ viewport: combo.viewport.name, scheme: combo.scheme, scenario: combo.scenario, error: error.message, warnings: [] });
      }
    }

    for (const viewport of VIEWPORTS) {
      for (const throttled of [false, true]) {
        process.stdout.write(`[load ${viewport.name} ${throttled ? "throttled" : "plain"}]\n`);
        try {
          report.load.push(await runLoadPass(browser, viewport, storageState, throttled));
        } catch (error) {
          process.stdout.write(`  ! failed: ${error.message}\n`);
        }
      }
    }

  }

  if (!LIVE_ONLY && !WEBKIT_ONLY) {
    process.stdout.write(`[stress] 20-line transcript, max text, scroll + rapid revisions\n`);
    try {
      report.stress = await runRenderStress(browser, storageState);
      report.screenshots.push(...report.stress.screenshots);
    } catch (error) {
      process.stdout.write(`  ! stress failed: ${error.message}\n`);
      report.stress = { error: error.message };
    }
  }

  if (!LIVE_ONLY && !STRESS_ONLY) {
    process.stdout.write(`[webkit] Safari-engine layout pass\n`);
    try {
      report.webkit = await runWebkitPass(storageState);
      report.screenshots.push(...report.webkit.map((item) => item.screenshot));
    } catch (error) {
      process.stdout.write(`  ! webkit failed: ${error.message}\n`);
      report.webkit = { error: error.message };
    }
  }

  if (!FIXTURE_ONLY && !WEBKIT_ONLY) {
    process.stdout.write(`[live] warm real-model run\n`);
    try {
      const live = await runLive(browser, storageState, { name: "warm" });
      report.live.push({ name: "warm", ...live });
    } catch (error) {
      process.stdout.write(`  ! live failed: ${error.message}\n`);
      report.live.push({ name: "warm", error: error.message });
    }
    process.stdout.write(`[live] throttled real-model run\n`);
    try {
      const live = await runLive(browser, storageState, { name: "throttled", throttled: true });
      report.live.push({ name: "throttled", ...live });
    } catch (error) {
      process.stdout.write(`  ! live throttled failed: ${error.message}\n`);
      report.live.push({ name: "throttled", error: error.message });
    }
  }

  await browser.close();
  if (server) {
    const log = await server.stop();
    report.server = parseServerLog(log);
  }

  await fs.writeFile(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
  await fs.writeFile(path.join(OUT, "report.md"), markdown(report));
  await writeGallery(OUT, report);
  process.stdout.write(`\nReport: ${path.join(OUT, "report.md")}\n`);
  process.stdout.write(`Gallery: ${path.join(OUT, "index.html")}\n`);
  process.stdout.write(`JSON:   ${path.join(OUT, "report.json")}\n`);
}

await main();
