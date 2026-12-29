#!/usr/bin/env python3
"""Opt-in offline contract screen; no downloads, live provider, or Hub mutation."""
import argparse
import hashlib
import json
from pathlib import Path
import platform
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BINARY_SHA256 = "643e6d7157a5ed4c417e2e4b5a4c00551239e2adb2fb46a60bd3ac4d5b4c8d3b"
MODEL = "gpt-4o-mini"
PAYLOAD = {"correlation": "fixture-only-needle-123", "reply": "identical fixture reply"}
TEXT = json.dumps(PAYLOAD, separators=(",", ":"))
SCHEMA = {"type": "object", "properties": {"correlation": {"type": "string", "const": PAYLOAD["correlation"]},
          "reply": {"type": "string"}}, "required": ["correlation", "reply"], "additionalProperties": False}
INVENTORY = ["final_output", "load_skill"]


class Fixture(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def respond(self, code, value):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(value).encode())

    def do_GET(self):
        self.server.requests.append({"method": "GET", "path": self.path})
        if self.path != "/v1/models":
            return self.respond(400, {})
        self.respond(200, {"object": "list", "data": [
            {"id": MODEL, "object": "model", "created": 0, "owned_by": "fixture"}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        functions = [t.get("function", {}) for t in body.get("tools", [])]
        names = [f.get("name") for f in functions]
        schema = next((f.get("parameters") for f in functions if f.get("name") == "final_output"), None)
        self.server.requests.append({"method": "POST", "path": self.path, "model": body.get("model"),
                                     "tools": names, "schema_matches": schema == SCHEMA, "stream": body.get("stream")})
        accepted = ["final_output"] if self.server.case == "strict" else INVENTORY
        if names != accepted or schema != SCHEMA or body.get("model") != MODEL or self.path != "/v1/chat/completions" or not body.get("stream"):
            return self.respond(400, {"error": {"message": "fixture rejects unexpected model/route/tools/schema"}})
        # The comparison fixture observes load_skill but never requests it.
        tool = self.server.case == "tool"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()

        def event(delta, finish=None):
            d = {"id": "chatcmpl_fixture", "object": "chat.completion.chunk", "created": int(time.time()),
                 "model": MODEL, "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            self.wfile.write(("data: " + json.dumps(d) + "\n\n").encode())
        event({"role": "assistant"})
        if tool:
            event({"tool_calls": [{"index": 0, "id": "call_fixture_final", "type": "function",
                                   "function": {"name": "final_output", "arguments": TEXT}}]})
        else:
            event({"content": TEXT})
        event({}, "tool_calls" if tool else "stop")
        self.wfile.write(b"data: [DONE]\n\n")


def parse_output(raw, mode):
    if mode == "json":
        value = json.loads(raw)
        return value["messages"], value["metadata"]["status"] == "completed"
    events = [json.loads(line) for line in raw.splitlines()]
    return [e["message"] for e in events if e["type"] == "message"], bool(events and events[-1]["type"] == "complete")


def screen(binary, case, mode):
    with tempfile.TemporaryDirectory(prefix="hub-goose-screen-") as d:
        root = Path(d)
        home, work = root / "home", root / "work"
        home.mkdir()
        work.mkdir()
        recipe = root / "fixture.json"
        recipe.write_text(json.dumps({"version": "1.0.0", "title": "Fixture", "description": "Local mock terminal proof only",
            "instructions": "Return the fixture response using the schema tool.", "prompt": "Return the fixture response: " + TEXT,
            "extensions": [], "response": {"json_schema": SCHEMA}}))
        server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        server.case, server.requests = case, []
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        env = {"PATH": "/usr/bin:/bin", "HOME": str(home), "XDG_CONFIG_HOME": str(home / "config"),
               "XDG_DATA_HOME": str(home / "data"), "XDG_CACHE_HOME": str(home / "cache"),
               "GOOSE_TELEMETRY_OFF": "1", "GOOSE_DISABLE_KEYRING": "1", "GOOSE_MODE": "approve",
               "OPENAI_API_KEY": "synthetic-not-a-real-key", "OPENAI_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1",
               "OPENAI_TIMEOUT": "5", "HTTP_PROXY": "http://127.0.0.1:1", "HTTPS_PROXY": "http://127.0.0.1:1",
               "ALL_PROXY": "http://127.0.0.1:1", "NO_PROXY": "127.0.0.1,localhost", "RUST_LOG": "error"}
        cmd = [str(binary), "run", "--recipe", str(recipe), "--no-profile", "--no-session", "--provider", "openai",
               "--model", MODEL, "--max-turns", "3", "--max-tool-repetitions", "2", "--quiet", "--output-format", mode]
        try:
            run = subprocess.run(cmd, cwd=work, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=35)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()
        calls = [r for r in server.requests if r["method"] == "POST"]
        assert calls and all(r["tools"] == INVENTORY and r["schema_matches"] and r["model"] == MODEL and
                             r["path"] == "/v1/chat/completions" for r in calls), "unexpected request inventory"
        messages, complete = parse_output(run.stdout, mode)
        blocks = [b for m in messages if m.get("role") in ("assistant", "user") for b in m["content"]]
        reqs = [b for b in blocks if b["type"] == "toolRequest"]
        receipts = [b for b in blocks if b["type"] == "toolResponse"]
        finals = [b["text"] for m in messages if m["role"] == "assistant" for b in m["content"] if b["type"] == "text"]
        if case == "tool":
            assert run.returncode == 0 and complete and len(calls) == 1 and len(reqs) == len(receipts) == 1
            req, receipt = reqs[0], receipts[0]
            assert req["id"] == receipt["id"] == "call_fixture_final"
            assert req["toolCall"] == {"status": "success", "value": {"name": "final_output", "arguments": PAYLOAD}}
            assert receipt["toolResult"]["status"] == "success" and receipt["toolResult"]["value"]["resultType"] == "complete"
            assert receipt["toolResult"]["value"]["isError"] is False and finals == [TEXT]
        elif case == "text":
            assert run.returncode != 0 and not complete and len(calls) == 3 and not reqs and not receipts and finals == [TEXT] * 3
        else:
            assert run.returncode != 0 and not complete and not reqs and not receipts and not finals
        return {"case": case, "format": mode, "exit": run.returncode, "provider_requests": len(calls),
                "tools": INVENTORY, "tool_receipts": len(receipts), "terminal_complete": complete, "matching_texts": finals.count(TEXT)}


def main():
    if not __debug__:
        raise SystemExit("Run this assertion-based screen without Python optimization.")
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--offline-mock", required=True, action="store_true")
    args = parser.parse_args()
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise SystemExit("This screen is pinned to the Linux x86_64 GNU release binary.")
    binary = args.binary.resolve(strict=True)
    with binary.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != BINARY_SHA256:
            raise SystemExit("Pinned release binary SHA-256 mismatch; not executed.")
    # No actual provider/account; the operator must still use a network-isolated
    # test environment. A proxy setting is not an OS egress security boundary.
    for case, mode in [("strict", "json"), ("tool", "json"), ("tool", "stream-json"), ("text", "json"), ("text", "stream-json")]:
        print(json.dumps(screen(binary, case, mode)), flush=True)
    print("PASS: terminal proof retained, reply-only tool inventory gate FAILED (load_skill); no adapter credit.")


if __name__ == "__main__":
    main()
