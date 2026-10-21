# Specification review

This records the initial design review and subsequent discussion of SPEC.md. Historical
proposals below are not all implementation requirements. The current operating instructions
and implemented scope are in README.md. External benchmark and landscape claims in the
original spec have not been independently verified.

## Implementation outcome

The home-first, single-listening-phone flow has been implemented. App-owned VAD feeds
Qwen3-ASR-1.7B-8bit batch recognition, then Hy-MT2-7B-4bit translation, both through a
dedicated oMLX service on loopback port 11235. Settled Chinese subtitles, recent history,
font controls, English-original display, foreground handling, and explicit reconnect
behavior are implemented. The initial pause-only version was subsequently extended with
live draft subtitles after household feedback about long blank periods during speech.
Speaker identification is not included.

Live drafts use the existing models: growing-audio snapshots begin at about 2 seconds
and refresh every 1.5 seconds; a 600 ms pause or the existing 15-second segment limit
requests a final. Only the newest pending draft is retained, and final work is prioritized.
In-flight drafts are suppressed once their final is queued. Sequence/revision metadata
keeps reconnects, delayed finals, and terminal removal consistent without duplicate lines.
In one real-model local WebSocket comparison, the same 16.36-second synthetic recording
produced its first Chinese text at 16.73 seconds before this change and 2.53 seconds after,
with eight draft updates before finalization. This validates earlier feedback in that
scenario, not household accuracy or a universal latency promise. Operational logs record
audio duration, queue wait, and ASR/MT times without recording speech content.

The user subsequently approved OpenTunnel to avoid custom certificate installation.
The protected app listens on loopback port 8080 behind a public HTTPS/WSS route; a shared
family access code and signed, seven-day Secure/HttpOnly sessions protect both captions
and capture. Missing access settings fail startup unless local development is explicitly
enabled. Model endpoints remain local. Optional `--https` remains available, but no CA
trust store was changed. Physical-phone microphone acceptance testing remains outstanding.

The public route was verified rejecting unauthenticated API/WebSocket requests and
accepting a signed session. A synthetic direction recording sent through public WSS
returned “过了学校后再向左转，不要在学校前面转。” through the real local models.

Model integration was verified with synthetic English recordings, including negation,
an allergy warning, and before/after directions. Both models occupied about 6.54 GiB.
A warm standalone sample took 0.215 s for ASR and 0.431 s for MT; those exclude endpointing,
phone transport, and household noise. Browser validation additionally exercised an injected
speech MediaStream through the actual AudioWorklet, WebSocket, VAD, and model pipeline.
One synthetic direction sample settled about 1.44 seconds after speech ended, including
endpointing. This is not a physical-phone or household-acoustics validation. The launcher
was also verified starting both services from stopped processes using installed weights.

The translation artifact is `mlx-community/Hy-MT2-7B-4bit`, downloaded at revision
`9b7204bdb161490a8ce49ce607c1310cc3fd03ad`. The installed environment is oMLX 0.6.4,
mlx-lm 0.31.3, and mlx-audio 0.4.6. The initial review's oMLX endpoint uncertainty was
resolved by the dedicated service; Splash on port 11236 was left unchanged.

## Runner clarification from discussion

The user confirmed that **oMLX is available on the `mitori` runner to serve the models**.
Use it as the intended model-serving layer rather than implementing the spec's in-process
`mlx_lm.generate()` MT hosting. Preserve the existing working ASR integration until oMLX's
ASR support is confirmed; do not assume a chat endpoint accepts audio.

Initial local inspection found `/Users/leo/.omlx/bin/omlx-cluster-python`, but no running
oMLX process or listener was identified. The service at port 11236 identifies itself as
Splash and advertises Qwen3.8, not the specified translation models. This does not establish
oMLX's endpoint or model inventory. Confirm those before implementation, without starting
or reconfiguring a shared model service as part of this document review.

This changes the process diagram, MT interface, model residency/cache assumptions, and GPU
scheduling analysis in §3–§6. Treat the original spec's process-specific advice as conditional
on its original deployment, not as the implementation contract for this runner.

The user also confirmed that **Qwen3-ASR-1.7B is acceptable for English**. Keep it as the
English default; choosing a replacement English recognizer is not a prerequisite. This
acceptance does not establish Chinese, code-switching, or incremental streaming performance.

