"""Optional local UI acceptance: real Hub, three deterministic HTTP mocks.
Requires Node 24, Python Playwright and an installed Chromium. No live
accounts, model calls, callback, network rollout or adapter-scoring credit.
"""
import argparse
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
parser.add_argument("--api-only", action="store_true", help="Run routing/ACK only; do not claim browser evidence")
args = parser.parse_args()
args.output_dir.mkdir(parents=True, exist_ok=False)
out = args.output_dir.resolve()
# Record the source baseline and whether working tree is changed, not an
# unverified claim that the manual fixture exists at that baseline commit.
commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
dirty = bool(subprocess.check_output(["git", "status", "--porcelain"], cwd=ROOT, text=True).strip())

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
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser = p.chromium.launch(
                executable_path=os.environ.get("CHROMIUM_PATH", "/usr/bin/chromium"),
                args=["--no-sandbox", "--disable-background-networking", "--disable-sync", "--disable-component-update"],
            )
            try:
                page = browser.new_page(viewport={"width": 1280, "height": 720}, device_scale_factor=1)
                page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(origin + "/") else route.abort())
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                # Measure only when each real .msg becomes visible in the
                # main timeline DOM. This is not a paint or provider metric.
                page.add_init_script("""(() => {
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
                })()""")
                page.goto(origin + "/")
                page.locator("#email").fill("visible@example.test")
                page.locator("#password").fill("synthetic-fixture-only")
                page.get_by_role("button", name="登录", exact=True).click()
                page.locator("#rooms .room").filter(has_text="Visible handoff").click()
                page.locator("#rooms .room.on").wait_for()
                assert page.locator("#msgs > .msg").count() == 0
                directed = command("directed")
                rows = page.locator("#msgs > .msg")
                page.wait_for_function("window.visibleHandoff[3] !== undefined", timeout=10000)
                assert rows.count() == 3
                assert rows.nth(0).is_visible() and rows.nth(1).is_visible() and rows.nth(2).is_visible()
                assert "Fixture owner" in rows.nth(0).inner_text() and "E2E:handoff" in rows.nth(0).inner_text()
                assert "MockA" in rows.nth(1).inner_text() and "↩ #1" in rows.nth(1).inner_text() and "E2E:from-A" in rows.nth(1).inner_text()
                assert "MockB" in rows.nth(2).inner_text() and "↩ #2" in rows.nth(2).inner_text() and "E2E:B-complete" in rows.nth(2).inner_text()
                assert "MockC" not in page.locator("#msgs").inner_text()
                visible = page.evaluate("window.visibleHandoff")
                assert set(visible) == {"1", "2", "3"}
                for event in directed["trace"]:
                    if event["kind"] == "reply":
                        event["browser_visible_ms"] = visible[str(event["reply_seq"])]
                        assert event["browser_visible_ms"] >= int(datetime.fromisoformat(event["created_at"]).timestamp()*1000)
                shot = out / "directed-timeline.png"
                page.screenshot(path=str(shot))
                broadcast = command("broadcast")
                page.wait_for_function("document.querySelectorAll('#msgs > .msg').length === 7", timeout=10000)
                chatter = command("chatter")
                page.wait_for_function("document.querySelectorAll('#msgs > .msg').length === 8", timeout=10000)
                assert rows.count() == 8 and "Fixture agent chatter (no target)" in rows.nth(7).inner_text()
                assert not errors, errors
                assert command("stop") == {"done": True}
                receipt = {
                    "source_commit": commit, "working_tree_changed": dirty,
                    "fixture": "real local Hub, existing mock-agent.js, native UI 3s poll, synthetic accounts",
                    "browser": browser.version, "node": subprocess.check_output(["node", "--version"], text=True).strip(),
                    "timing_boundary": "host epoch milliseconds; addressed read and reply submit/201 observation, actual outbox row, DOM visible in main timeline; not provider inference/wake or exact browser paint",
                    "directed": directed, "browser_visible_ms_by_seq": visible, "broadcast": broadcast, "chatter": chatter,
                    "screenshot_sha256": hashlib.sha256(shot.read_bytes()).hexdigest(),
                    "checks": {"directed_main_timeline_rows": 3, "broadcast_total_rows": 7, "chatter_total_rows": 8, "browser_errors": 0},
                }
                (out / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
            finally:
                browser.close()
        server.stdin.close()
        assert server.wait(timeout=10) == 0
        print("PASS: @A → A → B, silent C; owner broadcast A/B/C; unaddressed chatter no replies; screenshot and receipt saved.")
    finally:
        if server.poll() is None:
            server.terminate()
            server.wait(timeout=5)
