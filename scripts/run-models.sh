#!/bin/bash
# Dedicated local oMLX. Run in the foreground; inference never uses a hosted API.
set -euo pipefail
ROOT="$(dirname "$(dirname "$(realpath "$0")")")"
OMLX_PYTHON="${OMLX_PYTHON:-/Users/leo/Playground/omlx-tuning-2026-09-08/mtplx-trial/ornith-migration/.venv-omlx/bin/python}"
export FAMILY_MODEL_HOME="${FAMILY_MODEL_HOME:-$HOME/.local/share/family-translator}"
export FAMILY_MODEL_CONFIG="$ROOT/scripts/model-serving.json"
if [[ ! -x "$OMLX_PYTHON" ]]; then
    echo "Set OMLX_PYTHON to a Python environment with omlx 0.6.4, mlx-lm 0.31.3 and mlx-audio 0.4.6." >&2
    exit 1
fi
exec "$OMLX_PYTHON" - <<'PY'
import json
import os
import socket
import urllib.request
from pathlib import Path

from huggingface_hub import snapshot_download
from omlx.settings import GlobalSettings

config = json.loads(Path(os.environ["FAMILY_MODEL_CONFIG"]).read_text())
home = Path(os.environ["FAMILY_MODEL_HOME"]).expanduser().resolve()
models = home / "models"
state = home / "omlx"
host, port = config["host"], config["port"]
try:
    connection = socket.create_connection((host, port), timeout=2)
except OSError:
    pass
else:
    connection.close()
    try:
        with urllib.request.urlopen(f"http://{host}:{port}/v1/models", timeout=3) as response:
            available = {entry["id"] for entry in json.load(response)["data"]}
        expected = {config.get("aliases", {}).get(name, name) for name in config["models"]}
        if expected <= available:
            print(f"Model service already available at http://{host}:{port}/v1", flush=True)
            raise SystemExit(0)
    except (OSError, ValueError, KeyError):
        pass
    raise SystemExit(f"Port {port} is occupied by another service; refusing to replace it.")

models.mkdir(parents=True, exist_ok=True)
for name, repo in config["models"].items():
    target = models / name
    # Reuse the accepted existing ASR weights on mitori without duplicating them.
    existing_asr = Path("/Users/leo/Playground/omlx-tuning-2026-09-08/mtplx-trial/ornith-migration/omlx-models/mlx-community/Qwen3-ASR-1.7B-8bit")
    if name == "Qwen3-ASR-1.7B-8bit" and not target.exists() and existing_asr.is_dir():
        target.symlink_to(existing_asr, target_is_directory=True)
    index = target / "model.safetensors.index.json"
    weights = (set(json.loads(index.read_text())["weight_map"].values())
               if index.is_file() else {"model.safetensors"})
    # Once installed, restart entirely offline; retry incomplete initial downloads.
    if not (target / "config.json").is_file() or not all((target / file).is_file() for file in weights):
        snapshot_download(repo_id=repo, local_dir=target)

# Separate settings and discovery root: do not expose or load the runner's other models.
settings = GlobalSettings(base_path=state)
settings.server.host = host
settings.server.port = port
settings.model.model_dirs = [str(models)]
settings.scheduler.max_concurrent_requests = 1
settings.memory.memory_guard_tier = "custom"
settings.memory.memory_guard_custom_ceiling_gb = config["memory_guard_gb"]
settings.cache.hot_cache_max_size = "0"
settings.save()
model_settings = {"Hy-MT2-7B-4bit": {"max_context_window": 8192, "enable_thinking": False}}
for name, alias in config.get("aliases", {}).items():
    model_settings.setdefault(name, {})["model_alias"] = alias
(state / "model_settings.json").write_text(json.dumps({
    "version": 1,
    "models": model_settings
}))
args = [os.sys.executable, "-m", "omlx.cli", "serve", "--base-path", str(state),
        "--model-dir", str(models), "--host", host, "--port", str(port),
        "--max-concurrent-requests", "1", "--memory-guard-gb", str(config["memory_guard_gb"]),
        "--no-hf-cache", "--no-cache"]
print("Starting dedicated oMLX:", " ".join(args), flush=True)
os.execv(os.sys.executable, args)
PY
