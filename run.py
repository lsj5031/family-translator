"""Home launcher with optional HTTPS setup and sleep prevention."""

import argparse
import hashlib
import html
import ipaddress
import os
import plistlib
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
from dotenv import load_dotenv


ROOT = Path(__file__).resolve().parent
CERTS = ROOT / "certs"


def home_ip():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as connection:
        try:
            connection.connect(("192.0.2.1", 9))  # Route lookup only; sends no packet.
            return connection.getsockname()[0]
        except OSError:
            return "127.0.0.1"


def certificates(address: str):
    openssl = shutil.which("openssl")
    if not openssl:
        raise SystemExit("OpenSSL is required for the local HTTPS certificate.")
    ipaddress.ip_address(address)
    CERTS.mkdir(mode=0o700, exist_ok=True)

    def run(*args):
        subprocess.run([openssl, *args], cwd=CERTS, check=True, capture_output=True)

    if not (CERTS / "root.pem").exists():
        run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "3650",
            "-keyout", "root-key.pem", "-out", "root.pem", "-subj", "/CN=Family Translator Home CA",
            "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    marker = CERTS / "address.txt"
    expired = subprocess.run([openssl, "x509", "-in", str(CERTS / "server.pem"), "-checkend", "86400", "-noout"], capture_output=True).returncode != 0
    if not marker.exists() or marker.read_text() != address or expired:
        run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server-key.pem", "-out", "server.csr",
            "-subj", "/CN=Family Translator")
        extensions = CERTS / "server.ext"
        extensions.write_text(f"subjectAltName=IP:{address},IP:127.0.0.1,DNS:localhost,DNS:{socket.gethostname()}\n"
                              "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n")
        run("x509", "-req", "-in", "server.csr", "-CA", "root.pem", "-CAkey", "root-key.pem",
            "-CAcreateserial", "-out", "server.pem", "-days", "365", "-extfile", "server.ext")
        marker.write_text(address)
    for name in ("root-key.pem", "server-key.pem"):
        (CERTS / name).chmod(0o600)
    run("x509", "-in", "root.pem", "-outform", "DER", "-out", "family-translator.cer")
    der = (CERTS / "family-translator.cer").read_bytes()
    identifier = "local.family-translator." + hashlib.sha256(der).hexdigest()[:16]
    profile = {
        "PayloadType": "Configuration", "PayloadVersion": 1,
        "PayloadIdentifier": identifier, "PayloadUUID": str(uuid.uuid4()),
        "PayloadDisplayName": "Family Translator 家庭字幕",
        "PayloadDescription": "Trust this home server for secure microphone access. Only install on your own home network.",
        "PayloadContent": [{"PayloadType": "com.apple.security.root", "PayloadVersion": 1,
                            "PayloadIdentifier": identifier + ".root", "PayloadUUID": str(uuid.uuid4()),
                            "PayloadDisplayName": "Family Translator Home CA", "PayloadContent": der}],
    }
    return der, plistlib.dumps(profile)


