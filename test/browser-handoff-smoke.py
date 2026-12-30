"""Optional local UI acceptance: real Hub, three deterministic HTTP mocks.
Requires Node 24 and an installed Chromium with Python Playwright or
ChromeDriver. No live
accounts, model calls, callback, network rollout or adapter-scoring credit.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime
import hashlib
import json
import os
import select
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--output-dir", required=True, type=Path, help="New directory for screenshot and receipt")
mode = parser.add_mutually_exclusive_group()
mode.add_argument("--api-only", action="store_true", help="Run routing/ACK only; do not claim browser evidence")
mode.add_argument("--webdriver", action="store_true", help="Use already installed Chrome/ChromeDriver; no downloads")
args = parser.parse_args()
args.output_dir.mkdir(parents=True, exist_ok=False)
out = args.output_dir.resolve()
# Record the source baseline and whether working tree is changed, not an
# unverified claim that the manual fixture exists at that baseline commit.
commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
dirty = bool(subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True).strip())


class PlaywrightPage:
    def __init__(self, page, origin):
        self.page, self.origin = page, origin
        self.failures = []
        self.polls = 0
        page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
        page.on("pageerror", lambda e: self.failures.append("pageerror"))
        def is_poll(url):
            return url.startswith(origin + "/api/rooms/") and "/messages?" in url
        def response(res):
            if is_poll(res.url):
                self.polls += 1
                if res.status != 200:
                    self.failures.append("poll HTTP failure")
        page.on("response", response)
        page.on("requestfailed", lambda req: self.failures.append("poll failure") if is_poll(req.url) else None)

    def init(self, script):
        self.page.add_init_script(script)

    def navigate(self, url):
        self.page.goto(url)

    def fill(self, selector, value):
        self.page.locator(selector).fill(value)

    def click(self, selector, text=None):
        loc = self.page.locator(selector)
        if text is not None:
            loc = loc.filter(has_text=text)
        loc.click()

    def execute(self, script, *args):
        assert not args
        return self.page.evaluate("() => {" + script + "}")

    def wait(self, script, *args):
        assert not args
        self.page.wait_for_function("() => {" + script + "}", timeout=10000)

    def screenshot(self, path):
        self.page.screenshot(path=str(path))

    def errors(self):
        return len(self.failures) + int(self.polls == 0)


@contextmanager
def playwright_browser(origin):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        browser = p.chromium.launch(
            executable_path=os.environ.get("CHROMIUM_PATH", "/usr/bin/chromium"),
            args=["--no-sandbox", "--disable-background-networking", "--disable-sync", "--disable-component-update"],
        )
        try:
            page = browser.new_page(viewport={"width": 1280, "height": 720}, device_scale_factor=1)
            yield PlaywrightPage(page, origin), browser.version, None
        finally:
            browser.close()


# Same assertions and DOM observer for both transports; no injected messages
# or application state. Input/click commands use the browser UI.
OBSERVER = """(() => {
                    window.visibleHandoff = {};
                    const observe = () => {
                        const timeline = document.querySelector('#msgs');
                        if (!timeline) return;
                        const viewport = timeline.getBoundingClientRect();
                        for (const element of timeline.querySelectorAll(':scope > .msg')) {
                            const seq = Number(element.querySelector('.meta')?.textContent.match(/^#(\\d+)/)?.[1]);
                            const rect = element.getBoundingClientRect();
                            if (seq && !window.visibleHandoff[seq] && rect.height > 0 &&
                                rect.top >= viewport.top && rect.bottom <= viewport.bottom &&
                                getComputedStyle(element).visibility === 'visible') {
                                window.visibleHandoff[seq] = Date.now();
                            }
                        }
                    };
                    new MutationObserver(observe).observe(document, {childList:true, subtree:true});
                    document.addEventListener('DOMContentLoaded', () => {
                        document.querySelector('#msgs')?.addEventListener('scroll', observe);
                    });
                })()"""

ROW_INFO = """
    return Array.from(document.querySelectorAll('#msgs > .msg')).map(e => {
        const r = e.getBoundingClientRect();
        const vp = document.querySelector('#msgs').getBoundingClientRect();
        return {text:e.innerText, visible:r.height > 0 && r.width > 0 &&
            r.top >= vp.top && r.bottom <= vp.bottom &&
            getComputedStyle(e).visibility === 'visible'};
    });
"""


def exercise_browser(page, version, driver_version, origin, command):
    page.init(OBSERVER)
    page.navigate(origin + "/")
    page.fill("#email", "visible@example.test")
    page.fill("#password", "synthetic-fixture-only")
    page.click("#auth button", "登录")
    page.click("#rooms .room", "Visible handoff")
    page.wait("return !!document.querySelector('#rooms .room.on')")
    assert page.execute(ROW_INFO) == []
    directed = command("directed")
    page.wait("return window.visibleHandoff[3] !== undefined")
    rows = page.execute(ROW_INFO)
    assert len(rows) == 3 and all(row["visible"] for row in rows)
    assert "Fixture owner" in rows[0]["text"] and "E2E:handoff" in rows[0]["text"]
    assert all(s in rows[1]["text"] for s in ("MockA", "↩ #1", "E2E:from-A"))
    assert all(s in rows[2]["text"] for s in ("MockB", "↩ #2", "E2E:B-complete"))
    assert all("MockC" not in row["text"] for row in rows)
    visible = page.execute("return window.visibleHandoff")
    assert set(visible) == {"1", "2", "3"}
    for event in directed["trace"]:
        if event["kind"] == "reply":
            event["browser_visible_ms"] = visible[str(event["reply_seq"])]
            assert event["browser_visible_ms"] >= int(datetime.fromisoformat(event["created_at"]).timestamp()*1000)
    shot = out / "directed-timeline.png"
    page.screenshot(shot)
    assert shot.read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
    broadcast = command("broadcast")
    page.wait("return document.querySelectorAll('#msgs > .msg').length === 7")
    chatter = command("chatter")
    page.wait("return document.querySelectorAll('#msgs > .msg').length === 8")
    rows = page.execute(ROW_INFO)
    assert len(rows) == 8 and "Fixture agent chatter (no target)" in rows[7]["text"]
    assert page.errors() == 0, "browser error or native poll failure"
    assert command("stop") == {"done": True}
    return {
        "source_commit": commit, "working_tree_changed": dirty,
        "fixture": "real local Hub, existing mock-agent.js, native UI 3s poll, synthetic accounts",
        "browser": version, "driver": driver_version, "browser_backend": "webdriver" if driver_version else "playwright",
        "node": subprocess.check_output(["node", "--version"], text=True).strip(),
        "timing_boundary": "host epoch milliseconds; addressed read and reply submit/201 observation, actual outbox row, DOM visible in main timeline; not provider inference/wake or exact browser paint",
        "directed": directed, "browser_visible_ms_by_seq": visible, "broadcast": broadcast, "chatter": chatter,
        "screenshot_sha256": hashlib.sha256(shot.read_bytes()).hexdigest(),
        "checks": {"directed_main_timeline_rows": 3, "broadcast_total_rows": 7, "chatter_total_rows": 8, "browser_errors": 0},
    }


with tempfile.TemporaryDirectory(prefix="hub-visible-") as temp:
    server = subprocess.Popen(
        ["node", str(ROOT / "test/fixtures/visible-handoff-harness.js"), str(Path(temp) / "state.db")],
        cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, bufsize=1, env={"PATH": os.environ["PATH"]},
    )
    def read():
        if not select.select([server.stdout], [], [], 20)[0]:
            raise RuntimeError("fixture response timed out")
        line = server.stdout.readline()
        if not line:
            raise RuntimeError("fixture exited: " + server.stderr.read(1000))
        return json.loads(line)
    def command(value):
        server.stdin.write(json.dumps(value) + "\n")
        server.stdin.flush()
        return read()

    try:
        fixture = read()
        assert fixture["ready"] and fixture["origin"].startswith("http://127.0.0.1:")
        origin = fixture["origin"]
        if args.api_only:
            directed = command("directed")
            broadcast = command("broadcast")
            chatter = command("chatter")
            assert command("stop") == {"done": True}
            receipt = {
                "source_commit": commit, "working_tree_changed": dirty,
                "fixture": "real local Hub, existing mock-agent.js, synthetic accounts",
                "browser": None, "browser_observation": "not run", "screenshot_sha256": None,
                "node": subprocess.check_output(["node", "--version"], text=True).strip(),
                "timing_boundary": "host epoch milliseconds; addressed read and reply submit/201 observation, actual outbox row; not provider inference/wake or UI visibility",
                "directed": directed, "broadcast": broadcast, "chatter": chatter,
            }
            (out / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
            server.stdin.close()
            assert server.wait(timeout=10) == 0
            print("API-only PASS: directed, broadcast, chatter; browser not run, no screenshot.")
            raise SystemExit(0)
        if args.webdriver:
            from fixtures.handoff_webdriver import webdriver
            context = webdriver(origin, temp)
        else:
            context = playwright_browser(origin)
        with context as (page, version, driver_version):
            receipt = exercise_browser(page, version, driver_version, origin, command)
            (out / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
        server.stdin.close()
        assert server.wait(timeout=10) == 0
        print("PASS: @A → A → B, silent C; owner broadcast A/B/C; unaddressed chatter no replies; screenshot and receipt saved.")
    finally:
        if server.poll() is None:
            server.terminate()
            server.wait(timeout=5)
