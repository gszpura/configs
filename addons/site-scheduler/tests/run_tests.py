#!/usr/bin/env python3
"""Run the extension's JavaScript logic tests inside real Firefox.

Uses only Python's standard library plus geckodriver. No Node, npm or
third-party Python packages are involved.
"""

from __future__ import annotations

import functools
import http.server
import json
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


class BrowserServer:
    def __init__(self):
        handler = functools.partial(QuietHandler, directory=str(ROOT))
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    @property
    def port(self) -> int:
        return self.httpd.server_address[1]

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.httpd.shutdown()
        self.httpd.server_close()


class WebDriver:
    def __init__(self, port: int):
        self.base = f"http://127.0.0.1:{port}"

    def request(self, method: str, path: str, payload=None, timeout: int = 90):
        data = None if payload is None else json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            self.base + path,
            data=data,
            method=method,
            headers={"Content-Type": "application/json; charset=utf-8"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as response:
                body = response.read().decode("utf-8")
                return json.loads(body) if body else None
        except urllib.error.HTTPError as error:
            body = error.read().decode("utf-8", "replace")
            raise RuntimeError(f"WebDriver {method} {path} -> HTTP {error.code}: {body}") from error

    def wait_until_ready(self, timeout: float = 15) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                self.request("GET", "/status", timeout=2)
                return
            except Exception:
                time.sleep(0.15)
        raise RuntimeError("geckodriver did not become ready")


def run() -> int:
    if not shutil.which("geckodriver"):
        print(
            "SKIP: geckodriver is not installed; cannot run the in-browser tests.\n"
            "Install geckodriver and re-run tests/run_tests.py.",
            file=sys.stderr,
        )
        return 2

    port = free_port()
    gecko_log = ROOT / "tests" / ".geckodriver.log"
    gecko_log.unlink(missing_ok=True)
    geckodriver = subprocess.Popen(
        ["geckodriver", "--port", str(port), "--log", "info"],
        stdout=subprocess.DEVNULL,
        stderr=gecko_log.open("wb"),
    )

    driver = WebDriver(port)
    session_id = None
    exit_code = 1
    try:
        driver.wait_until_ready()

        with BrowserServer() as server:
            capabilities = {
                "capabilities": {
                    "alwaysMatch": {
                        "browserName": "firefox",
                        "acceptInsecureCerts": True,
                        "moz:firefoxOptions": {
                            "args": ["-headless"],
                            "prefs": {
                                "browser.shell.checkDefaultBrowser": False,
                                "browser.aboutwelcome.enabled": False,
                                "browser.startup.homepage_override.mstone": "ignore",
                                "datareporting.policy.dataSubmissionEnabled": False,
                                "toolkit.telemetry.reportingpolicy.firstRun": False,
                                "app.update.disabledForTesting": True,
                            },
                        },
                    }
                }
            }
            session = driver.request("POST", "/session", capabilities, timeout=120)
            value = session.get("value", {})
            session_id = value.get("sessionId") or session.get("sessionId")
            if not session_id:
                raise RuntimeError(f"Firefox session did not start: {session}")

            test_url = f"http://127.0.0.1:{server.port}/tests/browser-tests.html"
            driver.request("POST", f"/session/{session_id}/url", {"url": test_url}, timeout=30)

            result = None
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                response = driver.request(
                    "POST",
                    f"/session/{session_id}/execute/sync",
                    {
                        "script": """
                            const result = document.getElementById('result');
                            if (!result) {
                                return {done: false, text: document.body ? document.body.innerText : ''};
                            }
                            return {
                                done: result.dataset.done === 'true',
                                failed: result.dataset.failed || '',
                                text: result.textContent,
                            };
                        """,
                        "args": [],
                    },
                    timeout=20,
                )
                result = response.get("value") or {}
                if result.get("done"):
                    break
                time.sleep(0.2)

            if not result or not result.get("done"):
                print("Browser tests did not finish in time.", file=sys.stderr)
                if result:
                    print(result.get("text", ""), file=sys.stderr)
            else:
                try:
                    summary = json.loads(result.get("text", ""))
                except json.JSONDecodeError:
                    print("Browser test runner failed before producing a summary:", file=sys.stderr)
                    print(result.get("text", ""), file=sys.stderr)
                else:
                    print(
                        f"In-browser logic tests: {summary.get('passed', 0)} passed, "
                        f"{summary.get('failed', 0)} failed (of {summary.get('total', 0)})"
                    )
                    for failure in summary.get("failures", []):
                        print(f"  FAIL {failure.get('name')}: {failure.get('error')}")
                    exit_code = 0 if summary.get("failed", 1) == 0 else 1
    except Exception as error:
        print(f"Test run failed: {error}", file=sys.stderr)
        exit_code = 1
    finally:
        if session_id:
            try:
                driver.request("DELETE", f"/session/{session_id}", timeout=15)
            except Exception:
                pass
        geckodriver.terminate()
        try:
            geckodriver.wait(timeout=8)
        except subprocess.TimeoutExpired:
            geckodriver.kill()
        # Keep the log only when something went wrong.
        if exit_code == 0:
            gecko_log.unlink(missing_ok=True)
        else:
            print(f"geckodriver log: {gecko_log}", file=sys.stderr)

    return exit_code


if __name__ == "__main__":
    raise SystemExit(run())
