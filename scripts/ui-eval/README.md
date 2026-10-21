# UI/UX & performance evaluation harness

Headless Chrome and WebKit run against the real app: real sign-in, real assets,
real WebSocket, real VAD and real local models. It produces screenshots, HAR
archives, accessibility/geometry audits and timing data for a full UI review.

## Setup

```sh
cd scripts/ui-eval
npm install
npx playwright install chromium webkit
```

The harness expects `.venv` at the repository root and starts its own app
instance on `127.0.0.1:8099` with an evaluation-only access code. It stops the
instance when it finishes.

## Run

```sh
node evaluate.mjs                 # everything, ~8 minutes
node evaluate.mjs --fixture-only  # screenshots/audits/load/stress only
node evaluate.mjs --live-only     # real-model latency runs only
node evaluate.mjs --stress-only   # 20-line render stress only
node evaluate.mjs --webkit-only --merge --out .amp/out/ui-eval
```

Useful options:

| Option | Meaning |
| --- | --- |
| `--out DIR` | artifact directory (default `.amp/out/ui-eval-<timestamp>`) |
| `--port N` | port for the spawned app (default 8099) |
| `--base-url URL` | reuse an already running instance instead of spawning |
| `--access-code CODE` | access code for the instance (default `24681357`) |
| `--audio FILE` | 16 kHz mono PCM WAV fed to Chrome as a fake microphone |

`--merge` appends a partial run (for example the WebKit pass) to the existing
`report.json` in `--out` instead of replacing it.

## What it measures

- **States**: sign-in, sign-in error, idle, listening, live draft, 12-line
  history with English originals and maximum text, error notice, disconnected,
  server-not-ready, microphone denied, help open, keyboard focus.
- **Viewports**: iPhone SE, iPhone 15, 360 px Android, Pixel 7, iPad, 1280 px
  desktop; light theme everywhere, dark theme on iPhone 15, Android and desktop.
- **Reproducibility**: UI states are driven by a scripted WebSocket injected
  before `app.js`, so drafts, history and failures do not depend on model timing.
  The listening state still uses a real AudioWorklet with a fake microphone.
- **Audits**: WCAG contrast for every text role, 44×44 touch-target check,
  computed font sizes, horizontal overflow, page height and whether the primary
  action is inside the first screen.
- **Load performance**: FCP, LCP, CLS, long-task-blocking time, DOM size,
  transfer size and request count, plain and with 4× CPU + 1.6 Mbps/150 ms.
- **Render stress**: frame pacing and CLS while scrolling a 20-line transcript at
  maximum text size and while 24 draft revisions arrive.
- **Live models**: first draft and settled final latency, draft cadence, frame
  pacing, layout jumps, WS frame timeline and server ASR/MT/queue timings, plain
  and throttled. The WAV loops speech followed by silence so endpointing and
  finalization behave like a spoken turn.
- **WebKit**: the same states in the Safari engine, checking that `dvh`,
  `color-mix`, `:has()` and the app script work there.

## Outputs

```
report.md            summary tables
report.json          every measurement, audit and WS frame
screenshots/         one PNG per viewport × state × theme (WebKit under webkit/)
frames/<run>/        filmstrip of a live run
har/                 one HAR per load; WS frames live in report.json
server.log           app log with per-job ASR/MT/queue timings
```

HAR cannot store WebSocket frames, so the live pass records them separately in
`report.json` (`live[].events`).

## Caveats

Chromium with a fake microphone and synthetic macOS speech is not a physical
iPhone, household noise, or a far-field microphone. WebKit's mock microphone is
silent, so its listening screenshot shows layout only. iOS safe areas, the
on-screen keyboard, real wake-lock behaviour and Safari's permission prompt are
not covered by this harness.
