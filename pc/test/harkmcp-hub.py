"""HarkMCP 本地统筹中心 tools (hub_*): role gating, per-key tools/list, argument checks, the HarkTabs /dispatch channel.

Usage: python test/harkmcp-hub.py   (from pc/; needs the mcp package from HarkMCP/requirements.txt)
"""
import asyncio
import hashlib
import http.server
import importlib.util
import json
import os
import shutil
import tempfile
import threading
import unittest
from pathlib import Path

TMP = Path(tempfile.mkdtemp(prefix="harkmcp-hub-"))
os.environ["HARKMCP_HOME"] = str(TMP / "home")
for k in ("HARKMCP_CONFIRM_URL", "HARKMCP_CONFIRM_TOKEN", "HARKMCP_GITHUB_URL", "HARKMCP_DISPATCH_URL"):
    os.environ.pop(k, None)
SCRIPT = Path(__file__).resolve().parent.parent / "hark-mcp" / "hark_mcp.py"
BUNDLED = Path(__file__).resolve().parent.parent / "HarkMCP" / "hark_mcp.py"
spec = importlib.util.spec_from_file_location("hark_mcp_hub_test", SCRIPT)
hm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hm)
DENIED = (PermissionError, hm.ToolError)
INVALID = (ValueError, hm.ToolError)