## Listening-device clarification from discussion

The user clarified that **father's phone provides the microphone while other people talk;
he reads the translations on that phone**. The primary first flow is therefore continuous
English → Chinese listening on a single device. Other people need no app or mic handoff.
This supersedes the original per-speaker device interaction for Phase 1; reverse translation
from father's speech remains outside this clarified first flow, rather than being removed
from the longer-term bilingual goal.

The phone owner's reading language and the incoming speech language must be separate:
Chinese UI/subtitles, English ASR hint. Do not label every utterance as father's speech
because his device captured it. Individual speaker identification is not required for
the first version; simultaneous overlapping speech remains an accuracy limitation.

Prioritize an actual phone-at-the-table recording over near-mic voice-input benchmarks.
Evaluate distant and quiet voices, several people taking turns, room noise, and overlap.
Define how father's Chinese speech is handled; do not assume forcing an English hint
will reliably ignore it. A simple pause control is useful while that behavior is evaluated.

## Home-first delivery clarification

The user confirmed that the first milestone is **working at home**. Father's phone connects
over the home network to the application and model services on `mitori`. Trusted HTTPS
and WSS remain necessary for browser microphone access; plain HTTP to a LAN IP is not
the phone deployment path.

Outside use is a later phase: expose the application through a tunnel while keeping
inference on the home server. Defer tunnel provisioning and remote-access decisions until
the home experience works. Keep model APIs behind the application rather than exposing
them directly to the phone. Later validation must cover variable uplink bandwidth,
connection loss, and remote access control.

## Assessment

The household use case, local processing, text-only output, explicit language selection,
and reuse of the existing ASR service give this project a useful, bounded starting point.
Phase 1 is the right first implementation. The full hybrid pipeline needs a more precise
timing and state contract before implementation.

## Resolve before implementing the pipeline

### 1. Early drafts depend on early ASR output (§3, §5.7, §6)

The spec says Qwen's first text may arrive only at a pause or the approximately five-second
chunk boundary. That does not support the stated 0.4–1.1 seconds from speech onset to a
translated draft. A faster translation model cannot recover time spent waiting for a
transcript. Two passes through the same batch-like recognizer also do not by themselves
guarantee a quality improvement; compare their actual audio windows and outputs.

Proposal: keep the chosen hybrid as the intended later design, but make its early-text
promise conditional on a measured pass-1 transcript arrival time. First measure batch-only
conversation quality. Then compare a genuinely incremental pass 1 against the current
recognizer before adding draft scheduling.

### 2. The latency budget omits endpointing time (§6)

Using the table's own values, physical speech end to final rendering is approximately:

- endpointing: 500–1,200 ms;
- batch ASR: 60–250 ms;
- quality MT: 400–900 ms;
- rendering: up to 20 ms.

That is about 0.96–2.37 seconds before queueing, network variation, or merge waiting,
rather than the claimed 0.6–1.3 seconds. The separately recommended 0.8–1.2 second pause
threshold raises the lower end further.

Proposal: distinguish speech end, endpoint decision, first translation, and frozen final
in instrumentation. Treat all current timings as hypotheses. Discuss whether roughly
two seconds to a readable quality subtitle is acceptable before optimizing for one second.

### 3. Endpoint ownership and maximum duration need one contract (§5.4, §5.7)

The app is instructed both to use the ASR service's internal endpointing and to control its
own thresholds. Opening a realtime socket per application segment does not necessarily
disable that service's internal VAD. The deployed service's capabilities need inspection.

Merging every forced cut while speech continues also removes the latency and memory bound
that the cut was intended to provide. Punctuation inferred from a fragment is not a
reliable signal that a spoken turn is complete.

Proposal: make the app the authority for Phase 1 utterance boundaries and call batch ASR
with those exact samples. Define separate maximum audio-window and maximum merge-wait
bounds, plus behavior for a long monologue. Later streaming output supplies tentative text
without independently defining the final utterance boundary.

### 4. Revision rules conflict (§5.2, §5.5)

“Only the last block may change,” “final is frozen,” and “two provisional blocks collapse
into one” cannot all hold if a newer block is already visible. The protocol supplies an
ID but no revision, merge replacement, ordering, or failure event. Late drafts could
overwrite quality output without an explicit client acceptance rule.

