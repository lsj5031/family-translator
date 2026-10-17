"""Application-owned segmentation of PCM16LE mono audio at 16 kHz."""

import math
import struct
from collections import deque

import webrtcvad


FRAME_BYTES = 640  # 20 ms at 16 kHz, 16 bits.


class Segmenter:
    def __init__(self, silence_ms: int = 600, max_ms: int = 15000):
        self.vad = webrtcvad.Vad(2)
        self.silence_frames = max(1, silence_ms // 20)
        self.max_frames = max_ms // 20
        self.pending = bytearray()
        self.preroll = deque(maxlen=10)
        self.frames: list[bytes] = []
        self.voiced = 0
        self.silent = 0
        self.next_draft = 100  # First snapshot at 2 s, then every 1.5 s of audio.

    def feed(self, pcm: bytes) -> list[tuple[str, bytes]]:
        self.pending.extend(pcm)
        segments = []
        while len(self.pending) >= FRAME_BYTES:
            frame = bytes(self.pending[:FRAME_BYTES])
            del self.pending[:FRAME_BYTES]
            samples = struct.unpack("<320h", frame)
            rms = math.sqrt(sum(sample * sample for sample in samples) / 320)
            speech = rms >= 180 and self.vad.is_speech(frame, 16000)
            if not self.frames:
                if not speech:
                    self.preroll.append(frame)
                    continue
                self.frames.extend(self.preroll)
                self.preroll.clear()
            self.frames.append(frame)
            self.voiced += int(speech)
            self.silent = 0 if speech else self.silent + 1
            if self.silent >= self.silence_frames or len(self.frames) >= self.max_frames:
                segment = self.flush()
                if segment:
                    segments.append(("final", segment))
            elif len(self.frames) >= self.next_draft and self.voiced >= 6:
                segments.append(("draft", b"".join(self.frames)))
                self.next_draft += 75
        return segments

    def flush(self) -> bytes | None:
        # Ignore clicks and brief non-speech bursts. Retain trailing silence for ASR.
        segment = b"".join(self.frames) if self.voiced >= 6 else None
        self.frames = []
        self.voiced = 0
        self.silent = 0
        self.next_draft = 100
        self.preroll.clear()
        return segment
