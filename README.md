# Family Translator

English conversation → large Chinese subtitles, processed locally on Apple Silicon.
Father uses one phone to listen to people nearby and read their words in Chinese.
Other speakers need no app or microphone controls.

## Demo

A recording of the real interface: the meter follows the microphone, and each
Chinese line settles shortly after the English speaker pauses. The speech is
synthesized and the subtitles are scripted for the recording, so it shows the
interaction rather than recognition or translation accuracy.

<img src="docs/demo.gif" alt="Animated demo: Chinese subtitles appear one by one as English is spoken, then the English original is switched on and the text is enlarged" width="320" />

[Full-quality MP4 with the source audio](docs/demo.mp4) — 18 seconds.

## Screenshots

These screenshots show synthetic test speech. They do not establish physical-phone
or household recognition and translation accuracy.

### Default

<img src="docs/screenshots/phone-default.png" alt="Phone view before listening, showing the empty transcript and the start button" width="320" />

### Listening

<img src="docs/screenshots/phone-listening.png" alt="Phone view while listening" width="320" />

### Live draft

<img src="docs/screenshots/phone-draft.png" alt="Real-model Chinese draft arriving while synthetic speech continues, with the possible-correction badge and microphone meter" width="320" />

### Subtitle history

<img src="docs/screenshots/phone-history.png" alt="Phone view with subtitle history" width="320" />

### Large text

<img src="docs/screenshots/phone-large-text.png" alt="Phone view with larger subtitle text" width="320" />

### Sign in

<img src="docs/screenshots/public-login.png" alt="Family access-code sign-in page" width="320" />

## Run on mitori

Requires `uv`, Python 3.12, and the existing oMLX environment on this runner. From this directory:

```sh
./run.sh --host 127.0.0.1
```

The launcher starts or reuses the dedicated model service, starts the app on **port 8080**,
and prevents idle sleep while the app runs. Keep the Mac awake, its lid open, and preferably
connected to power. Stop the launcher with Ctrl-C. It stops model services it started,
but leaves a pre-existing service alone. It does not install an autostart agent.

Phone access uses **OpenTunnel HTTPS**, so no certificate installation is needed. The app
and model endpoints stay on loopback. The Mac must stay running and connected to the internet.

Before first startup, copy `.env.example` to `.env` and set `ACCESS_CODE` (at least 8 characters;
a random numeric code is easy to enter on a phone) and a separate random `SESSION_SECRET`
(at least 32 characters). Keep `.env` private. The current mitori installation is configured.
Startup refuses missing access settings unless `ALLOW_UNAUTHENTICATED_LOCAL=1` is explicitly
set for isolated development. Never use that override with a tunnel.

Use `./run.sh --port 8081` to change the
application port, or `./run.sh --no-models` with externally managed endpoints. The model
service can also be started independently with `./scripts/run-models.sh`.

## Share with a phone

With the protected app running on port 8080:

```sh
# One-time prerequisite if not installed:
npm install -g opentunnel
./scripts/share.sh
opentunnel --profile family-translator status
```

Open the HTTPS route printed by OpenTunnel in Safari or Chrome, then enter the family
access code. The browser remembers sign-in for seven days. Share the URL and code privately.
The helper refuses to share a listener without access-code protection. OpenTunnel runs
in the background and registers to start at login; the app launcher must also remain running.
To stop public sharing and remove that registration:

```sh
opentunnel --profile family-translator down
```

To rotate access, change both secrets in `.env` and restart the app. Existing sessions
are invalidated. The tunnel carries encrypted traffic; inference runs on this Mac.

## Use

1. Open the HTTPS link and enter the family access code, then press **开始听英语** and allow microphone access.
2. Place the microphone near the people speaking. Leave the page in the foreground.
3. Read the Chinese subtitle as speech continues. **实时字幕 · 可能修正** marks a draft
   that can change as more speech arrives; a pause settles it. Enable
   **显示英文原文** to check recognition, or adjust the text size.
4. Press **暂停聆听** to stop, including when father replies in Chinese.

Going to the background, locking the screen, a system audio interruption, or losing the
connection stops capture. After reconnecting, explicitly press start again. Screen wake lock
is best effort. Only one device may capture at a time; other pages can read the subtitles.

## Models and pipeline

The dedicated **oMLX service at `127.0.0.1:11235`** hosts both:

