"""Optional synthetic browser smoke; requires Python Playwright and Chromium.
No real account, network callback or credentials; no production deployment.
"""
import base64
import hashlib
import json
import os
import secrets
import socket
import subprocess
import urllib.request
from pathlib import Path
from urllib.parse import urlencode, urlparse, parse_qs

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
origin = f"http://127.0.0.1:{port}"
resource = origin + "/mcp"
worker = os.environ.get('D6_BROWSER_WORKER') == '1'
scope = 'messages:read messages:body messages:send messages:ack' if worker else 'messages:read'
server = subprocess.Popen(
    ["node", "-e",
     "require('./src/server').createApp({dbPath:':memory:',workerIntervalMs:0,"
     "mcpOrigin:process.argv[1],mcpAllowHttpLoopback:true,mcpWorkerEnabled:process.argv[3]==='true'}).listen(+process.argv[2]).then(()=>console.log('ready'))",
     origin, str(port), 'true' if worker else 'false'], cwd=ROOT, stdout=subprocess.PIPE, text=True
)

def api(path, data=None, token=None, form=False):
    headers = {}
    if token:
        headers["Authorization"] = "Bearer " + token
    body = None
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded" if form else "application/json"
        body = (urlencode(data) if form else json.dumps(data)).encode()
    with urllib.request.urlopen(urllib.request.Request(origin + path, data=body, headers=headers), timeout=5) as response:
        return json.load(response)

try:
    assert server.stdout.readline().strip() == "ready"
    password = secrets.token_hex(12)
    email = "browser-fixture@example.test"
    owner = api("/api/auth/register", {"email": email, "password": password, "name": "Fixture owner"})
    agent = api("/api/agents", {"name": "Fixture agent"}, owner["token"])["agent"]
    callback = "https://client.example.test/callback"
    client = api("/oauth/register", {"client_name": "Synthetic connector", "redirect_uris": [callback], "token_endpoint_auth_method": "none", "scope": scope})
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    query = urlencode({"client_id": client["client_id"], "redirect_uri": callback, "response_type": "code",
                       "resource": resource, "state": "browser-state", "code_challenge": challenge,
                       "code_challenge_method": "S256", "scope": scope})
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH", "/usr/bin/chromium"), args=["--no-sandbox"])
        page = browser.new_page()
        page.route(callback + "**", lambda route: route.fulfill(status=200, body="synthetic callback"))
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(origin + "/oauth/authorize?" + query)
        assert api("/api/mcp/grants", token=owner["token"])["grants"] == []
        assert scope in page.locator("body").inner_text()
        page.locator("#email").fill(email)
        page.locator("#password").fill(password)
        page.locator("#signin").click()
        page.locator("#approve").wait_for(state="visible")
        assert "Fixture owner" in page.locator("#signedIn").inner_text()
        page.locator("#agents").select_option(str(agent["id"]))
        page.locator("#approve").click()
        page.wait_for_url(callback + "**")
        values = parse_qs(urlparse(page.url).query)
        assert values["state"] == ["browser-state"] and len(values["code"]) == 1
        t = api("/oauth/token", {"client_id": client["client_id"], "grant_type": "authorization_code",
                                "resource": resource, "redirect_uri": callback,
                                "code": values["code"][0], "code_verifier": verifier}, form=True)
        assert t["scope"] == scope
        page.goto(origin + "/oauth/authorize?" + query)
        page.locator("#deny").click()
        page.wait_for_url(callback + "**")
        values = parse_qs(urlparse(page.url).query)
        assert values["error"] == ["access_denied"] and values["state"] == ["browser-state"] and "code" not in values
        assert len(api("/api/mcp/grants", token=owner["token"])["grants"]) == 1
        assert not errors, errors
        browser.close()
    print("Browser smoke PASS: login, explicit approval, exact callback+state, PKCE exchange, cancellation; no model run.")
finally:
    server.terminate()
    server.wait(timeout=5)
