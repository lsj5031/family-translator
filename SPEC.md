# Family Translator — Build Spec

Real-time English ⇄ Chinese translation for a bilingual household, self-hosted on a
48 GB Apple Silicon MacBook Pro (M5 Pro). Text subtitles only. On/off capture with live,
self-correcting subtitles.

---

## Status

| Decision | State |
|---|---|
| **ASR** = `mlx-audio` server + `Qwen3-ASR-1.7B-8bit` | ✅ **settled, already running** — in daily use as voice input for the kids, so children's English speech is validated in the real environment |
| **MT shape** = two-tier hybrid: `Hy-MT2-1.8B` draft + `Hy-MT2-7B` quality | ✅ **settled** — §4, §5.5; the tier *choices* are measured per §13 |
| **Turn-taking** = on/off switch, continuous capture | ✅ settled — **supersedes push-to-talk** (§1 has what this costs) |
| **Correction policy** = 4 text states, stable-prefix rule | ✅ settled — §5.5 |
| **Microphone arbitration** = one live mic at a time | ✅ settled — §5.3 |
| **Segmentation / endpointing** | ⬜ open — §5.4, §5.7 (the #1 quality lever) |
| Output = text subtitles only | ✅ settled |
| Frontend = browser PWA | ✅ settled |
| The build itself | ⬜ §9 Phase 1 |

**What the first row means for the plan:** the recognizer itself is already retired as a risk.
**What the third row means:** the *pipeline around it* got harder — automatic endpointing and
streaming ASR both come back (§1). The model is proven; the turn-taking is not.
**What the second row means:** the hybrid buys early translated text with a cheap model and keeps
the good model for the text that actually gets read — but it puts three MLX models on one GPU
(§6, §7.7).

---

## 1. Goal

Let kids speaking English and a Chinese-speaking father understand each other in a
normal family conversation, with **everything running on a MacBook in the house** —
no cloud, no API keys, no subscription.

Each person has an **on/off switch**. While it is on, their device streams audio
continuously and translated subtitles appear on every screen as they speak — appending as
they go, and correcting themselves when the recognizer changes its mind.

### Hard constraints (already decided)

| Constraint | Value | Consequence |
|---|---|---|
| Compute | 48 GB MacBook Pro M5 Pro (Apple Silicon) | **MLX is the only sensible runtime. No CUDA.** |
| Output | Text subtitles only | **No TTS, no audio playback, no voice cloning.** Biggest simplification available. |
| Turn-taking | **On/off switch, continuous capture** | **Endpoint detection is back** (VAD), plus streaming ASR and segmentation tuning. See §5. |
| ASR | `mlx-audio` + `Qwen3-ASR-1.7B-8bit`, already deployed | **Do not rebuild it.** Consume it over HTTP/WS (§5). |
| MT | Hy-MT2, in-process via `mlx-lm` | Purpose-trained translation LLM; see §4 and §12. |
| Latency target | text appears within ~1 s of a speaker pausing | Achievable, see §6 |

### Where the difficulty moved

Text-only still removes the biggest cost, and three things are still free:

- **No TTS**, which is normally the slowest, least reliable, and most annoying stage.
- **No language detection**, because each device is tagged with its language. This is now
  *more* valuable than under push-to-talk, since language ID over a continuous stream is
  harder than over a complete utterance.
- **No ASR service to build** — one is already running and in daily use.

But trading the button for a switch gives back two wins that push-to-talk was chosen for:

- **Endpoint detection is no longer free.** The human used to mark the turn boundary by
  releasing a button. Now *software* must decide when an utterance ended, and that decision
  is the single biggest quality lever in the new design (§5.4).
- **ASR is no longer offline-quality by construction.** Streaming ASR is less accurate than
  transcribing a complete utterance, so we now need a way to recover the old quality for the
  text that actually matters (§3's two passes) — and a way to render text that changes after it
  appears (§5.5).

Pipeline: `audio → (endpointing) → ASR → MT → subtitles`, with revision.

---

## 2. Not Realtime-Venus

[Realtime-Venus](https://realtime-venus.github.io/) was the original lead. It is **not
usable here**, for reasons that are independent of quality:

1. **It requires CUDA and at least one NVIDIA A100.** Apple Silicon cannot run it, full stop.
2. It is a full-duplex *conversational assistant* (built on MiniCPM-o 4.5), trained to
   decide when to interject and to delegate background tasks. It is **not a translation
   model** — no translation training objective, no translation benchmark, no language-pair
   coverage.
3. Its headline feature (full-duplex, talk-while-listening) is the *opposite* of what
   translation wants. A translator must wait for a turn boundary; an interjecting
   assistant will start speaking before the sentence is complete.

---

## 3. Architecture

```
  Kids' phone (lang=en)                        Dad's tablet (lang=zh)
  [ ON / OFF ] ── continuous int16 PCM ──►          ▲ appending subtitles
        │                                           │ (tentative → final)
        │ WS, while the switch is ON               │
        ▼                                           │
┌────────────────────────────────────────────────────┴───────────────┐
│  family-translator              FastAPI + uvicorn — ONE process    │
│                                                                    │
│   1. per-device PCM buffer + endpointing (VAD)          §5.4       │
│   2. PASS 1   live partial text      ── WS  ──►  mlx-audio realtime│
│   3. DRAFT    translate the partial with Hy-MT2-1.8B, in-process   │
│   4. PASS 2   re-decode each segment ── POST ─►  mlx-audio batch   │
│   5. QUALITY  translate the settled text with Hy-MT2-7B            │
│   6. broadcast partial/draft/provisional/final to every client     │
└────────────────────────────────────────────────────────────────────┘
                          │                     ▲
                          ▼                     │
                 ┌────────────────────────────────────────┐
                 │  mlx_audio.server        (SEPARATE)    │
                 │  Qwen3-ASR-1.7B-8bit                   │
                 │  ALREADY RUNNING, daily use            │
                 └────────────────────────────────────────┘
```

### Two passes, on purpose

The tricky part of always-on is that **streaming ASR is worse than batch ASR.** Without a
button, we cannot simply wait for a complete utterance — but we also should not let live
streaming quality be the quality dad reads.

So each utterance is transcribed **twice**, and this is the central trick of the design:

| Pass | Mechanism | Output | Quality | Latency |
|---|---|---|---|---|
| **1 — live** | mlx-audio realtime WebSocket (§5.2) | tentative text as it arrives | lower | ~0.2–0.6 s |
| **2 — settle** | mlx-audio batch `POST /v1/audio/transcriptions` on the same segment | the text we actually translate | **offline-quality, same as the old push-to-talk plan** | +0.1–0.3 s |

Pass 1 exists so text appears *while* someone talks. Pass 2 exists so the subtitle that gets
translated and read is as good as if we had waited.

**MT mirrors the same split (§5.5).** Pass-1 text is translated immediately by the cheap
`Hy-MT2-1.8B` draft tier so a *translated* subtitle appears early; the settled pass-2 text is
translated by `Hy-MT2-7B`. The reader therefore sees four states — `partial` → `draft` →
`provisional` → `final` — and only the last block on screen is ever mutable.

**This is what makes the pipeline affordable.** Every *stable* translation is a quality-tier run
over a complete sentence, so translation cost scales with **turns**, not with how long someone
talks, and the expensive model never sees a sentence fragment. The cheap model does the fragment
work — the only job it needs to be good at.

**Why the MT models are in-process and ASR is not.** The recognizer is already deployed as an
`mlx-audio` server and in daily use, so we consume it rather than re-host it: no second copy of a
running model, and no reimplementation of a working service. Neither MT tier is deployed, so both
live in this process as a library (`mlx_lm.generate`) — no needless loopback hop, and direct
control of the KV-cache prefix (§6).

The consequence is **two MLX processes on one machine.** Each serializes its own work
(mlx-audio internally; this app via a single queue in §5.3), so neither misbehaves — but they
can contend for Metal, and under always-on capture they contend *continuously* rather than
only on button presses. Watch this (§6, §7.7).

### Device-tagged languages replace language detection

Each client picks a language when it joins (or gets one from a URL param / QR code):
the kids' device is `en`, dad's is `zh`. On release, the client sends its own audio plus
its language. The server translates **from** that language **to** the session's other
language, and broadcasts.

A client renders a message in one of two ways:
- it is the **translation** (source language ≠ my language) → render large, prominently;
- it is the **echo/original** (source language == my language) → render small and dim,
  so the speaker can see that they were understood.

This is the single highest-leverage decision in the design. Explicit language tagging is
far more reliable than auto-detection, especially with children.

---

## 4. Components (exact model choices)

All MLX-runnable and on Hugging Face. **Check each license** — Hy-MT2 ships under
Tencent's own model licence, not Apache-2.0, and Parakeet is CC-BY-4.0. All are fine for
private household use; verify before any redistribution.

**Read this together with §12**, which covers how to actually reach SOTA quality.
Model choice is ~80% of the outcome; §12 is the other 20%.

| Stage | Primary | Notes |
|---|---|---|
| **MT — draft tier (live)** | `tencent/Hy-MT2-1.8B`, 8-bit MLX (~2 GB) | **Settled role since the hybrid decision (§5.5):** translates *pass-1 partial* text so a translation appears while someone is still speaking. **Never shown as final** — it is always superseded by the quality tier when the segment settles. It is small enough that translating every VAD chunk is affordable, and since pass 1 is chunked rather than word-by-word (§5.7), the draft does not churn per word. Still beats Tower-Plus-72B and the Microsoft/Doubao commercial APIs overall. |
| **MT — quality tier (settle)** | 8-bit MLX build of `tencent/Hy-MT2-7B` (~7.5 GB), or `tencent/Hy-MT2-7B-FP8` | **The default and the text that matters.** Tencent Hunyuan MT gen 3 (May 2026), purpose-built translation, 33 languages incl. `zh` / `zh-Hant` / `yue` ⇄ `en`. By its report it **outperforms DeepSeek-V4-Pro and Kimi K2.6** in fast-thinking mode. 8-bit and FP8 are both "within noise" of bf16 at half the memory. |
| **MT — quality tier, ceiling** | `QwQbb/Hy-MT2-30B-A3B-MLX-8bit`, or `tencent/Hy-MT2-30B-A3B-FP8` | MoE — **30B total / 3B active**, so far faster than its size implies. Posts the **best GEMBA score of every system compared on WMT25, above Gemini 3.1 Pro and GPT-5.5.** Costs ~30 GB resident (all experts stay in memory even though 3B activate). Drop it in as the quality tier when you want the ceiling and have the RAM. |
| **ASR (settled)** | `mlx-community/Qwen3-ASR-1.7B-8bit`, via the **existing `mlx-audio` server** | 52 languages incl. `en` and `zh`, and **already validated on children's English speech** — this is in daily use as the kids' voice input. Consume it over HTTP/WS; see §5. |
| **ASR (only if a specific failure appears)** | `mlx-community/parakeet-tdt-0.6b-v3` (en), `mlx-community/whisper-large-v3-turbo`, `nemotron-3.5-asr-streaming`, `voxtral-realtime` | Parakeet is ~10× faster and probably better on English; Whisper is the most robust at mid-sentence code-switching; the last two are the genuine *incremental* streaming models (§5.7). All are **one form field** away in the same server. **Do not switch without a §13 measurement.** |

**The device language tag does three jobs, and none of them is model routing.** §3 tags each
device with a language. That tag is:

1. the **direction** for MT (`en→zh` or `zh→en`) — the one thing that genuinely cannot be
   inferred reliably from a short utterance;
2. the **`language` hint** for ASR (`-F language=English`), which removes the need for
   language identification and its documented failure on short clips;
3. the key for per-viewer rendering (large for your own language, dim for the echo).

An earlier draft proposed using the tag to route between *different ASR models* per language,
on the theory that a multilingual model is worse at each language than a specialist. That is
true in the abstract, but it is now moot: the single model you already run has been validated
on the hardest case in this project — children — so the extra complexity would buy nothing
measurable.

**Do not use NLLB-200.** It is a 2022 model and is now clearly behind instruction-tuned
translation LLMs on EN↔ZH. A 2026 WMT comparison's "open cascade" (Whisper-large-v3 +
NLLB-200-1.3B + MMS TTS) was the weakest of four systems tested.

**Also on the watchlist:** `xiaomi-research/MiLMMT-46-12B-v1.0` (Gemma3-12B based, 46
languages) claims the best *reference-free* XCOMET/COMETKiwi on WMT24++ and FLORES+,
above Google Translate and GPT-5. It is newer with less tooling and no official MLX build
(a 6-bit community MLX conversion of the 4B variant exists). Treat Hy-MT2 as the default
and MiLMMT as a challenger to A/B later (see §13).

**Memory footprint:** the ASR model lives in the `mlx-audio` process; **both MT tiers** live in
this one. With the 1.8B draft + 7B quality, the whole system is roughly **10–13 GB of 48 GB**
(or ~35 GB if you swap in the 30B-A3B as the quality tier). Each is large but loaded once at
startup and kept warm — never lazy-loaded per request, because model load dominates latency.
Two MT models resident is the price of the live draft tier, and it is small.

**Runtime warning:** the Hy-MT2 **GGUF** files depend on a custom *STQ* kernel that is
still an unmerged pull request in `llama.cpp`, and Tencent's own GGUF benchmark runs with
`-ngl 0` (**CPU only**). On Apple Silicon, **prefer the MLX builds.** Do not reach for
GGUF expecting Metal acceleration.

**Decoding parameters** — from the model card, do not invent these:

| Model | `temperature` | `top_p` | `top_k` | `repetition_penalty` | `max_tokens` |
|---|---|---|---|---|---|
| 1.8B / 7B | 0.7 | 0.6 | 20 | 1.05 | 4096 |
| 30B-A3B | 0.7 | 1.0 | -1 | 1.0 | 4096 |

`max_context` is 8192. The models have **no default system prompt** — you must supply the
instruction yourself. Use the official template verbatim:

```
Translate the following text into {target_lang}. Note that you should only output the
translated result without any additional explanation:

{source_text}
```

Use **full language names**, and Chinese names (`中文`, `英语`) when the prompt is Chinese.
Note `zh-Hant` and `yue` (Cantonese) are separately supported — relevant if grandparents
speak Cantonese. The card additionally publishes dedicated **Terminology**, **Style**,
**Personalization**, and **Background-information** prompt forms; §12 leans on the
Terminology and Background forms, which are documented features rather than hacks.

---

## 5. Interfaces

### 5.1 Audio capture (client)

Use an **AudioWorklet** to capture 16 kHz mono and post `Int16Array` frames over the socket
**while the switch is on**. Reasons to prefer this over `MediaRecorder`:

- no server-side `ffmpeg` decode step, because **WAV is read natively** by `mlx-audio` (it
  only needs `ffmpeg` for MP3/FLAC/OGG);
- the PCM needs nothing but a **44-byte WAV header** before it reaches an ASR endpoint — no
  transcoding anywhere in the path;
- raw frames are also what a *streaming* endpoint wants, so one worklet feeds **both passes**;
- bandwidth is small on a home LAN (10 s at 16 kHz Int16 ≈ 320 KB) — but note always-on means
  this is now a **continuous** flow, not one burst per turn.

`MediaRecorder` (webm/opus, ~10× smaller) is the fallback over a poor connection; it costs an
`ffmpeg` decode, since webm is not natively read.

**Retain the raw PCM.** Pass 2 (§3) needs the audio *again* after endpointing, so the server
must keep each segment's samples in memory until its batch re-decode returns. Do not throw
audio away as you stream it.

### 5.2 WebSocket protocol

Client → server: control frames plus a continuous binary stream.

```json
{ "type": "capture", "on": true, "lang": "en", "speaker": "kid1" }
{ "type": "capture", "on": false }
```

followed by **binary frames of int16 PCM @ 16 kHz** while `on` is true.

Server → all clients, while an utterance is in flight:

```json
{ "type": "partial", "id": "u_014", "speaker": "kid1", "text": "Can we have ice" }

{ "type": "draft", "id": "u_014", "speaker": "kid1", "target_lang": "zh",
  "translation": "我们可以吃冰淇淋", "engine": "1.8B" }

{ "type": "provisional", "id": "u_014", "speaker": "kid1",
  "source_lang": "en", "target_lang": "zh",
  "original": "Can we have ice cream",
  "translation": "我们可以吃冰淇淋",
  "engine": "7B", "state": "provisional" }

{ "type": "final", "id": "u_014",
  "original": "Can we have ice cream after dinner?",
  "translation": "晚饭后我们可以吃冰淇淋吗？",
  "state": "final", "asr_ms": 210, "mt_ms": 640 }
```

And a session-control frame, because **only one microphone may be live at a time** (§5.3):

```json
{ "type": "mic", "owner": "kid1" }        // broadcast whenever the live mic changes
{ "type": "mic", "owner": null }          // nobody is capturing
```

`partial` is pass-1 source text and explicitly unstable. `draft` is the **cheap 1.8B
translation of that partial** — it exists so translated text appears early, and it is *always*
superseded by `provisional`. `provisional` is the first quality-tier pass-2 translation.
`final` supersedes both and may differ in wording. Clients **replace by `id`** — never append
blindly. See §5.5.

### 5.3 Serialization and the single-microphone rule

MLX work is GPU-bound and not safe to run concurrently. Put every *segment* through a single
`asyncio.Queue` consumed by one worker, so segments are transcribed, translated, and broadcast
in the order they were spoken.

**Only one microphone is live at a time — this is now decided, not suggested.** Sending
`capture: on` from one device durably turns every other device off and broadcasts a `mic` frame
so all screens show whose mic is live. This replaces the ordering that the held button used to
enforce for free (§7.7). It also means the queue sees one stream in practice, rather than
interleaving two.

Two consequences worth internalizing:

- **Draft translations share the same queue.** The 1.8B draft is cheap but not free; route it
  through the same worker so a burst of pass-1 chunks cannot jump ahead of a settling segment.
  Prioritize the quality tier: if a `provisional` is pending, it goes first.
- **mlx-audio serializes its own work internally**, so this queue keeps *this* side ordered and
  stops the two MLX processes from stampeding each other. Under always-on capture that matters
  **much** more than it did with a button: the GPU is busy whenever anyone speaks, now with
  *three* models resident (ASR, 1.8B draft, 7B quality).

### 5.4 Endpointing — the biggest quality lever

Whoever decides where an utterance ends decides how good the translation is. Two failure
modes, trading against each other:

- **Over-segmentation** (cut too eagerly) — "晚饭后我们可以" and "吃冰淇淋吗？" translated
  separately yield two broken subtitles. That is §12.2's turn-boundary problem, now *live*
  instead of designed away.
- **Under-segmentation** (cut too late) — text arrives in lumps and the speaker is four
  sentences on before it appears. The "ongoing" feel is lost.

Policy, in order of preference:

1. **Use mlx-audio's VAD as the primary signal.** It already ships `webrtcvad` (mode 3) and a
   `realtime_vad` module with a configurable server VAD. Its default silence threshold is
   ~0.5 s, which is **short for family conversation** — a thinking pause will end the
   utterance. Raise it to 0.8–1.2 s and tune by ear.
2. **Force a cut at a maximum length** (mlx-audio's own cap is ~5 s of continuous speech).
   Needed to bound latency, but it *will* cut mid-sentence — so pair it with rule 3.
3. **Merge across a forced cut.** If the next segment starts within the pause threshold *and*
   the previous one did not end on terminal punctuation, treat both as one turn and hold the
   MT until the merge resolves. This is the cheapest fix for over-segmentation, and it is
   affordable precisely because pass 2 lets us wait a beat before translating.

Tune this on **recordings of your own family**, not intuition. It is §13's most important new
measurement.

### 5.5 Text states and the correction policy

"Correction" is the hardest requirement here, because §7.5 asks for text an elderly reader can
follow without it jumping around — and this design *by construction* rewrites text. Resolve it
with four states and one rule.

**The design is a two-tier hybrid: a fast draft that appears early, and a quality translation
that supersedes it.** The draft tier is `Hy-MT2-1.8B`; the quality tier is `Hy-MT2-7B` (§4).

| State | Source | Engine | Stable? | Rendered as |
|---|---|---|---|---|
| `partial` | pass-1 ASR | — | no — may change or vanish | dim, small, **source language** |
| `draft` | pass-1 `partial` text | **1.8B** | no — will be superseded | translated, but italic/greyed |
| `provisional` | pass-2 ASR | **7B** | mostly — may be superseded | translated, normal weight |
| `final` | pass-2 + merge resolution | **7B** | **yes, frozen** | full weight, in the stable area |

**The rule: only the last block may change.** Once a newer `final` arrives, everything above it
is frozen forever. This preserves §7.5's "avoid text that jumps while he is mid-sentence" while
still showing live text — the reader's eye is at the bottom, and the bottom is the only part
that moves.

**The visual contract matters more than usual here**, because a draft that looks like a final
translation is worse than no draft at all:

- `draft` must be **visually subordinate** — greyed, italic, or otherwise clearly "in progress"
  — so dad is never reading a 1.8B guess and believing it is the answer.
- The `draft → provisional` transition is a **promotion, not a correction**: it should read as
  the text "settling," even when the wording is identical.
- Never let a `draft` persist as the last word. If pass 2 fails, replace it with an explicit
  failure state rather than leaving a cheap translation on screen.

**Where corrections come from** — not all equally valuable:

1. **`provisional` replacing `draft`** — the common, expected case. Once per segment, and it is
   the *point* of the hybrid. This is the "it got better" moment the reader should see.
2. **`provisional` replacing `partial`** when there is no draft yet — the first real text.
3. **A merge (§5.4 rule 3)** — two provisional blocks collapse into one. Rare, but visibly
   rewrites text, so animate it rather than teleporting it.
4. **Pass-1 self-revision** — live source text changing its own mind mid-segment. **Suppress this
   in the UI.** Render pass-1 text append-only; let pass 2 do the fixing.

**Drafting policy — keep the draft cheap and coarse:**

- **Draft per VAD chunk, not per word.** Pass 1 is chunked rather than incremental (§5.7), so the
  draft updates a handful of times per utterance, not continuously. That is what makes a second
  resident model affordable. Do **not** add a per-token drafting loop.
- **Debounce.** If a newer `partial` arrives before the previous draft finished, drop the stale
  one rather than queueing it. Only the latest partial needs a draft.
- **Drafts skip the expensive prompt machinery.** No conversation-context buffer, no full
  terminology list (§12.4) — those belong to the quality tier, which is what actually gets read.
  A draft needs speed, not fidelity.
- **Never draft across a merge boundary.** If a merge is pending (§5.4), hold the draft until the
  segment resolves; otherwise you draft a sentence fragment twice.

**Why not re-translate `provisional` as the segment grows:** the same reason as before — it
re-runs the 7B on every partial, flickers, and translating a *sentence prefix* is exactly the
case MT handles worst (§12.2). The hybrid gives early text **without** that cost, by using a
different, cheaper model for the unstable prefix and the expensive model once.

**Idle handling.** After N seconds with no speech (start at ~60), stop streaming to mlx-audio
and show an idle state; optionally auto-toggle the switch off after longer. Always-on means the
GPU, the fan, and the battery otherwise never rest (§7.7). Consider unloading the 1.8B draft on
long idle — it is the cheapest model and the least costly to reload.

### 5.6 Model interface (app server → models)

The hops to the models are deliberately different, because one model already exists as a service
and the others do not:

| Hop | Protocol | Why |
|---|---|---|
| Phone ↔ app server | **WebSocket over TLS** (`wss://`) | Bidirectional and broadcast: audio streams up continuously, subtitles fan out to every client. Plain HTTP would need polling or SSE for the fan-out half. |
| App ↔ **ASR pass 1** | **WebSocket** to mlx-audio's `/v1/audio/transcriptions/realtime` | Takes raw int16 PCM and does its own VAD chunking — the natural fit for live partials. |
| App ↔ **ASR pass 2** | **HTTP POST** to `/v1/audio/transcriptions` | Batch re-decode of the settled segment, at the quality you already trust. |
| App ↔ **MT** | **In-process** `mlx_lm.generate()` | Not yet deployed, so keep it a library: no loopback hop, no second copy of the weights, and direct control of the KV-cache prefix (§6). **Both tiers live here** — the 1.8B draft and the 7B quality model share one process. |

Both ASR routes are the *same already-running server* (§5.7) — pass 1 and pass 2 are two doors
into one process.

**Keep both swappable behind one interface** so neither choice is a one-way door:

```python
class Transcriber(Protocol):
    def stream(self, pcm: AsyncIterator[bytes], lang: str, context: str) -> AsyncIterator[str]: ...
    def transcribe(self, wav: bytes, lang: str, context: str) -> str: ...

class Translator(Protocol):
    def draft(self, text: str, src: str, tgt: str) -> str: ...
    def translate(self, text: str, src: str, tgt: str, context: list[Turn]) -> str: ...
```

The two `Translator` methods are the hybrid, made explicit: `draft` is the cheap tier and takes
no context, `translate` is the quality tier and takes the conversation buffer. Implementations
(`HyMT2DraftTranslator`, `HyMT2Translator`) are selected in `config.py`.

`MlxAudioTranscriber` (HTTP/WS, today) and `InProcessTranscriber` (if you ever fold ASR in) are
one-line swaps in `config.py` — as are `MlxLmTranslator` and `HttpTranslator` if the MT model
later gets its own server.

**Why the browser must not call the ASR endpoint directly.** Two reasons: (a) the PWA is
served over TLS (§7.1) and mixed content blocks a call to a plain-HTTP LAN address —
`https://` page → `http://192.168.1.x:8000` fails *silently*; and (b) you would lose the
broadcast, because a recognition has to reach *every* client, not just the speaker. Keep the
app server in the middle.

**One trap worth naming:** OpenAI-compatible *chat completions* is **not** the OpenAI *Realtime
API*. A chat-completions endpoint cannot accept audio, and a Realtime-speaking client cannot
talk to `mlx_lm.server`. This is the exact confusion that ruled out Sokuji (§10.6).

### 5.7 ASR call shape (`mlx-audio`)

`mlx-audio` (MIT) serves an OpenAI-compatible API — `mlx_audio.server --host 0.0.0.0 --port
8000`. Verified against `mlx_audio/server.py`. **Both passes hit this one already-running
server.**

**Pass 2 — batch** (`POST /v1/audio/transcriptions`, multipart):

| Field | Use |
|---|---|
| `file` | WAV of the settled segment. WAV needs no `ffmpeg`; other formats do. |
| `model` | the model you already run, e.g. `mlx-community/Qwen3-ASR-1.7B-8bit`. **Per request**, so swapping is free. |
| `language` | ✅ exposed — pass the device's language tag. Job 2 of the tag (§4). |
| `context` | ✅ exposed — **the ASR-side hotword list** for names and family terms (§7.6). |
| `response_format` | `ndjson` (**the default**), `text`, `json`, `verbose_json`. Pass `json` or `text`. |

```bash
curl -X POST http://127.0.0.1:8000/v1/audio/transcriptions \
  -F file=@segment.wav \
  -F model=mlx-community/Qwen3-ASR-1.7B-8bit \
  -F language=English \
  -F context="Mingming, Woof, Grandma" \
  -F response_format=json
```

**Pass 1 — realtime** (`ws://…/v1/audio/transcriptions/realtime`): send a JSON config frame
first, then raw int16 PCM binary frames.

```json
{ "model": "mlx-community/Qwen3-ASR-1.7B-8bit", "language": "English",
  "sample_rate": 16000, "streaming": true }
```

It replies with `{"type":"delta", …}` then `{"type":"complete", "text": …, "language": …,
"is_partial": …}`, and it does **its own VAD segmentation** (`webrtcvad` mode 3, ~0.5 s silence,
~5 s max chunk).

#### The streaming caveat you must know

**Qwen3-ASR's streaming is not truly incremental.** mlx-audio exposes `--stream` and
`stream_transcribe()` and they work — but Qwen's own model card says streaming *"is only
available with the vLLM backend,"* and an open Qwen discussion describes the open weights'
streaming as *"essentially pseudo-streaming because it does not perform incremental inference."*
In practice mlx-audio VAD-segments and transcribes chunk by chunk.

Two consequences, the second being the important one:

1. **For short utterances, pass 1 is nearly a no-op.** A 5 s family sentence is about one chunk,
   so its "partial" text arrives at roughly the moment the segment ends. Word-by-word live text
   does **not** appear for typical turns — you get text per pause, which is closer to *automatic
   push-to-talk* than to live captions. That is fine, and far simpler.
2. **If you want genuine word-by-word text, swap in a model built for it.** The same server
   already offers **Nemotron 3.5 ASR streaming** (80/160/560/1120 ms modes, 40 locales,
   language-ID prompting) and **Voxtral Realtime** (mlx-audio's own notes call it *"true
   incremental streaming"*). Neither is validated on your kids the way Qwen3-ASR is, so it is a
   trade: proven accuracy on finals vs. live word-by-word feel. **The two-pass design lets you
   have both** — keep Qwen3-ASR for pass 2 and use a streaming model for pass 1 only.

**Who owns endpointing?** mlx-audio's realtime route VADs internally, while §5.4 wants your own
thresholds and merge rule. **Do not let both decide.** Cleanest options: run endpointing in this
app and open the realtime socket per segment; or use the batch route for both passes and treat
pass 1 as a best-effort early read. **Settle this before writing the pipeline** — it is the least
reversible choice in §5.

**Other caveats:**

- **The batch route has no VAD**, and always-on capture sends far more non-speech than
  push-to-talk ever did — a TV, a cough, a door. mlx-audio's VAD gates some of it; add an energy
  floor too. **Hallucinated subtitles from ambient audio are the most likely embarrassment in
  this design** (§7.7).
- mlx-audio serializes inference internally (an `InferenceBroker` runs adapters via
  `run_serial`), so it is not double-queuing. But it is a **separate process** beside the two MT
  tiers in this one, and under always-on capture they are busy at once — so Metal contention is
  now routine rather than theoretical. This is the main cost of the hybrid (§6).
- The same server also serves **Parakeet**, **Whisper**, **Voxtral**, **Nemotron streaming**,
  **VibeVoice**, and compact English Qwen3-ASR derivatives (`Phonon-1`, 285–581 MB). Switching
  is **one form field**.

---

## 6. Latency budget

| Stage | Expected | Notes |
|---|---|---|
| Switch ON → first `partial` | **~0.3–0.8 s** | bounded by VAD chunking; for short utterances it may coincide with the segment close |
| **Draft MT (1.8B)** → first translated text | **~120–350 ms** | on the pass-1 chunk; this is what the hybrid buys — **translated subtitles appear roughly 0.4–1.1 s after someone starts speaking** instead of waiting for the pause |
| Endpoint decision | **0.5–1.2 s** | the pause threshold from §5.4 — a deliberate *wait*, not a latency bug |
| Pass 2 batch re-decode | **~60–250 ms** | RTFx ~113, plus a loopback POST and a temp-file round trip |
| Quality MT (Hy-MT2-7B-8bit, ~30 output tokens) | **~400–900 ms** | prompt-cache the instruction prefix to shave this |
| Render | < 20 ms | |
| **Total, speaker pauses → final subtitle** | **~0.6–1.3 s** | meets target |

**The latency target has changed meaning.** Under push-to-talk the clock started when a human
released a button. Nobody presses anything now, and the hybrid adds a second, earlier milestone,
so **three** numbers matter:

1. **After a speaker pauses, how long until the quality subtitle settles?** ~0.6–1.3 s — the same
   as before. Good.
2. **How long until *any translated* text appears?** ~0.4–1.1 s from speech onset, via the 1.8B
   draft. This is the number the hybrid exists to improve.
3. **How long until the reader's line stops changing?** This is the endpointing threshold, which
   you *choose*. Shorter feels snappier and cuts sentences more often; longer translates better
   and feels laggier. That trade is §5.4 and it is a **UX decision, not an engineering one**.

Useful levers if this is too slow:

1. **Cache the MT prompt prefix** (both tiers). The translation instruction is identical every
   turn; `mlx-lm` can reuse its KV cache for a fixed prefix, which removes most prompt prefill
   cost. A large win for a fixed-instruction workload, and easy to add.
2. **Draft on fewer chunks.** If the 1.8B draft is competing with the quality tier for the GPU,
   draft only on the *first* chunk of each utterance rather than every chunk — the reader gets
   early text, and the queue stays clear for the 7B.
3. Move the quality tier to `Hy-MT2-30B-A3B` only if you have measured a quality gap worth the
   ~30 GB and the extra queue latency; it is *not* a latency lever (§12.6).

**Important context:** output is text read at leisure, so latency is *far* less critical than it
would be for voice. A 2–3 s subtitle is perfectly usable. **Do not shorten the endpointing
threshold to chase latency** — you pay for it in fragmented sentences, which is the worse
failure.

---

## 7. Gotchas that will actually break this

These are the things that kill home translation projects. Handle them on day one.

### 7.1 Microphone access requires HTTPS — this is the #1 blocker

`navigator.mediaDevices.getUserMedia` only works in a **secure context**: `https://`, or
`localhost`. It does **not** work on `http://192.168.1.x`. iOS Safari and Chrome will
silently refuse the mic on a plain LAN address.

Fix with a local CA:

```bash
brew install mkcert
mkcert -install
mkcert -cert-file cert.pem -key-file key.pem 192.168.1.x localhost
```

Then serve with `uvicorn --ssl-certfile cert.pem --ssl-keyfile key.pem`, and **install
the mkcert root CA on every phone/tablet** that will join. Alternatively run Tailscale,
which gives you HTTPS for free. Budget real time for this step; it is the most common
place people give up.

### 7.2 Never let the Mac sleep

The whole system dies when the laptop naps or the lid closes:

```bash
caffeinate -s          # prevent sleep while the server runs
```

Also set *System Settings → Lock Screen → require password: never* for the immediate
period, and keep it on power. Long term, a Mac mini is a much better "always-on hub than
a laptop. Do not build the household's daily communication tool on a machine that gets
closed.

### 7.3 iOS: the on/off switch (easier than the old hold-button)

The old design held a button, which fought iOS's context menu, text selection, and callout.
**A toggle sidesteps most of that** — but two things still bite:

- **Long-press on the toggle** still raises the callout, so keep the suppression:
  ```css
  .toggle { touch-action: manipulation; user-select: none; -webkit-user-select: none;
            -webkit-touch-callout: none; }
  ```
  ```js
  toggle.addEventListener('contextmenu', e => e.preventDefault());
  ```
- **The switch must survive a dropped socket.** It is now a *session state*, not a momentary
  gesture. If the WebSocket drops while it is ON, the UI must show that clearly rather than
  silently continuing to pretend it is recording. Track "ON but disconnected" as its own
  visible state and auto-resume the capture stream on reconnect.

Also: a toggle that is ON must be **obvious from across a room** — dad should be able to tell
at a glance whose microphone is live. Make it a large, high-contrast, labelled state, not a
subtle slider.

### 7.4 Screen lock kills the socket

If the tablet's screen locks, the WebSocket drops and the app appears dead. Request a
screen wake lock while capturing:

```js
await navigator.wakeLock.request('screen');
```

Re-acquire it on `visibilitychange`, since it is released when the page is hidden. With an
always-on switch this matters more than it did with a button: a locked screen silently ends
capture mid-conversation.

### 7.5 Accessibility for an elderly reader

Dad's view is not an afterthought — design it first:

- large font (≥ 28 px), high contrast, generous line height;
- newest subtitle at the bottom (or pinned where the eye already is), oldest fading upward;
- keep the last few utterances visible so he can re-read if he misses one;
- **only the last block may change** (§5.5), so text above the fold never rewrites under him;
- render `partial` text dim and small, in the *source* language — it is scaffolding, not
  content, and must never be mistaken for the translation;
- render `draft` (the 1.8B translation) **visually subordinate too** — greyed or italic — so a
  cheap guess is never mistaken for the settled answer; promote it to normal weight on
  `provisional` (§5.5);
- animate the `provisional → final` replacement rather than snapping it, so a correction reads
  as "oh, it refined that" rather than "the screen glitched";
- on a correction, **do not move the reader's line.** Rewrite in place;
- show **whose microphone is live** (`mic` frame, §5.3) — with one live mic at a time, this is
  how each person knows it is their turn to be captured.

### 7.6 Code-switching and proper nouns

Bilingual kids mix languages mid-sentence ("我们放学后去 play ground 好不好").

- **ASR.** `language=English` is passed, so the recognizer must tolerate embedded Chinese.
  Qwen3-ASR is an LLM-based recognizer that transcribes mixed speech rather than translating
  it — but **this is the one ASR behaviour daily voice-input use will not have exercised**,
  so verify it (§13) rather than assuming. If it mangles mixed utterances, fall back to
  `whisper-large-v3-turbo`, the most robust at code-switching, via the same endpoint.
- **MT.** Needs no special handling — Hy-MT2 is an LLM and passes embedded English through
  unchanged.

**Proper nouns get two independent injection points. Use both.**

1. **At recognition time** — mlx-audio's `context` field:
   `-F context="Mingming, Woof, Grandma"`. This biases the recognizer so the name is
   *transcribed* correctly in the first place. Fixing a name at the source is strictly better
   than fixing it after translation, because a mangled name has already lost the information
   the MT model would need.
2. **At translation time** — Hy-MT2's documented *Terminology* prompt form (§4), which maps
   the name to the intended character or word on the other side.

Since a name has to survive **both** halves to come out right, do both. This is the
cheapest real quality work in the project.

### 7.7 Always-on costs that push-to-talk hid

Four things that were free while a human held a button:

1. **The GPU never idles.** Streaming ASR runs whenever anyone speaks, and it shares the machine
   with **three** resident models now — the recognizer plus both MT tiers (§4). Expect fan noise,
   heat, and battery drain. `caffeinate` + mains power is now **mandatory**, not tidy (§7.2); a
   Mac mini is the right long-term hub. The 1.8B draft is the cheapest component and the best
   candidate to unload on long idle (§5.5).
2. **Ambient audio becomes input.** A TV, a sibling, a door, the radio — push-to-talk gated all
   of it behind intent. Now every sound is a candidate utterance. Mitigate with an energy floor,
   mlx-audio's VAD, a minimum segment duration, and a **quality gate**: if pass 2 returns a
   single word with no speech energy, drop it rather than translating it.
   **A hallucinated subtitle from the television is the single most likely way this project
   embarrasses itself.**
3. **Cross-talk has no arbiter — now solved by rule.** The button used to serialize speakers.
   **Decision (§5.3): only one live microphone at a time** — sending `capture: on` on one device
   visibly turns the others off and broadcasts a `mic` frame. Simpler, cheaper, and it matches
   how conversation actually alternates; interleaving two concurrent streams through one GPU and
   three resident models would not feel good.
4. **Phones get hot and drain.** Continuous capture + wake lock + socket is expensive. Prefer
   having the host device (tablet/laptop) hold the switch ON, and expect to charge during use.

---

## 8. Suggested repo layout

```
family-translator/
├── server/
│   ├── app.py           # FastAPI, WS endpoints, static file serving
│   ├── capture.py       # per-device PCM ring buffer; on/off session state
│   ├── endpointing.py   # VAD + segmentation + the merge rule (§5.4)
│   ├── pipeline.py      # asyncio.Queue worker: pass1 → pass2 → MT → broadcast
│   ├── asr.py           # mlx-audio client: realtime WS (pass 1) + batch POST (pass 2)
│   ├── mt.py            # mlx_lm wrappers: 1.8B draft tier + 7B quality tier (§5.5)
│   ├── mt_draft.py      # optional split if the two tiers diverge; else keep one file
│   ├── session.py       # in-memory rooms, participants, language tags, one-mic lock
│   ├── glossary.py      # names/terms → emitted to BOTH ASR context and MT prompt
│   └── config.py        # model ids, ASR base URL, VAD thresholds, draft on/off, ports
├── web/
│   ├── index.html
│   ├── app.js           # AudioWorklet capture, WS, ON/OFF switch
│   ├── subtitles.js     # partial/provisional/final rendering (§5.5)
│   ├── worklet.js       # 16 kHz mono Int16 PCM capture
│   └── style.css        # big-text mode
├── certs/               # mkcert output (gitignored)
├── run.sh               # caffeinate + uvicorn with TLS (assumes mlx-audio already up)
└── SPEC.md
```

Note what is **absent**: there is no ASR server, no ASR model code, and no ASR weights here.
That all already exists and is running (§5).

---

## 9. Build phases

**Phase 1 — single voice, batch only (a day or two).**
Prove the *hard new* part in isolation before adding anything else: one device, ON/OFF switch,
continuous capture, **endpointing only** (§5.4 rules 1–2), batch pass-2 ASR per segment, MT,
and subtitles that append. **No pass 1, no partials, no revisions yet.**

This is deliberately the old push-to-talk pipeline with the button replaced by "wait for
silence." If the segmentation thresholds are wrong you find out here, cheaply, and everything
downstream is already proven. A legitimate place to stop if it feels good.

**Phase 2 — live text and corrections.**
Add pass 1 (mlx-audio realtime) for `partial` text, the **1.8B draft tier**, the four-state
renderer (§5.5), the merge rule (§5.4 rule 3), the **single-microphone lock** (§5.3), and the
idle timeout. **This is where the "correction/appending" experience actually lives**, and the
phase where UI matters as much as backend. Consider splitting it: first the states and the
`mic` lock, then the draft tier once the plumbing is stable.

**Phase 3 — family-proofing.**
Big-text dad view; glossary wired to *both* injection points; ephemeral history so he can scroll
back; wake lock; reconnect including the "ON but disconnected" state; optional TV view;
`launchd` plist; SQLite log of the day's conversation to feed §13.

**Phase 4 — refinements, only if warranted.**
A true-incremental streaming model for pass 1 (Nemotron 3.5 / Voxtral Realtime) if Qwen3-ASR's
chunking feels too coarse; a third, specialised draft path (e.g. a tiny distilled model) if the
1.8B draft is too slow or too inaccurate; voice output for the kids' side only.

---

## 10. Landscape: what already exists

Surveyed before deciding to build — retained as the record of *why*. The space splits into
four groups, and **no existing project does self-hosted + EN⇄ZH + iOS-capable + per-device
language tagging.** That gap is the reason this spec exists. Read §10.5 first if you want the
current conclusion rather than the history. (This section was written while the design was still
push-to-talk; the survey findings are unaffected, but read "push-to-talk" below as "explicit
turn-taking," which is now an on/off switch instead of a held button.)

### 10.1 Browser-based room apps — work on any phone, iPhone included

These run a server on your machine and let every phone join in its own browser. This is
the only category that covers iPhones without an App Store app.

| Project | Shape | Self-hosted? | Chinese? | Notes |
|---|---|---|---|---|
| **PolyTalk CE** | FastAPI + Docker, faster-whisper + Piper, vanilla JS frontend | ✅ yes | ✅ yes | Translation via **OpenAI-compatible chat completions** → points at Ollama / vLLM / LM Studio / LiteLLM, so a local model on the Mac works. Browser sends **16 kHz mono int16 PCM over WebSocket**. AGPL-3.0. Small project (~50 stars). |
| **EveryTongue** | .NET/Kestrel server, phone web client over HTTPS+WS | ✅ yes (Lite = Docker) | ✅ local NLLB, or cloud | 9 STT / 12 MT / 6 TTS engines. **Conversation rooms** (everyone speaks, each reads in their own language) *and* broadcast rooms. QR joining, **automatic keep-screen-on**, font/colour settings, glossary corrections. Offline path = whisper.cpp + NLLB-200 int8. |
| **livetranslator** | 12 Docker containers, React PWA, Redis pub/sub | ⚠️ mostly cloud | ✅ via cloud | QR room join, **PWA — "any phone, Android or iPhone"**, under 2 s, up to 5 languages per room. But STT/MT are cloud (Speechmatics, DeepL, OpenAI, Azure); its only local option is CTranslate2+NLLB **Polish⇄English**. |
| **wifi-xlation** | Janus WebRTC + Nginx in Docker | ✅ yes | — | Mobile-targeted baseline UI, "any web browser can send or receive". Small, venue-oriented. |
| **Talkti** | React static site + Supabase relay | ❌ needs Supabase | — | **Push-to-talk or hands-free.** Only 4 people/room. Chrome/Edge only (Web Speech API). See the architecture note below — the idea is better than the project. |

**The best idea in this category comes from Talkti:** do speech recognition *in the
browser* and send **only text** over the network, not audio. That eliminates WebRTC,
audio codecs, and PCM streaming entirely — the server becomes a translation relay plus a
WebSocket. Its weakness is that the Web Speech API is Chrome/Edge-only, so Safari/iOS
can't do it. But the pattern is sound *if* we can run a recognizer on each device by some
other route.

### 10.2 Android-native apps

Rich ecosystem, **but Android only** — useless if the kids or your father use iPhones
or an iPad.

| Project | Closest to your use case? |
|---|---|
| **Parley** | ⭐ **Android, push-to-talk half-duplex, bilingual live captions, earphone/speaker routing, encrypted key storage.** This is the *UX blueprint* for exactly your scenario. Two problems: it uses OpenAI's `gpt-realtime-translate` (cloud, BYOK, not self-hosted) and its 12 languages **do not include Chinese**. |
| **RTranslator** | Fully on-device Android, NLLB + Whisper. **Conversation mode: two phones + Bluetooth headphones, phone in pocket.** Genuinely elegant. NLLB is a 2022 model, and it's "almost" open source (ML Kit language ID is closed). |
| **LanguagePartner** | Android app + **self-hosted Python server** (Whisper + NLLB), EN/ZH/VI/SI, WebSocket, **Apple Silicon MPS support**, pause/resume recording. **CC BY-NC 4.0 — non-commercial only.** |
| **LiveTranslate-Android** | Remote ASR (protocol-compatible with a shared GPU server) *or* local SenseVoice (zh/en/ja/ko/yue) + multi-protocol LLM translation incl. local llama.cpp GGUF. Built for subtitling video, not conversation. |
| **TNT AI** | Android + FastAPI + faster-whisper + Argos. **Hold-to-record.** Language coverage is en/tr/fa/ar — **no Chinese.** |
| **LiveCaptionN**, **InstantVoiceTranslate** | Vosk/ML-Kit and Sherpa-ONNX+NLLB respectively. Vietnamese- and Russian-focused. |

### 10.3 Frameworks to build on

If we build, these save the most work. Both have **real mobile SDKs** and self-hostable
transports.

- **Pipecat** ⭐ — *"push-to-talk" is literally one of their example apps* (`Client/server
  example showing how to build a Push-to-Talk app`). Client SDKs: **React, JS, Swift,
  Kotlin, React Native**. Transports: SmallWebRTC (no SFU), Daily, LiveKit, WebSocket.
  Plugins include Whisper and FunASR STT, Piper TTS, and Ollama via an OpenAI-compatible
  shim. **This is the strongest foundation for this spec** — it would replace most of the
  capture, transport, and turn-management code in §8.
- **LiveKit Agents** ⭐ — ships `multi-user-translator.py`: a room where *"each
  participant can speak in their own language, and be able to understand the other
  participants"*, publishing both translated audio and a **text stream with a `language`
  attribute**. Self-hostable LiveKit server; SDKs for Swift, Android Compose, Flutter,
  React Native. Heavier than Pipecat, but the multi-user translation example is
  essentially the target architecture already written.
- **TEN Framework** — real-time multimodal agents, supports **RTC and WebSocket**, runs on
  desktop and mobile, with dedicated VAD and turn-detection models. Backed by Agora.
  More agent-oriented than translator-oriented.

### 10.4 Free commercial baselines

Worth testing before building anything, because they cost nothing:

- **iOS 26 Live Translation** — built into the iPhone; live translation inside calls,
  Messages, and video, including AirPods. Handles Chinese.
- **Google Translate with headphones** — live translate on iOS and Android.

Neither is self-hosted or push-to-talk, and neither is shaped for a three-way family
conversation. But if the kids are on AirPods, Apple's version may already cover their
side, which would shrink the project to "make Dad's side work."

### 10.5 Why none of these replaces this spec

| Requirement | Status in the wild |
|---|---|
| Self-hosted | Only the room apps (§10.1) and the frameworks (§10.3) |
| Explicit turn-taking (push-to-talk **or** a deliberate on/off switch) | Only Pipecat's example, Talkti, and Parley — none of which are also self-hosted EN⇄ZH |
| Live, self-correcting subtitles | Nothing off-the-shelf does revision well; this is bespoke UI work |
| EN⇄ZH specifically | Cloud paths yes; the *local* paths are NLLB-era or Polish⇄English |
| iOS capable | Only browser-based apps and the Pipecat/LiveKit Swift SDKs |
| Runs on Apple Silicon | PolyTalk/EveryTongue run anywhere via Docker, but none use MLX |
| Device-tagged language | Nothing does this |

**This survey is now historical.** The decision is made: **browser PWA, talking to the models
you host** (§Status, §5). The survey stays in the document for two reasons — it records *why*
nothing off-the-shelf was adopted, and it is where to look if the build stalls.

Two findings from it are still live and worth keeping:

- **Pipecat** has a push-to-talk example and self-hostable transports. If the hand-rolled
  WebSocket layer becomes the painful part of Phase 1, Pipecat is the fallback — but it is no
  longer the recommended starting point, because the ASR half of the problem is already
  solved and the remaining work is mostly the MT stage and the UI (§9).
- **Talkti's architecture idea** (recognize on the device, send only text) remains the right
  idea *if* it were possible on iOS — it is not, because the Web Speech API is Chrome-only.
  Worth remembering if browser-side ASR ever lands on Safari.

### 10.6 Correction: Sokuji

Sokuji (~1.4 k stars) was initially considered. It is **not viable here**:

- **No mobile app and no realistic mobile path.** Chrome for Android still refuses
  extensions in 2026, Kiwi Browser (the historic workaround) shut down in January 2025,
  and the extension needs tab-audio capture and virtual-mic injection that mobile
  browsers do not allow.
- Its **"OpenAI Compatible" provider expects the OpenAI Realtime API, not chat
  completions**, and is Electron-only. Pointing it at `mlx_lm.server` (chat completions)
  would not work — an earlier draft of this document claimed otherwise.
- Its only mobile-relevant feature is **LAN caption sharing** (desktop app serves a page;
  phones scan a QR and read along). That is one-way reading from the MacBook's single
  microphone with continuous auto-detect — no push-to-talk, no device-tagged language,
  and no use of this machine's MLX models.

It is a good product. It is a meeting translator, not a family-conversation translator,
and it cannot put a microphone on a phone.

---

## 11. Open questions

**Settled since the first draft — ASR.** `mlx-audio` + `Qwen3-ASR-1.7B-8bit` is in daily use
for the kids' voice input, which validates exactly the case this spec was most worried about:
children's English speech, in the real acoustic environment. **No ASR work is needed for
Phase 1.**

**Settled — the MT shape.** The hybrid tiering is decided (§5.5): `Hy-MT2-1.8B` drafts live
partials, `Hy-MT2-7B` produces the quality translation the reader actually keeps. So the old
"which single MT tier?" question is replaced by two narrower ones, both answerable per §13:
**is the 1.8B draft good enough to be *useful* (it need not be good, only not misleading)?** and
**is the 7B good enough, or is the 30B-A3B worth its ~30 GB?** Only the second is a quality
decision.

**Settled — one live microphone at a time** (§5.3). Confirm on day one that this matches how the
family talks; if it does not, the fallback is one mic *per language*, not unrestricted
concurrency.

**Still open — the *other* half of ASR.** Daily voice input proves the English direction. It
does **not** prove:

- **Chinese speech** through the same model (your father's side, which is half the product);
- **mid-sentence code-switching** ("我们放学后去 play ground 好不好").

Both are cheap to check and both are §13 items. Neither blocks Phase 1.

**Still open — who owns endpointing.** §5.7 leaves two coherent options (endpoint in this app
and open the realtime socket per segment; or batch both passes and treat pass 1 as best-effort).
This is the least reversible decision in the new design and should be settled by a spike, not by
argument.

**Still open — the pass-1 model.** Qwen3-ASR's streaming is chunked, not incremental (§5.7). It
may be entirely sufficient (for short family turns it behaves like automatic push-to-talk), or
you may want **Nemotron 3.5 ASR streaming** / **Voxtral Realtime** for genuine word-by-word text
— which would also make the draft tier churn faster, so re-check §5.5 if you switch. Decide
after Phase 2, on feel.

---

## 12. Reaching SOTA quality on local models

### 12.1 The headline

For EN⇄ZH this is **no longer a compromise**. By Tencent's report, Hy-MT2-7B beats open
frontier models (DeepSeek-V4-Pro, Kimi K2.6) and the 30B-A3B variant posts the best GEMBA
score of every system compared on WMT25 — above Gemini 3.1 Pro and GPT-5.5. Xiaomi's
MiLMMT-46 claims the best reference-free XCOMET/COMETKiwi on WMT24++ across the board,
above Google Translate and GPT-5. Local is at the frontier. What remains is **pipeline**
loss, not model loss.

### 12.2 Where quality is actually lost, in order

1. **Turn boundaries / segmentation** — **promoted from "closed" to #1** by the switch from
   push-to-talk to always-on. A half-sentence translated alone is translated wrong, and §5.4's
   endpointing policy decides how often that happens. It outranks ASR now because ASR is
   validated on your kids and segmentation is not. **Tune it on recordings of your family
   before touching any model.**
2. **ASR errors** — **largely retired for English** by the daily-use validation, though still
   high-consequence: the MT model faithfully translates a recognition mistake into a confident
   wrong subtitle. Residual risk is specific and testable — Chinese speech and code-switching
   (§11) — plus the *streaming* half now, which is weaker than the batch half (§5.7).
3. **Ambient-audio false positives** — new, and peculiar to always-on: a TV or a sibling
   turning into subtitles (§7.7). Cheap to gate, expensive to ignore.
4. **Missing conversation context** — spoken Chinese drops subjects and `他/她` are
   homophones. Unaddressed. See §12.4.
5. **The MT model itself** — the smallest lever, given §12.1.

Conclusion: **fix the pipeline before buying a bigger model** — and after this change "the
pipeline" means **segmentation first**. A well-tuned §5.4 with a 7B will beat a badly segmented
stream through a 30B.

### 12.3 Techniques, ranked by value per unit of effort

| # | Technique | Effort | Expected gain |
|---|---|---|---|
| 1 | **Segmentation tuned on your own recordings** (§5.4) | medium | **largest — now the top risk** |
| 2 | **Device language tag** as ASR hint + MT direction (§3) | none — already in the design | large, and more than before |
| 3 | **A well-behaved draft tier** — 1.8B, no context, coarse chunks, clearly subordinate in the UI (§5.5) | low | large on *perceived* latency, and large on trust |
| 4 | **Names via two injection points** — ASR `context` + MT Terminology (§7.6) | low | large on names, zero elsewhere |
| 5 | **Conversation context in the quality-tier prompt** (§12.4) | low | medium — referent consistency |
| 6 | **A quality gate on pass 2** (drop low-energy single-word segments) | low | small, but prevents the worst embarrassment (§7.7) |
| 7 | **KV-cache the fixed instruction prefix** (both tiers) | low | latency, not quality |
| 8 | **N-best reranking / MBR** (§12.5) | medium | medium-high |
| 9 | **LoRA fine-tune on your own log** | high | only for a *systematic* failure |

Note that #1 is now ranked above the glossary and the context buffer, which is a reversal from
the push-to-talk draft: with the button gone, **where the sentence is cut** matters more than
anything downstream.

### 12.4 Conversation context — the cheapest real quality win

Keep a rolling buffer of the last ~6 turns (both languages) and prepend it using the
card's *Background Information* prompt form:

```
[Background Information]
en> kid1: Can we have ice cream after dinner?
zh> dad: 先吃完饭再说。
...

Translate the following text into {target_lang}...
```

This is the conversation-level version of document-level MT, and it fixes the most common
family-conversation failure: an utterance whose subject or pronoun was established in the
previous turn. It costs prompt tokens and prefill time, so keep it short and cache what you
can. Never let the window grow unbounded — 6 turns is plenty.

**Apply it to the quality tier only.** The 1.8B draft is a placeholder for text the reader has
not finished hearing yet; giving it a 6-turn context buffer spends prefill time to make a
throwaway guess better, and delays the drafts that make the hybrid worthwhile (§5.5).

### 12.5 N-best reranking (the "Chimera" trick)

Tencent's own `Hunyuan-MT-Chimera-7B` is a *post-hoc ensemble*: sample several translations
from the base model, then have an expert model fuse them. It beat their CoT "slow-thinking"
model by **+2.3% XCOMET on average, up to +5.6% cross-lingual** — and it is why automatic
WMT rankings now carry a caveat about systems that "employ re-ranking techniques (QE or MBR
decoding)."

You can do the same at inference time, with no training:

1. Generate **3 candidates** from Hy-MT2-7B (the card's `temperature` 0.7 is already diverse
   enough; or nudge `temperature`/`top_p` per candidate).
2. Score each with a reference-free quality-estimation model — `Unbabel/wmt22-cometkiwi-da`
   via `unbabel-comet`, which needs no reference translation.
3. Return the best, or fuse all three with a small model.

Because subtitles are read at leisure, spend this only where it matters: a **"regenerate"
button** dad taps when a subtitle looks wrong, returning 3 alternatives, is a better use of
compute than always running 3×.

**Honest caveat:** QE reranking inflates automatic metrics, so treat +2.3% with suspicion —
the gain is real but smaller than the headline. Which is exactly why §13 says to judge by
eye as well as by COMET.

### 12.6 What *not* to do

- **Self-refine / "critique and improve" loops.** For translation these usually make output
  stiffer, not better, and double latency.
- **Chain-of-thought / thinking mode.** Hy-MT2 is explicitly a *fast-thinking* model;
  reasoning does not help translation quality here.
- **Fine-tuning too early.** With §12.1 already true, LoRA risks degrading a strong general
  model to patch a problem that is actually upstream in the ASR. Only fine-tune after §13
  shows a *specific, repeatable* MT failure that prompting and context did not fix.
- **Chasing the 30B by reflex.** The quality delta over 7B is a few points; a 7B with §12.4
  context will often beat a bare 30B.

---

## 13. Measuring quality

You cannot tune §11 by feel, and "SOTA" means nothing without a number.

1. **Build an eval set from your own household.** ~100–200 real utterances through the app,
   with the ones that felt wrong flagged, storing audio + the correct translation. Thirty
   minutes of work; the most valuable artifact in the repo after the code.
2. **Score with a reference-free metric.** You have no gold translations for most
   sentences, so use **COMETKiwi** (`Unbabel/wmt22-cometkiwi-da`, `pip install unbabel-comet`),
   which scores source+hypothesis without a reference. Report the **mean and the p10** —
   the worst decile is what dad actually notices.
3. **Where references exist**, add reference-based **COMET-22** and **chrF**
   (`sacrebleu`). Ignore BLEU.
4. **Measure segmentation — the new #1 (§5.4).** This is the one number the push-to-talk design
   never needed:
   - **Over-segmentation rate** — how often one spoken sentence becomes 2+ segments. Listen to
     your own recordings and count. Above ~15% you will hear it as choppy subtitles.
   - **Forced-cut rate** — how often the max-length cap (mlx-audio's ~5 s) fires mid-sentence.
   - **Merge effectiveness** — of the segments that were merged by §5.4 rule 3, how many were
     *right* to merge.
   - **Silence-to-subtitle delay** — distribution, not just the mean. This is the number the
     reader actually feels.
5. **Measure ASR only where it is unproven.** Skip an English WER suite — daily use has already
   settled the batch half. Do check (a) **Chinese utterances**, (b) **code-switched sentences**,
   ~20 each, by eye; and (c) the **pass-1 streaming** transcript against its own pass-2 batch
   transcript on the same audio, to learn how much the live layer is costing you.
6. **Score the two MT tiers separately, and score the draft on a different question.** COMETKiwi
   the 7B output as above. For the 1.8B draft, the metric that matters is not translation quality
   but **"is it ever *misleading*?"** — count how often a draft asserts something the settled
   translation contradicts. A draft that is vague or clumsy is fine; a draft that is *wrong* is
   worse than showing the source text alone.
7. **Log latency** p50/p95 end to end and per stage — now including draft latency.
8. **Judge by eye too.** COMETKiwi will not notice that `他` should have been `她`, or that a
   family name came out wrong. Read a random 20 subtitles on every model change.

Then A/B the §11 configs against this set. That turns a model choice into a decision.

### Cheapest useful first measurement

- **MT (quality):** 8-bit Hy-MT2-7B, card sampling params, terminology list, 6-turn context.
- **MT (draft):** 8-bit Hy-MT2-1.8B, no context, glossary off — score it on "never misleading,"
  not on COMET (§13 item 6).
- **ASR:** the `mlx-audio` server you already run — **do not touch it for Phase 1.**
- **Context:** last 6 turns via the Background Information template, quality tier only.
- **Segmentation:** tune §5.4 on your own recordings *first*; it is worth more than any model
  change.
- **Eval:** COMETKiwi, plus a hand-checked read of 20 samples, split across both directions.

### What "good enough" looks like

If dad follows dinner-table conversation without asking for repeats more than occasionally,
you are done. Do not keep optimising a translation model past the point where the family stops
noticing — every remaining win is in §12.2 items 1–4, all of which are **plumbing rather than
weights**. Item 1 is now segmentation (§5.4), which is the single highest-value hour you can
spend on this project.
