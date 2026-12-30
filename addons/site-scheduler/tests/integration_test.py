#!/usr/bin/env python3
"""End-to-end test in real Firefox: manager UI, DNR redirect, block page and
background tab handling. Optional --boundary also waits for a live schedule
boundary to verify alarm-driven redirects.

Uses only Python's standard library plus geckodriver and Firefox. The
extension is installed temporarily; nothing is written to a Firefox profile
outside the throwaway test profile. No Node or npm is involved.

Usage:
    python3 tests/integration_test.py [--boundary]
"""

from __future__ import annotations

import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from datetime import datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from run_tests import ROOT, WebDriver, free_port

ADDON_ID = "site-scheduler@greg.local"
TEST_DOMAIN = "youtube.test"


class TargetHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
        self.server.hits.append(self.path)
        body = (
            "<!doctype html><html><head><meta charset='utf-8'><title>ALLOWED TARGET</title></head>"
            "<body>"
            "<h1 id='allowed'>ALLOWED TARGET</h1>"
            # Minimal stand-ins for YouTube Shorts surfaces. The content
            # script sets data-ssb-hide-shorts on <html>; its stylesheet must
            # hide these while Always block Shorts is enabled.
            "<ytd-reel-shelf-renderer id='fake-shelf'><a href='/shorts/fake'>Shorts shelf</a></ytd-reel-shelf-renderer>"
            "<yt-tab-shape id='fake-tab' tab-identifier='shorts'><span>Shorts tab</span></yt-tab-shape>"
            "<yt-lockup-view-model id='fake-card'><a href='/shorts/fake-card'>Shorts card</a></yt-lockup-view-model>"
            "<div id='normal-content'>Normal content</div>"
            "</body></html>"
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


class TargetServer:
    """Serves the fake site at http://youtube.test:<port>/* and records requests."""

    def __init__(self):
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TargetHandler)
        self.httpd.hits = []
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    @property
    def port(self):
        return self.httpd.server_address[1]

    @property
    def hits(self):
        return self.httpd.hits

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.httpd.shutdown()
        self.httpd.server_close()


