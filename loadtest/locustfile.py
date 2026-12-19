"""Locust load test for the MCP gateway (streamable HTTP, JSON-RPC over POST /mcp).

Run headless:
  set API_KEY=<key>            (PowerShell: $env:API_KEY="<key>")
  locust -f loadtest/locustfile.py --host http://<alb-hostname> ^
         --users 100 --spawn-rate 5 --run-time 5m --headless --csv results/locust

Or open the web UI at http://localhost:8089 by dropping --headless.

Optional env:
  AUTH_HEADER  header name for the key (default Authorization)
  AUTH_PREFIX  prefix before the key   (default "Bearer ", use "" for X-API-Key style)
  TOOL_NAME    tool to call in tools/call; if empty, only tools/list is exercised
  TOOL_ARGS    JSON string of tool arguments, e.g. '{"limit":5}'
"""

import json
import os

from locust import HttpUser, between, task

API_KEY = os.getenv("API_KEY", "")
AUTH_HEADER = os.getenv("AUTH_HEADER", "Authorization")
AUTH_PREFIX = os.getenv("AUTH_PREFIX", "Bearer ")
TOOL_NAME = os.getenv("TOOL_NAME", "")
TOOL_ARGS = json.loads(os.getenv("TOOL_ARGS", "{}"))


def parse_rpc(resp):
    """Return the JSON-RPC message from a plain JSON or SSE response, or None."""
    try:
        if "text/event-stream" in resp.headers.get("Content-Type", ""):
            data = [l for l in resp.text.splitlines() if l.startswith("data:")]
            return json.loads(data[-1][5:].strip()) if data else None
        return resp.json()
    except Exception:
        return None


class McpUser(HttpUser):
    wait_time = between(0.5, 1.5)

    def on_start(self):
        self.session_id = ""
        self.next_id = 1
        self.ready = False
        self._initialize()

    def _headers(self):
        h = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if API_KEY:
            h[AUTH_HEADER] = AUTH_PREFIX + API_KEY
        if self.session_id:
            h["Mcp-Session-Id"] = self.session_id
        return h

    def _rpc(self, method, params, name):
        payload = {"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params}
        self.next_id += 1
        return self.client.post(
            "/mcp", json=payload, headers=self._headers(), name=name, catch_response=True
        )

    def _initialize(self):
        with self._rpc(
            "initialize",
            {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "locust-loadtest", "version": "1.0"},
            },
            "mcp initialize",
        ) as r:
            if r.status_code != 200:
                r.failure(f"initialize status {r.status_code}")
                return
            self.session_id = r.headers.get("Mcp-Session-Id", "")
            r.success()
        self.client.post(
            "/mcp",
            json={"jsonrpc": "2.0", "method": "notifications/initialized"},
            headers=self._headers(),
            name="mcp initialized",
        )
        self.ready = True

    def _check(self, r, label):
        if r.status_code == 429:
            r.failure("429 rate limited")
            return
        if r.status_code != 200:
            r.failure(f"{label} status {r.status_code}")
            return
        body = parse_rpc(r)
        if not body or "result" not in body:
            r.failure(f"{label} no result in body")
        elif body["result"].get("isError"):
            r.failure(f"{label} tool error")
        else:
            r.success()

    @task(1)
    def tools_list(self):
        if not self.ready:
            self._initialize()
            return
        with self._rpc("tools/list", {}, "mcp tools/list") as r:
            self._check(r, "tools/list")

    @task(3)
    def tools_call(self):
        if not self.ready:
            self._initialize()
            return
        if not TOOL_NAME:
            return self.tools_list()
        with self._rpc(
            "tools/call", {"name": TOOL_NAME, "arguments": TOOL_ARGS}, "mcp tools/call"
        ) as r:
            self._check(r, "tools/call")

    @task(1)
    def dashboard(self):
        self.client.get("/", name="dashboard /")