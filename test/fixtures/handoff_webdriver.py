"""Tiny test-only W3C WebDriver client. No package or browser download."""
from contextlib import contextmanager
import base64
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import time
from urllib.request import build_opener, ProxyHandler, Request
from urllib.error import HTTPError

ELEMENT = "element-6066-11e4-a52e-4f735466cecf"


class Driver:
    def __init__(self, url, process, origin):
        self.url, self.process, self.origin = url, process, origin
        self.http = build_opener(ProxyHandler({}))
        self.session = None

    def request(self, method, path, body=None):
        if self.process.poll() is not None:
            raise RuntimeError("ChromeDriver terminated")
        data = None if body is None else json.dumps(body).encode()
        req = Request(self.url + path, data=data, method=method,
                      headers={"Content-Type": "application/json"})
        try:
            with self.http.open(req, timeout=15) as response:
                return json.load(response)["value"]
        except HTTPError as exc:
            # Report only the protocol status and machine-readable error,
            # not the session URL, raw messages, or request/response data.
            value = json.load(exc).get("value", {})
            error = value.get("error", "unknown error")
            if not isinstance(error, str) or not re.fullmatch(r"[a-z ]{1,60}", error):
                error = "unknown error"
            message = value.get("message", "")
            net = re.search(r"net::ERR_[A-Z_]+", message) if isinstance(message, str) else None
            raise RuntimeError(f"WebDriver HTTP {exc.code}: {error}"
                               + (" / " + net[0] if net else "")) from None

    def call(self, method, path, body=None):
        return self.request(method, "/session/" + self.session + path, body)

    def execute(self, script, *args):
        return self.call("POST", "/execute/sync", {"script": script, "args": args})

    def cdp(self, name, params):
        return self.call("POST", "/goog/cdp/execute", {"cmd": name, "params": params})

    def wait(self, script, *args):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            value = self.execute(script, *args)
            if value:
                return value
            time.sleep(0.05)
        raise RuntimeError("browser condition timed out")

    def init(self, script):
        self.cdp("Page.addScriptToEvaluateOnNewDocument", {"source": script})

    def navigate(self, url):
        assert url == self.origin + "/"
        self.call("POST", "/url", {"url": url})

    def element(self, selector, text=None):
        # Wait for an actual element, then use WebDriver's input/click command
        # rather than programmatically setting state or calling the app API.
        return self.wait("""
            return Array.from(document.querySelectorAll(arguments[0]))
                .find(e => arguments[1] === null || e.innerText.includes(arguments[1])) || null
        """, selector, text)[ELEMENT]

    def fill(self, selector, value):
        self.call("POST", "/element/" + self.element(selector) + "/value",
                  {"text": value})

    def click(self, selector, text=None):
        self.call("POST", "/element/" + self.element(selector, text) + "/click", {})

    def screenshot(self, path):
        path.write_bytes(base64.b64decode(self.call("GET", "/screenshot"), validate=True))

    def errors(self):
        # Browser logs include JS runtime errors; only ignore a non-application
        # favicon 404, which can be requested automatically by the browser.
        logs = self.call("POST", "/log", {"type": "browser"})
        errors = [entry for entry in logs if entry["level"] == "SEVERE"
                  and not (self.origin + "/favicon.ico" in entry["message"]
                           and "404" in entry["message"])]
        # Independently detect failed native message polls, including failures
        # swallowed by the page's interval catch handler. Do not print headers,
        # tokens, or raw logs.
        requests = {}
        responses = set()
        failed = set()
        for entry in self.call("POST", "/log", {"type": "performance"}):
            event = json.loads(entry["message"])["message"]
            params = event.get("params", {})
            rid = params.get("requestId")
            if event["method"] == "Network.requestWillBeSent":
                requests[rid] = params["request"]["url"]
            elif event["method"] == "Network.responseReceived":
                if params["response"]["status"] == 200:
                    responses.add(rid)
                else:
                    failed.add(rid)
            elif event["method"] == "Network.loadingFailed":
                failed.add(rid)
        polls = {rid for rid, url in requests.items()
                 if url.startswith(self.origin + "/api/rooms/") and "/messages?" in url}
        external = [url for url in requests.values()
                    if url.startswith(("http://", "https://")) and not url.startswith(self.origin + "/")]
        # No successful actual native poll is itself a failure.
        return len(errors) + len(polls & failed) + int(not (polls & responses)) + len(external)


@contextmanager
def webdriver(origin, temp):
    chrome = os.environ.get("CHROMIUM_PATH") or shutil.which("google-chrome")
    driver = os.environ.get("CHROMEDRIVER_PATH") or shutil.which("chromedriver")
    if not chrome or not driver or not Path(chrome).is_file() or not Path(driver).is_file():
        raise RuntimeError("installed Chrome and ChromeDriver required (no downloads)")
    versions = [subprocess.check_output([binary, "--version"], text=True).strip()
                for binary in (chrome, driver)]
    major = [re.search(r"\b(\d+)\.\d+\.\d+\.\d+\b", version) for version in versions]
    if not all(major) or major[0][1] != major[1][1]:
        raise RuntimeError("installed browser / driver major versions differ")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    profile = Path(temp) / "browser-home"
    profile.mkdir()
    with (Path(temp) / "driver.log").open("w") as log:
        process = subprocess.Popen([driver, "--port=" + str(port)],
                                   stdout=log, stderr=subprocess.STDOUT,
                                   env={"PATH": os.environ["PATH"], "HOME": str(profile)})
        page = Driver("http://127.0.0.1:" + str(port), process, origin)
        try:
            deadline = time.monotonic() + 10
            while True:
                try:
                    if page.request("GET", "/status")["ready"]:
                        break
                except OSError:
                    pass
                if process.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("ChromeDriver failed to start")
                time.sleep(0.1)
            result = page.request("POST", "/session", {"capabilities": {"alwaysMatch": {
                "browserName": "chrome",
                "goog:chromeOptions": {"binary": str(Path(chrome).resolve()), "args": [
                    "--headless=new", "--window-size=1280,800", "--force-device-scale-factor=1",
                    "--user-data-dir=" + str(profile / "chrome"), "--disable-background-networking",
                    "--disable-sync", "--disable-component-update", "--disable-dev-shm-usage",
                    "--no-first-run", "--no-default-browser-check",
                    "--proxy-server=http://127.0.0.1:1",
                    "--proxy-bypass-list=127.0.0.1;localhost",
                    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost",
                ]},
                "goog:loggingPrefs": {"browser": "ALL", "performance": "ALL"},
            }}})
            page.session = result["sessionId"]
            actual_version = result["capabilities"]["browserVersion"]
            if not actual_version.startswith(major[0][1] + "."):
                raise RuntimeError("unexpected session browser version")
            # ChromeDriver is local-only by default; all browser data is
            # disposable. Use the actual session and reported driver version.
            yield page, actual_version, versions[1]
        finally:
            try:
                if page.session is not None and process.poll() is None:
                    page.call("DELETE", "")
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