class Handler(http.server.BaseHTTPRequestHandler):
    seen = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Handler.seen.append((self.path, self.headers.get("Authorization"), body))
        answer = {"ok": True, "text": "done " + body["action"]} if body["action"] != "commit" else {"ok": False, "error": "The PC user declined"}
        data = json.dumps(answer).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class Hub(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        shutil.rmtree(TMP, ignore_errors=True)

    def setUp(self):
        Handler.seen.clear()
        os.environ["HARKMCP_DISPATCH_URL"] = f"http://127.0.0.1:{self.server.server_port}/dispatch"
        os.environ["HARKMCP_CONFIRM_TOKEN"] = "confirm-token"
        os.environ["HARKMCP_SERVICE_ID"] = "svc"
        self.use("hub")

    def tearDown(self):
        hm.ACCESS.reset(self.token)
        for k in ("HARKMCP_DISPATCH_URL", "HARKMCP_CONFIRM_TOKEN", "HARKMCP_SERVICE_ID"):
            os.environ.pop(k, None)

    def use(self, role, permission="full", enabled=True):
        key = {"hash": hashlib.sha256(b"key").hexdigest(), "permission": permission, "enabled": enabled, "name": "统筹连接"}
        if role:
            key["role"] = role
        hm.save_config({"port": 1, "public_hostname": "", "keys": {"k": key}})
        if hasattr(self, "token"):
            hm.ACCESS.reset(self.token)
        self.token = hm.ACCESS.set({"id": "k", "hash": hashlib.sha256(b"key").hexdigest()})

    def names(self):
        return {t.name for t in asyncio.run(hm.mcp.list_tools())}

    def test_both_copies_are_identical(self):
        self.assertEqual(SCRIPT.read_bytes(), BUNDLED.read_bytes())

    def test_tools_list_depends_on_role(self):
        hub = self.names()
        self.assertTrue(hm.HUB_TOOLS <= hub)
        self.assertIn("hub_board", hub)
        for role in ("normal", None, "admin"):
            self.use(role)
            names = self.names()
            self.assertFalse(hm.HUB_TOOLS & names, role)
            self.assertIn("hub_board", names)
            self.assertIn("read_file", names)
        self.use("hub", enabled=False)
        self.assertFalse(hm.HUB_TOOLS & self.names())

    def test_normal_key_cannot_call_hub_tools_but_can_read_board(self):
        self.use("normal")
        for call in (lambda: hm.hub_task_list(), lambda: hm.hub_lock("acquire"), lambda: hm.hub_worktree_create("SP-20261120-01"),
                     lambda: hm.hub_commit("SP-20261120-01", "x"), lambda: hm.hub_pump()):
            with self.assertRaises(DENIED):
                call()
        self.assertEqual(Handler.seen, [])
        self.assertEqual(hm.hub_board(), "done board")
        self.use("normal", permission="none")
        with self.assertRaises(DENIED):
            hm.hub_board()

    def test_channel_request(self):
        self.assertEqual(hm.hub_task_create("开局平衡", "balance-v1", "claude", size="M", kind="balance"), "done task_create")
        path, auth, body = Handler.seen[-1]
        self.assertEqual((path, auth), ("/dispatch", "Bearer confirm-token"))
        self.assertEqual({k: body[k] for k in ("action", "key", "key_id", "service")}, {"action": "task_create", "key": "统筹连接", "key_id": "k", "service": "svc"})
        self.assertEqual(body["args"]["slug"], "balance-v1")
        self.assertEqual(body["args"]["estimate"], {"size": "M", "kind": "balance"})
        hm.hub_lock("acquire", "coordinator", 9999)
        self.assertEqual(Handler.seen[-1][2]["args"], {"op": "acquire", "name": "coordinator", "ttlMin": 240})
        hm.hub_task_update("SP-20261120-01", {"state": "ROUTED"}, expect_rev=3)
        self.assertEqual(Handler.seen[-1][2]["args"]["changes"], {"state": "ROUTED", "expectRev": 3})
        with self.assertRaises(DENIED):
            hm.hub_commit("SP-20261120-01", "msg")  # HarkTabs answered ok=false

    def test_argument_checks(self):
        for call in (lambda: hm.hub_task_create("t", "Bad_Slug", "claude"), lambda: hm.hub_task_create("t", "ok", "gpt"),
                     lambda: hm.hub_task_get("../x"), lambda: hm.hub_lock("steal"), lambda: hm.hub_commit("SP-20261120-01", ""),
                     lambda: hm.hub_quota("check", agent="x"), lambda: hm.hub_quota("record", agent="codex", used_pct=-1),
                     lambda: hm.hub_quota("nope"), lambda: hm.hub_task_update("SP-20261120-01", {})):
            with self.assertRaises(INVALID):
                call()
        self.assertEqual(Handler.seen, [])

    def test_run_and_quota_requests(self):
        self.assertIn("hub_run", hm.HUB_TOOLS)
        self.assertEqual(hm.hub_run("SP-20261120-01", "start", "实现开局缺口", resume=True), "done run_start")
        self.assertEqual(Handler.seen[-1][2]["args"], {"id": "SP-20261120-01", "prompt": "实现开局缺口", "resume": True})
        hm.hub_run("SP-20261120-01")
        self.assertEqual(Handler.seen[-1][2]["action"], "run_poll")
        hm.hub_run("SP-20261120-01", "cancel")
        self.assertEqual(Handler.seen[-1][2]["action"], "run_cancel")
        hm.hub_quota("check", agent="agy", size="S", model="Gemini 3 Pro")
        self.assertEqual(Handler.seen[-1][2]["args"], {"agent": "agy", "size": "S", "kind": "", "model": "Gemini 3 Pro"})
        hm.hub_run("SP-20261120-01", "start", "长" * 20000)  # 20000 个汉字仍在请求上限内
        self.assertEqual(len(Handler.seen[-1][2]["args"]["prompt"]), 20000)
        seen = len(Handler.seen)
        for call in (lambda: hm.hub_run("SP-20261120-01", "start", ""), lambda: hm.hub_run("SP-20261120-01", "start", "x" * 20001),
                     lambda: hm.hub_run("SP-20261120-01", "rm"), lambda: hm.hub_run("../x", "poll")):
            with self.assertRaises(INVALID):
                call()
        self.assertEqual(len(Handler.seen), seen)
        self.use("normal")
        with self.assertRaises(DENIED):
            hm.hub_run("SP-20261120-01", "start", "x")

    def test_fails_closed_without_harktabs(self):
        os.environ.pop("HARKMCP_DISPATCH_URL")
        with self.assertRaises(DENIED):
            hm.hub_task_list()
        os.environ["HARKMCP_DISPATCH_URL"] = "http://example.com/dispatch"
        with self.assertRaises(DENIED):
            hm.hub_board()


if __name__ == "__main__":
    unittest.main()