Proposal: keep exactly one mutable utterance at the bottom. Resolve merging before
publishing its final and before opening another visible mutable utterance. Define monotonic
revisions and allowed state transitions; discard stale drafts. A terminal error must
replace an unsuccessful draft. Reconnect needs a session snapshot or replay contract.

### 5. One listening phone replaces per-speaker microphone arbitration (§5.3, §7.3)

With father's phone capturing surrounding speakers, the first version does not need
per-person microphone ownership or handoff. Keep a single listening session, an obvious
listening/paused/disconnected state, and bounded reconnect behavior. The language tag
describes the expected input speech, not the phone owner.

If multiple capture devices are introduced later, a broadcast alone will not enforce
ownership: reject audio from stale connections and prevent an old reconnecting owner
from taking capture back without a fresh grant. Defer that arbitration until needed.

### 6. Queueing does not guarantee global GPU serialization (§3, §5.3)

In the original deployment, one app worker cannot serialize an independent realtime ASR
socket or other clients of the existing ASR service with in-process MT. With oMLX serving
MT, inspect its scheduling and residency behavior and whether ASR shares that scheduler.
An app queue still does not control unrelated service clients. Also, an ordinary FIFO queue
does not implement the stated quality-before-draft priority.

Proposal: Phase 1 awaits batch ASR and quality MT sequentially. For the hybrid, explicitly
schedule quality work ahead of coalesced drafts, cap pending audio/work, and define an
overload response. Use the confirmed oMLX API for MT. Measure contention with other runner workloads rather
than assuming either safe concurrency or a blanket prohibition on concurrent GPU work.

## Add to the first working slice

- **Audio contract:** actual browser input sample rate, explicit resampling to 16 kHz,
  mono PCM16 little-endian framing, and bounded buffering/backpressure. Requesting a
  sample rate does not establish that every browser supplies it.
- **Readability:** large high-contrast final subtitles, recent history, and clear live-mic
  status belong in Phase 1. They are necessary to judge the product with its intended reader.
  Grey drafts must still meet a readable contrast target; italic styling alone is weak for Chinese.
- **Failures:** define ASR unavailable, MT timeout, disconnect during speech, silence-only
  input, and backlog behavior. Blocking model generation must not block the WebSocket event loop.
- **Local access and privacy:** decide who may join, take the mic, or read captions. Default
  to no saved audio/transcripts; make evaluation recording explicit, with retention and deletion.
  Keep certificates, keys, recordings, and model weights outside tracked files.
- **Device behavior:** test real iOS foreground/background and wake-lock behavior. A wake
  lock is best effort. Idle capture needs a defined wake path if upstream ASR streaming stops.
  Keeping the reader's screen awake matters even when that device is not capturing.
- **Host setup:** do not disable the Mac's password requirement. Establish supported power
  and lid behavior separately from screen locking; verify the actual launcher configuration.

## Evidence to collect before treating claims as guarantees

Pin the deployed mlx-audio version and inspect its actual request fields, realtime framing,
VAD controls, and model support. Pin concrete MLX-compatible MT artifacts, tokenizer/chat
templates, and licenses. FP8 upstream weights are not automatically equivalent to MLX
quantization or supported loading formats.

The landscape's categorical claims, vendor benchmark rankings, cache speedups, memory
estimates, and assertions about mixed-language handling remain evidence to verify. They
are not required to establish whether this family's first working slice is useful.

Daily English voice-input use is encouraging but does not establish performance under
continuous, far-field, noisy, or code-switched capture. Evaluate those changes, Chinese
speech, and both translation directions on a small household sample. Reference-free MT
scores should supplement human checks of meaning, negation, names, and omissions.

## Suggested discussion order

1. How should listening behave when father replies in Chinese: pause manually, or handle
   mixed input automatically after evaluation?
2. Is approximately two seconds after a pause acceptable for the first useful version?
3. Can the initial experience use quality subtitles only while the hybrid is measured?
4. Where will father's phone sit, and how far will the other speakers be from it?

After those answers, revise the short implementation contract and build Phase 1. Keep
the original spec as the source of product intent rather than implementing every later
optimization at once.
