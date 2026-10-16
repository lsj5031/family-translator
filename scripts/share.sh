#!/bin/sh
# Expose only the protected app, using a dedicated OpenTunnel profile.
set -eu
if ! command -v opentunnel >/dev/null 2>&1; then
  echo "Install OpenTunnel first: npm install -g opentunnel" >&2
  exit 1
fi
status=$(curl --silent --show-error --max-time 5 --output /dev/null --write-out '%{http_code}' http://127.0.0.1:8080/api/status)
if [ "$status" != 401 ]; then
  echo "Refusing to share: the app must be running on port 8080 with access-code protection." >&2
  exit 1
fi
exec opentunnel --profile family-translator route add 127.0.0.1:8080