| Stage | Model |
| --- | --- |
| English recognition | `mlx-community/Qwen3-ASR-1.7B-8bit` (alias `asr`) |
| English → Simplified Chinese | `mlx-community/Hy-MT2-7B-4bit` |

Verified installed runtime: oMLX 0.6.4, mlx-lm 0.31.3, mlx-audio 0.4.6. The model launcher
defaults to this runner's existing Python environment; set `OMLX_PYTHON` in the shell to
use another compatible installation. Models and isolated oMLX settings live under
`~/.local/share/family-translator` (`FAMILY_MODEL_HOME` overrides it). Initial installation
downloads missing weights from Hugging Face; complete installations restart offline.
The existing ASR weights are reused through a symlink when available. Loaded model memory
was approximately 6.54 GiB, with a 10 GiB oMLX guard. The existing Splash service is separate.

The browser resamples actual device audio to 16 kHz mono PCM16LE. During speech, the app
first submits a growing-audio snapshot after about 2 seconds, then every 1.5 seconds.
ASR and quality MT run sequentially using the same models for drafts and finals. A
600 ms silence threshold or the 15-second maximum segment triggers a final pass.
Translation uses at most six recent successful final turns as context.

Only the newest pending draft is retained; finals take priority over pending drafts.
One model job runs at a time. Already-running work is allowed to finish, but its draft
is suppressed if a final was requested meanwhile. Stable utterance IDs, sequence numbers,
and revisions replace a draft in place, keep older finals in order, and prevent stale
drafts from overwriting final text. Queueing and socket buffers remain bounded.

In one paced, 16.36-second synthetic speech comparison through local WebSockets and
the real models, the first Chinese subtitle changed from **16.73 seconds to 2.53 seconds**
after speech began. Eight draft updates arrived before finalization. These are warm
local measurements, not a physical-phone, tunnel, household-noise, or accuracy guarantee.
A separate browser run through the actual AudioWorklet displayed its first draft at
2.73 seconds, with the microphone still capturing and no repeated reveal animation.

The separate small-model hybrid draft tier remains a later measured enhancement. The quality
model currently uses 4-bit weights, rather than the original spec's 8-bit suggestion. Chinese input,
code-switching, distant voices, and overlapping speakers still need household evaluation.
Speaker identity is not inferred from the phone owner.

## Alternative: home certificate setup

OpenTunnel is the current phone deployment path. This optional alternative requires
manually trusting a home certificate on each phone:

```sh
./run.sh --https
```

This serves the app on **8443** and an initial setup page on **8080**. On the same home
Wi-Fi, visit `http://<Mac LAN IP>:8080` in Safari and follow the Chinese instructions to
install the generated home CA profile and enable its full trust. Compare its SHA-256
fingerprint with the launcher's output. Then open `https://<Mac LAN IP>:8443` and allow
the microphone. No trust store is changed automatically on the Mac or phone.

The launcher keeps private keys under ignored `certs/`. Remove the CA profile from the
phone when no longer needed. `--ip <LAN IP>` selects the certificate address if automatic
detection picks the wrong interface. Reserve the Mac's DHCP address for a stable bookmark.

## Privacy and limits

Audio is buffered in memory only. The app keeps 30 recent results in memory for reconnects;
each browser displays at most 20. Restarting the app clears that history. It does not save
conversation recordings or transcripts to disk. oMLX disk prompt caching is disabled for
this dedicated service. Generated synthetic test evidence is separate from live use.

Anyone with the family access code can read recent captions and request capture. Invalid
sign-in attempts are limited globally because the tunnel presents a loopback peer. Keep
the access code private and use the sign-out button on shared devices. Do not expose the
model ports or forward the application port directly. Variable mobile-network performance
and physical-phone microphone behavior still need household testing.
ASR/MT can make mistakes; verify names, negation, and consequential statements by asking.

## Development and checks

```sh
uv sync --python 3.12
uv run pytest -q
node --check web/app.js
node --check web/pcm-worklet.js
```

Tests cover audio framing through WebSocket capture, subtitle history/reconnects, capture
ownership, service failures/recovery, translation response validation, model readiness,
access-code/session enforcement, draft revisions, final priority, and empty/failing results.
Synthetic English audio has also been exercised against the actual local models and
through the browser AudioWorklet pipeline. This does not establish real iPhone or household
acoustic performance. Model/version details and design findings are in [REVIEW.md](REVIEW.md);
the [original SPEC.md](SPEC.md) is preserved unchanged.