def build_test_xpi(directory: Path) -> Path:
    """Copy the extension, granting all host access up front so the automated
    test never has to interact with Firefox's native permission popup."""
    xpi = directory / "site-scheduler-test.xpi"
    manifest = json.loads((ROOT / "extension/manifest.json").read_text(encoding="utf-8"))
    manifest.pop("optional_host_permissions", None)
    manifest["host_permissions"] = ["*://*/*"]
    # The production content script is scoped to YouTube. The fake target
    # lives on youtube.test, so extend the test copy's matches to it as well.
    for content_script in manifest.get("content_scripts", []):
        matches = list(content_script.get("matches", []))
        for pattern in ("*://*.youtube.test/*", "*://music.youtube.test/*"):
            if pattern not in matches:
                matches.append(pattern)
        content_script["matches"] = matches

    with zipfile.ZipFile(xpi, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted((ROOT / "extension").rglob("*")):
            if not path.is_file():
                continue
            arcname = path.relative_to(ROOT / "extension").as_posix()
            data = json.dumps(manifest).encode("utf-8") if arcname == "manifest.json" else path.read_bytes()
            archive.writestr(arcname, data)
    return xpi


class ExtensionSession:
    def __init__(self, driver: WebDriver, session_id: str, origin: str):
        self.driver = driver
        self.session_id = session_id
        self.origin = origin

    def post(self, path: str, payload=None, timeout: int = 30):
        return self.driver.request("POST", f"/session/{self.session_id}{path}", payload, timeout=timeout)

    def get(self, path: str, timeout: int = 30):
        return self.driver.request("GET", f"/session/{self.session_id}{path}", timeout=timeout)

    def context(self, context: str):
        self.post("/moz/context", {"context": context})

    def js(self, script: str, args=None, timeout: int = 20):
        return self.post("/execute/sync", {"script": script, "args": args or []}, timeout=timeout).get("value")

    def js_async(self, script: str, args=None, timeout: int = 20):
        return self.post("/execute/async", {"script": script, "args": args or []}, timeout=timeout).get("value")

    def wait_js(self, script: str, args=None, timeout: float = 15, description: str = "condition"):
        # Execute-script does not return the value of a bare expression. Allow
        # short conditions such as "!!document.querySelector('#x')" here while
        # leaving multi-statement scripts with their own return untouched.
        probe = script if "return" in script else f"return ({script});"
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            try:
                last = self.js(probe, args)
                if last:
                    return last
            except RuntimeError:
                pass
            time.sleep(0.15)
        raise AssertionError(f"Timed out waiting for {description}; last value: {last!r}")

    def click(self, selector: str):
        element = self.post("/element", {"using": "css selector", "value": selector})
        key = "element-6066-11e4-a52e-4f735466cecf"
        self.post(f"/element/{element['value'][key]}/click", {})

    def set_value(self, selector: str, value: str):
        self.js(
            """
            const el = document.querySelector(arguments[0]);
            if (!el) throw new Error('Missing element ' + arguments[0]);
            el.value = arguments[1];
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return el.value;
            """,
            [selector, value],
        )

    def navigate(self, url: str):
        try:
            self.post("/url", {"url": url}, timeout=40)
        except RuntimeError as error:
            # Marionette can reject a navigation whose final URL is a
            # privileged redirect; the browser still completes it. Callers
            # immediately verify the resulting page, so remember but do not
            # fail here unless that verification also fails.
            print(f"  note: WebDriver navigation reported: {error}")
            time.sleep(0.5)

    def current_handle(self) -> str:
        return self.get("/window").get("value")

    def handles(self):
        return self.get("/window/handles").get("value")

    def switch(self, handle: str):
        self.post("/window", {"handle": handle})
        time.sleep(0.2)

    def open_tab(self, url: str) -> str:
        """Open a tab from browser chrome, which is allowed to load
        moz-extension: URLs; WebDriver content navigation is not."""
        before = set(self.handles())
        self.context("chrome")
        self.js_async(
            """
            const done = arguments[arguments.length - 1];
            const tab = gBrowser.addTab(arguments[0], {
              triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
            });
            gBrowser.selectedTab = tab;
            setTimeout(() => done(true), 900);
            """,
            [url],
        )
        self.context("content")
        new_handles = [handle for handle in self.handles() if handle not in before]
        if len(new_handles) != 1:
            raise AssertionError(f"Expected one new tab, got {new_handles}")
        self.switch(new_handles[0])
        return new_handles[0]

    def open_options_tab(self) -> str:
        handle = self.open_tab(f"{self.origin}/pages/options.html")
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            try:
                if self.js("return !!document.querySelector('#add-site');"):
                    return handle
            except RuntimeError:
                pass
            time.sleep(0.2)
        details = self.js(
            "return {href: location.href, title: document.title, ready: document.readyState, text: document.body ? document.body.innerText.slice(0, 300) : '', error: document.querySelector('#editor-error')?.textContent || '', hasAdd: !!document.querySelector('#add-site'), ids: [...document.querySelectorAll('[id]')].map(e => e.id).slice(0, 20)};"
        )
        raise AssertionError(f"Options page did not load: {details}; handle={handle}, handles={self.handles()}")

    def options_page_ready(self):
        self.wait_js(
            "!!document.querySelector('#add-site') && !document.querySelector('#editor').open",
            description="options page and closed editor",
        )


def text_of(session: ExtensionSession, selector: str) -> str:
    value = session.js(
        "const el = document.querySelector(arguments[0]); return el ? el.textContent.trim() : null;",
        [selector],
    )
    if value is None:
        raise AssertionError(f"Missing element {selector}")
    return value


def card_text(session: ExtensionSession, domain: str) -> str:
    value = session.js(
        """
        const card = [...document.querySelectorAll('.site-card')]
          .find(c => c.querySelector('.site-domain')?.textContent === arguments[0]);
        return card ? card.textContent.trim() : null;
        """,
        [domain],
    )
    if value is None:
        raise AssertionError(f"No site card for {domain}")
    return value


def popup_row_text(session: ExtensionSession, domain: str) -> str:
    value = session.js(
        """
        const row = [...document.querySelectorAll('.site-row')]
          .find(r => r.querySelector('.site-row-domain')?.textContent === arguments[0]);
        return row ? row.textContent.trim() : null;
        """,
        [domain],
    )
    if value is None:
        raise AssertionError(f"No popup row for {domain}")
    return value


def open_site_editor(session: ExtensionSession, domain: str):
    """Open the editor for a specific card (there may be several sites)."""
    session.js(
        """
        const card = [...document.querySelectorAll('.site-card')]
          .find(c => c.querySelector('.site-domain')?.textContent === arguments[0]);
        if (!card) throw new Error('No card for ' + arguments[0]);
        card.querySelector('.edit-button').click();
        return true;
        """,
        [domain],
    )
    session.wait_js("return document.querySelector('#editor').open;", description="editor to open")


def set_block_shorts(session: ExtensionSession, checked: bool):
    session.js(
        """
        const cb = document.querySelector('#block-shorts');
        cb.checked = arguments[0];
        cb.dispatchEvent(new Event('change', {bubbles: true}));
        return cb.checked;
        """,
        [checked],
    )


def wait_for_editor_result(session: ExtensionSession, timeout: float = 20):
    """Wait until Save closes the editor or reports an error in the dialog."""
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = session.js(
            """
            const error = document.querySelector('#editor-error');
            if (error && !error.hidden) return {error: error.textContent};
            if (!document.querySelector('#editor').open) return {closed: true};
            return null;
            """
        )
        if last:
            if "error" in last:
                raise AssertionError(f"Editor reported an error: {last['error']}")
            return
        time.sleep(0.15)
    raise AssertionError(f"Editor did not close after saving; last state: {last!r}")


def edit_schedule(
    session: ExtensionSession,
    domain: str,
    *,
    all_day: bool | None = None,
    allow_now_window=None,
    block_shorts: bool | None = None,
):
    """Open the editor for one site and save all-day, no windows, a short
    [startMinute, endMinute] window on every day, and/or the Shorts toggle."""
    open_site_editor(session, domain)
    if block_shorts is not None:
        set_block_shorts(session, block_shorts)

    if all_day is True:
        session.click("#add-window")
        session.js(
            """
            const card = document.querySelector('#windows .window-card');
            for (const cb of card.querySelectorAll('.day-chip input')) cb.click();
            const start = card.querySelector('[data-field="start"]');
            const end = card.querySelector('[data-field="end"]');
            start.value = '00:00'; start.dispatchEvent(new Event('input', {bubbles: true}));
            end.value = '00:00'; end.dispatchEvent(new Event('input', {bubbles: true}));
            return true;
            """
        )
    elif all_day is False:
        session.js(
            """
            for (const button of document.querySelectorAll('#windows [data-action="remove-window"]')) {
              button.click();
            }
            return document.querySelectorAll('#windows .window-card').length;
            """
        )
    elif allow_now_window is not None:
        start_minute, end_minute = allow_now_window
        session.click("#add-window")
        session.js(
            """
            const [startMinute, endMinute] = arguments[0];
            const hhmm = (m) => String(Math.floor((m % 1440) / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
            const card = document.querySelector('#windows .window-card');
            for (const cb of card.querySelectorAll('.day-chip input')) cb.click();
            const start = card.querySelector('[data-field="start"]');
            const end = card.querySelector('[data-field="end"]');
            start.value = hhmm(startMinute); start.dispatchEvent(new Event('input', {bubbles: true}));
            end.value = hhmm(endMinute); end.dispatchEvent(new Event('input', {bubbles: true}));
            return true;
            """,
            [[start_minute, end_minute]],
        )

    session.click("#save-site")
    wait_for_editor_result(session)


def run(boundary: bool) -> int:
    if not shutil.which("geckodriver"):
        print("SKIP: geckodriver is not installed.", file=sys.stderr)
        return 2

    work = Path(tempfile.mkdtemp(prefix=".integration-", dir=str(ROOT / "tests")))
    xpi = build_test_xpi(work)
    gecko_log = work / "geckodriver.log"
    geckodriver = None
    session = None

    try:
        with TargetServer() as target:
            gecko_port = free_port()
            env = dict(os.environ, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS="1")
            geckodriver = subprocess.Popen(
                ["geckodriver", "--port", str(gecko_port)],
                stdout=subprocess.DEVNULL,
                stderr=gecko_log.open("wb"),
                env=env,
            )
            driver = WebDriver(gecko_port)
            driver.wait_until_ready()

            capabilities = {
                "capabilities": {
                    "alwaysMatch": {
                        "browserName": "firefox",
                        "moz:firefoxOptions": {
                            "args": ["-headless"],
                            "prefs": {
                                "browser.aboutwelcome.enabled": False,
                                "browser.shell.checkDefaultBrowser": False,
                                "app.update.disabledForTesting": True,
                                "datareporting.policy.dataSubmissionEnabled": False,
                                "toolkit.telemetry.reportingpolicy.firstRun": False,
                                "dom.security.https_first": False,
                                "network.dns.localDomains": "youtube.test,music.youtube.test",
                            },
                        },
                    }
                }
            }
            created = driver.request("POST", "/session", capabilities, timeout=120)
            session_id = created["value"]["sessionId"]
            session = ExtensionSession(driver, session_id, "")
            session.post("/moz/addon/install", {"path": str(xpi), "temporary": True}, timeout=60)
            time.sleep(1.5)

            # Read the random moz-extension UUID Firefox assigned and use the
            # browser chrome to open the manager page (WebDriver deliberately
            # refuses to navigate to privileged URLs from web content).
            session.context("chrome")
            uuids = json.loads(
                session.js("return Services.prefs.getStringPref('extensions.webextensions.uuids', '{}');")
            )
            if ADDON_ID not in uuids:
                raise AssertionError("Temporary add-on was not registered in Firefox")
            session.origin = f"moz-extension://{uuids[ADDON_ID]}"
            session.context("content")

            print("1. Verifying the installed YouTube default, then adding a test site through the UI")
            options_handle = session.open_options_tab()
            session.wait_js(
                "return document.querySelectorAll('.site-card').length === 1 && !!document.querySelector('.site-domain');",
                description="fresh install to seed the YouTube schedule",
            )
            seed_card = card_text(session, "youtube.com")
            for expected in ("YouTube", "Mon–Sat, 16:00–18:00", "Shorts are always blocked"):
                if expected not in seed_card:
                    raise AssertionError(f"Seeded YouTube card is missing {expected!r}: {seed_card!r}")

            open_site_editor(session, "youtube.com")
            seed_settings = session.js(
                """
                const start = document.querySelector('#windows [data-field="start"]');
                const end = document.querySelector('#windows [data-field="end"]');
                return {
                  shorts: document.querySelector('#block-shorts').checked,
                  start: start ? start.value : null,
                  end: end ? end.value : null,
                  days: [...document.querySelectorAll('#windows .window-card .day-chip input:checked')].map(cb => cb.value).sort(),
                };
                """
            )
            if seed_settings != {
                "shorts": True,
                "start": "16:00",
                "end": "18:00",
                "days": ["1", "2", "3", "4", "5", "6"],
            }:
                raise AssertionError(f"Unexpected seeded editor state: {seed_settings}")
            session.click("#cancel-edit")
            session.wait_js("return !document.querySelector('#editor').open;", description="seed editor to close")

            session.click("#add-site")
            session.wait_js("return document.querySelector('#editor').open;", description="add dialog")
            session.set_value("#site-domain", "https://www.youtube.test/watch?v=seed")
            session.set_value("#site-label", "YouTube")
            set_block_shorts(session, True)
            session.click("#save-site")
            wait_for_editor_result(session)
            session.wait_js(
                "return document.querySelectorAll('.site-card').length === 2;",
                description="the new site to appear alongside the seeded YouTube entry",
            )
            card = card_text(session, TEST_DOMAIN)
            for expected in ("YouTube", "Always blocked", "No allowed times", "Shorts are always blocked"):
                if expected not in card:
                    raise AssertionError(f"New site card is missing {expected!r}: {card!r}")

            print("2. Navigation to the blocked site is redirected before any request reaches it")
            target_base = f"http://{TEST_DOMAIN}:{target.port}"
            blocked_tab = session.open_tab("about:blank")
            hits_before = list(target.hits)
            session.navigate(f"{target_base}/watch?v=blocked-dnr")
            info = session.wait_js(
                """
                const title = document.querySelector('#blocked-title');
                if (!title) return null;
                return {
                  href: location.href,
                  protocol: location.protocol,
                  path: location.pathname,
                  site: new URLSearchParams(location.search).get('site'),
                  state: document.body.dataset.state,
                  title: title.textContent,
                  schedule: document.querySelector('#schedule-text').textContent,
                  next: document.querySelector('#next-text').textContent,
                  kicker: document.querySelector('#state-kicker').textContent,
                };
                """,
                timeout=15,
                description="DNR redirect to the bundled block page",
            )
            if info["protocol"] != "moz-extension:" or info["path"] != "/pages/blocked.html":
                raise AssertionError(f"Expected local block page, got {info}")
            if info["site"] != TEST_DOMAIN or info["state"] != "blocked":
                raise AssertionError(f"Unexpected block page details: {info}")
            if info["title"] != "YouTube is blocked":
                raise AssertionError(f"Unexpected block page title: {info['title']!r}")
            if "No allowed times" not in info["schedule"]:
                raise AssertionError(f"Unexpected schedule text: {info['schedule']!r}")
            blocked_hits = [hit for hit in target.hits[len(hits_before):] if "blocked-dnr" in hit]
            if blocked_hits:
                raise AssertionError(f"Blocked URL reached the network: {blocked_hits}")

            # Subdomains of a scheduled domain are covered by the same rule.
            hits_before = list(target.hits)
            session.navigate(f"http://music.{TEST_DOMAIN}:{target.port}/watch?v=blocked-sub")
            sub_info = session.wait_js(
                """
                const title = document.querySelector('#blocked-title');
                if (!title || location.protocol !== 'moz-extension:') return null;
                return {title: title.textContent, site: new URLSearchParams(location.search).get('site')};
                """,
                timeout=12,
                description="subdomain navigation to be redirected",
            )
            if sub_info["site"] != TEST_DOMAIN:
                raise AssertionError(f"Subdomain redirect used the wrong site: {sub_info}")
            if any("blocked-sub" in hit for hit in target.hits[len(hits_before):]):
                raise AssertionError("Blocked subdomain URL reached the network")

            print("3. Allowing the site all day; Shorts must still be blocked")
            session.switch(options_handle)
            session.options_page_ready()
            edit_schedule(session, TEST_DOMAIN, all_day=True)
            allowed_card = card_text(session, TEST_DOMAIN)
            for expected in ("Allowed at all times", "Shorts are always blocked"):
                if expected not in allowed_card:
                    raise AssertionError(f"All-day card is missing {expected!r}: {allowed_card!r}")

            session.switch(blocked_tab)
            hits_before = list(target.hits)
            session.navigate(f"{target_base}/watch?v=allowed-1")
            session.wait_js(
                "return document.querySelector('#allowed') && document.querySelector('#allowed').textContent === 'ALLOWED TARGET';",
                timeout=15,
                description="allowed target page",
            )
            if not any("allowed-1" in hit for hit in target.hits[len(hits_before):]):
                raise AssertionError("Allowed navigation did not reach the target server")
            target_tab = session.current_handle()

            # While the site is allowed, the content script must hide Shorts
            # shelves, tabs and cards (simulated with fake YouTube elements).
            ui_state = session.wait_js(
                """
                const shelf = document.querySelector('#fake-shelf');
                if (!shelf || !document.documentElement.hasAttribute('data-ssb-hide-shorts')) return null;
                const display = (selector) => getComputedStyle(document.querySelector(selector)).display;
                return {
                  shelf: display('#fake-shelf'),
                  tab: display('#fake-tab'),
                  card: display('#fake-card'),
                  normal: display('#normal-content'),
                };
                """,
                timeout=10,
                description="Shorts UI to be hidden on the allowed page",
            )
            if any(ui_state[key] != "none" for key in ("shelf", "tab", "card")):
                raise AssertionError(f"Shorts UI was not hidden on the allowed page: {ui_state}")
            if ui_state["normal"] == "none":
                raise AssertionError("Shorts UI hiding also hid normal page content")

            # YouTube is a single-page app: clicking a Short can change the URL
            # with history.pushState and no network navigation at all. The
            # background tab-URL guard must catch that case too.
            hits_before = list(target.hits)
            pushed = session.js("history.pushState({}, '', '/shorts/spa-click'); return location.pathname;")
            if pushed != "/shorts/spa-click":
                raise AssertionError(f"Could not simulate an in-page Shorts navigation: {pushed!r}")
            spa_info = session.wait_js(
                """
                const title = document.querySelector('#blocked-title');
                if (!title || location.protocol !== 'moz-extension:') return null;
                return {
                  title: title.textContent,
                  state: document.body.dataset.state,
                  blockedPath: new URLSearchParams(location.search).get('path'),
                };
                """,
                timeout=12,
                description="in-page Shorts navigation to be redirected",
            )
            if spa_info["title"] != "YouTube Shorts are blocked" or spa_info["blockedPath"] != "/shorts":
                raise AssertionError(f"Unexpected in-page Shorts block: {spa_info}")
            if spa_info["state"] != "blocked":
                raise AssertionError(f"In-page Shorts block has wrong state: {spa_info}")
            if any("spa-click" in hit for hit in target.hits[len(hits_before):]):
                raise AssertionError("In-page Shorts navigation unexpectedly made a network request")

            # Now test a direct address-bar-style navigation to /shorts, which
            # is stopped by DNR before the request reaches the network.
            session.navigate(f"{target_base}/watch?v=allowed-2")
            session.wait_js(
                "return document.querySelector('#allowed') && document.querySelector('#allowed').textContent === 'ALLOWED TARGET';",
                timeout=15,
                description="allowed target page before direct Shorts navigation",
            )
            hits_before = list(target.hits)
            session.navigate(f"{target_base}/shorts/abc123")
            shorts_info = session.wait_js(
                """
                const title = document.querySelector('#blocked-title');
                if (!title || location.protocol !== 'moz-extension:') return null;
                return {
                  state: document.body.dataset.state,
                  site: new URLSearchParams(location.search).get('site'),
                  blockedPath: new URLSearchParams(location.search).get('path'),
                  title: title.textContent,
                  kicker: document.querySelector('#state-kicker').textContent,
                  message: document.querySelector('#state-message').textContent,
                  scheduleLabel: document.querySelector('#schedule-label').textContent,
                  scheduleText: document.querySelector('#schedule-text').textContent,
                  next: document.querySelector('#next-text').textContent,
                  primaryHidden: document.querySelector('#primary-action').hidden,
                };
                """,
                timeout=15,
                description="Shorts to be redirected even while the site is allowed",
            )
            if shorts_info["state"] != "blocked" or shorts_info["site"] != TEST_DOMAIN:
                raise AssertionError(f"Unexpected Shorts block details: {shorts_info}")
            if shorts_info["blockedPath"] != "/shorts":
                raise AssertionError(f"Shorts redirect did not carry the path marker: {shorts_info}")
            if shorts_info["title"] != "YouTube Shorts are blocked":
                raise AssertionError(f"Unexpected Shorts title: {shorts_info['title']!r}")
            if shorts_info["kicker"] != "Always blocked":
                raise AssertionError(f"Unexpected Shorts kicker: {shorts_info['kicker']!r}")
            if "always blocked" not in shorts_info["message"]:
                raise AssertionError(f"Unexpected Shorts message: {shorts_info['message']!r}")
            if shorts_info["scheduleLabel"] != "Site availability":
                raise AssertionError(f"Unexpected Shorts schedule label: {shorts_info['scheduleLabel']!r}")
            if shorts_info["next"] != "Shorts are never available.":
                raise AssertionError(f"Unexpected Shorts next text: {shorts_info['next']!r}")
            if shorts_info["primaryHidden"] is not True:
                raise AssertionError("Shorts block page must not offer a continue button")
            if any("/shorts/abc123" in hit for hit in target.hits[len(hits_before):]):
                raise AssertionError("Blocked Shorts URL reached the network")

            # Return to an allowed page, then disable the Shorts setting and
            # verify that hidden UI reappears and in-page Shorts navigation is
            # no longer redirected. This also checks that toggling works both ways.
            session.navigate(f"{target_base}/watch?v=allowed-3")
            session.wait_js(
                "return document.querySelector('#allowed') && document.querySelector('#allowed').textContent === 'ALLOWED TARGET';",
                timeout=15,
                description="allowed target page before toggling Shorts off",
            )
            session.open_options_tab()
            edit_schedule(session, TEST_DOMAIN, block_shorts=False)
            paused_card = card_text(session, TEST_DOMAIN)
            if "Shorts are always blocked" in paused_card:
                raise AssertionError(f"Shorts note should disappear after disabling it: {paused_card!r}")

            session.switch(target_tab)
            revealed = session.wait_js(
                """
                const shelf = document.querySelector('#fake-shelf');
                if (!shelf || document.documentElement.hasAttribute('data-ssb-hide-shorts')) return null;
                return {
                  shelfVisible: getComputedStyle(shelf).display !== 'none',
                  cardVisible: getComputedStyle(document.querySelector('#fake-card')).display !== 'none',
                };
                """,
                timeout=10,
                description="Shorts UI to reappear after disabling the setting",
            )
            if not revealed["shelfVisible"] or not revealed["cardVisible"]:
                raise AssertionError(f"Shorts UI remained hidden after disabling it: {revealed}")

            session.js("history.pushState({}, '', '/shorts/allowed-spa'); return location.pathname;")
            time.sleep(0.7)
            allowed_spa = session.js(
                "return {path: location.pathname, protocol: location.protocol, allowed: !!document.querySelector('#allowed')};"
            )
            if allowed_spa != {"path": "/shorts/allowed-spa", "protocol": "http:", "allowed": True}:
                raise AssertionError(f"Shorts should be reachable after disabling the setting: {allowed_spa}")

            session.navigate(f"{target_base}/watch?v=allowed-4")
            session.wait_js(
                "return document.querySelector('#allowed') && document.querySelector('#allowed').textContent === 'ALLOWED TARGET';",
                timeout=15,
                description="allowed target page after re-enabling the Shorts block",
            )

            print("4. Re-enabling Shorts and blocking an existing open tab without navigating it")
            session.open_options_tab()
            edit_schedule(session, TEST_DOMAIN, all_day=False, block_shorts=True)
            blocked_card = card_text(session, TEST_DOMAIN)
            for expected in ("Always blocked", "Shorts are always blocked"):
                if expected not in blocked_card:
                    raise AssertionError(f"Always-blocked card is missing {expected!r}: {blocked_card!r}")

            session.switch(target_tab)
            redirected = session.wait_js(
                """
                const title = document.querySelector('#blocked-title');
                if (!title || location.protocol !== 'moz-extension:') return null;
                return {
                  title: title.textContent,
                  state: document.body.dataset.state,
                  site: new URLSearchParams(location.search).get('site'),
                  returnUrl: new URLSearchParams(location.search).get('return'),
                };
                """,
                timeout=12,
                description="already-open tab to be moved to the block page",
            )
            if redirected["title"] != "YouTube is blocked" or redirected["state"] != "blocked":
                raise AssertionError(f"Unexpected redirected tab content: {redirected}")
            if redirected["returnUrl"] != f"{target_base}/watch?v=allowed-4":
                raise AssertionError(f"Original URL was not preserved: {redirected['returnUrl']!r}")

            print("5. Checking the toolbar popup summary")
            session.open_tab(f"{session.origin}/pages/popup.html")
            session.wait_js("return document.querySelectorAll('.site-row').length === 2;", description="popup rows")
            popup_row = popup_row_text(session, TEST_DOMAIN)
            for expected in ("YouTube", "Always blocked", "No allowed times", "Shorts are always blocked"):
                if expected not in popup_row:
                    raise AssertionError(f"Popup row is missing {expected!r}: {popup_row!r}")

            if boundary:
                print("6. Waiting for a live schedule boundary to block an open, allowed tab")
                # Sync just after a minute boundary so the window is safely
                # open for at least ~20 seconds before it closes.
                now = datetime.now()
                if now.second > 35:
                    time.sleep(61 - now.second)
                now = datetime.now()
                start_minute = now.hour * 60 + now.minute
                end_minute = (start_minute + 1) % 1440
                if start_minute == 1439:
                    end_minute = 1440

                options3 = session.open_options_tab()
                edit_schedule(session, TEST_DOMAIN, allow_now_window=(start_minute, end_minute))
                session.switch(target_tab)
                session.navigate(f"{target_base}/watch?v=boundary-1")
                session.wait_js(
                    "document.querySelector('#allowed') && document.querySelector('#allowed').textContent === 'ALLOWED TARGET'",
                    timeout=12,
                    description="target page during the short allowed window",
                )
                current = datetime.now()
                seconds_left = 60 - current.second + 5
                print(f"   Allowed window closes at the next minute; waiting up to {seconds_left}s for the alarm…")
                redirected = session.wait_js(
                    """
                    const title = document.querySelector('#blocked-title');
                    if (!title || location.protocol !== 'moz-extension:') return null;
                    return {title: title.textContent, state: document.body.dataset.state};
                    """,
                    timeout=seconds_left,
                    description="alarm-driven block at the schedule boundary",
                )
                if redirected["title"] != "YouTube is blocked":
                    raise AssertionError(f"Unexpected boundary redirect content: {redirected}")

            print("Integration test passed.")
            return 0
    except Exception as error:
        print(f"\nINTEGRATION TEST FAILED: {error}", file=sys.stderr)
        if gecko_log.exists():
            noise = ("Services.policies.getActivePolicies", "ServiceRequest.sys.mjs")
            lines = [
                line for line in gecko_log.read_text(errors="replace").splitlines()
                if not any(fragment in line for fragment in noise)
            ]
            tail = "\n".join(lines)[-3500:]
            if tail.strip():
                print("--- geckodriver log tail (filtered) ---", file=sys.stderr)
                print(tail, file=sys.stderr)
        return 1
    finally:
        if session is not None:
            try:
                driver.request("DELETE", f"/session/{session.session_id}", timeout=15)
            except Exception:
                pass
        if geckodriver is not None:
            geckodriver.terminate()
            try:
                geckodriver.wait(timeout=8)
            except subprocess.TimeoutExpired:
                geckodriver.kill()
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(run("--boundary" in sys.argv[1:]))