def main():
    load_dotenv(ROOT / ".env")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ip", default=os.getenv("HOME_IP") or home_ip())
    parser.add_argument("--host", default="0.0.0.0", help="Use 127.0.0.1 when exposing through OpenTunnel")
    parser.add_argument("--no-models", action="store_true", help="Use already-managed model services")
    parser.add_argument("--https", action="store_true", help="Enable HTTPS and the phone certificate setup page")
    parser.add_argument("--port", type=int)
    parser.add_argument("--setup-port", type=int, default=8080)
    args = parser.parse_args()
    port = args.port or (8443 if args.https else 8080)
    app_url = f"{'https' if args.https else 'http'}://{args.ip}:{port}"
    if args.https:
        der, profile = certificates(args.ip)
        fingerprint = ":".join(f"{byte:02X}" for byte in hashlib.sha256(der).digest())

    model_process = None
    default_url = "http://127.0.0.1:11240/v1"
    asr_url = os.getenv("ASR_BASE_URL", default_url).rstrip("/")
    mt_url = os.getenv("MT_BASE_URL", asr_url).rstrip("/")
    if not args.no_models and asr_url == mt_url == default_url:
        model_process = subprocess.Popen([str(ROOT / "scripts" / "run-models.sh")], cwd=ROOT)
        try:
            with httpx.Client(trust_env=False, timeout=2) as client:
                for _ in range(300):
                    try:
                        response = client.get(default_url + "/models")
                        response.raise_for_status()
                        available = {entry["id"] for entry in response.json()["data"]}
                        if {os.getenv("ASR_MODEL", "Qwen3-ASR-1.7B-8bit"), os.getenv("MT_MODEL", "Hy-MT2-7B-4bit")} <= available:
                            break
                    except (httpx.HTTPError, ValueError, KeyError, TypeError):
                        pass
                    if model_process.poll() is not None:
                        raise RuntimeError("Local models did not start. See the model service output above.")
                    time.sleep(1)
                else:
                    raise RuntimeError("Timed out starting local models.")
        except BaseException:
            if model_process.poll() is None:
                model_process.terminate()
                model_process.wait()
            raise

    class Setup(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/family-translator.mobileconfig":
                body, content_type = profile, "application/x-apple-aspen-config"
            elif self.path == "/family-translator.cer":
                body, content_type = der, "application/x-x509-ca-cert"
            elif self.path == "/":
                body = f"""<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>家庭字幕 · 手机设置</title>
<style>body{{font:20px/1.7 system-ui;max-width:650px;margin:40px auto;padding:0 24px;background:#f5f2ea;color:#182c28}}a{{color:#075e4e}}li{{margin:20px 0}}code{{overflow-wrap:anywhere;font-size:13px}}</style>
<h1>家庭字幕 · 手机设置</h1><p>首次使用时设置一次。手机和 Mac 请连接同一个家庭 Wi-Fi。</p>
<p>请只在自己的家庭网络安装此证书。它允许手机信任这台家庭服务器；请与 Mac 上显示的 SHA-256 指纹核对。</p>
<ol><li>在 iPhone 的 Safari 打开本页，<a href="/family-translator.mobileconfig">下载家庭服务器证书</a>。</li>
<li>打开「设置」→「已下载描述文件」（或「通用」→「VPN 与设备管理」），安装「Family Translator 家庭字幕」。</li>
<li>打开「设置」→「通用」→「关于本机」→「证书信任设置」，开启「Family Translator Home CA」的完全信任。</li>
<li><a href="{html.escape(app_url)}">打开家庭字幕</a>，点击「开始聆听」并允许麦克风。请保持页面在前台。</li></ol>
<p>Android：<a href="/family-translator.cer">下载 CA 证书</a>，在系统安全设置中将其安装为 CA 证书，然后打开字幕。不同手机菜单可能不同。</p>
<p>证书 SHA-256：<br><code>{fingerprint}</code></p>
<p>停止使用后可在手机设置中删除此描述文件／CA 证书。此设置页不接收音频；音频只通过 HTTPS 发送。</p></html>""".encode()
                content_type = "text/html; charset=utf-8"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

    setup = None
    if args.https:
        setup = ThreadingHTTPServer(("0.0.0.0", args.setup_port), Setup)
        threading.Thread(target=setup.serve_forever, daemon=True).start()
        print(f"Phone setup on home Wi-Fi: http://{args.ip}:{args.setup_port}", flush=True)
        print(f"CA SHA-256: {fingerprint}", flush=True)
    else:
        print(f"Microphone development on this Mac: http://localhost:{port}", flush=True)
        print("Phone LAN HTTP can display subtitles; browser microphone access requires HTTPS later.", flush=True)
    print(f"Translator: {app_url}", flush=True)
    if os.getenv("ACCESS_CODE"):
        print("Family access-code protection enabled. Use the public HTTPS link to sign in.", flush=True)
    else:
        print("No access code configured: home network only. Do not expose this listener publicly.", flush=True)
    command = [sys.executable, "-m", "uvicorn", "server.app:app", "--host", args.host,
               "--port", str(port), "--ws-max-size", "65536"]
    if args.https:
        command.extend(["--ssl-certfile", str(CERTS / "server.pem"), "--ssl-keyfile", str(CERTS / "server-key.pem")])
    process = subprocess.Popen(command, cwd=ROOT)
    caffeinate = subprocess.Popen(["caffeinate", "-i", "-w", str(process.pid)]) if shutil.which("caffeinate") else None

    def stop(*_):
        if process.poll() is None:
            process.terminate()

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        return process.wait()
    finally:
        if setup:
            setup.shutdown()
        if caffeinate and caffeinate.poll() is None:
            caffeinate.terminate()
        if model_process and model_process.poll() is None:
            model_process.terminate()
            model_process.wait()


if __name__ == "__main__":
    raise SystemExit(main())
