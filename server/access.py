"""Shared family access code and signed, expiring browser sessions."""

import hashlib
import hmac
import os
import secrets
import time
from collections import deque


COOKIE = "family_session"
SESSION_SECONDS = 7 * 24 * 60 * 60


class Access:
    def __init__(self):
        self.code = os.getenv("ACCESS_CODE", "")
        self.secret = os.getenv("SESSION_SECRET", "")
        if not self.code and os.getenv("ALLOW_UNAUTHENTICATED_LOCAL") != "1":
            raise RuntimeError("Set ACCESS_CODE and SESSION_SECRET in .env before starting the app.")
        if self.code and (len(self.code) < 8 or len(self.secret) < 32):
            raise RuntimeError("ACCESS_CODE needs at least 8 characters and SESSION_SECRET at least 32.")
        self.failures = deque()

    def authenticated(self, cookies) -> bool:
        if not self.code:
            return True
        token = cookies.get(COOKIE, "")
        try:
            expiry, nonce, signature = token.split(".")
            payload = f"{expiry}.{nonce}"
            expected = hmac.new(self.secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
            return int(expiry) > time.time() and hmac.compare_digest(signature, expected)
        except (ValueError, TypeError):
            return False

    def login(self, candidate: str) -> str:
        now = time.monotonic()
        while self.failures and now - self.failures[0] >= 60:
            self.failures.popleft()
        # The tunnel presents a loopback peer, so do not trust IP headers for rate limiting.
        if len(self.failures) >= 8:
            return "rate"
        if not hmac.compare_digest(candidate.encode(), self.code.encode()):
            self.failures.append(now)
            return "incorrect"
        return "ok"

    def token(self):
        payload = f"{int(time.time()) + SESSION_SECONDS}.{secrets.token_hex(16)}"
        signature = hmac.new(self.secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
        return f"{payload}.{signature}"
