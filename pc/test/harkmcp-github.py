"""HarkMCP GitHub account tools (github_*): URL / target checks, permission levels, tool switches, the HarkTabs channel.

Usage: python test/harkmcp-github.py   (from pc/; needs the mcp package from HarkMCP/requirements.txt)
"""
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

TMP = Path(tempfile.mkdtemp(prefix="harkmcp-gh-"))
os.environ["HARKMCP_HOME"] = str(TMP / "home")
for k in ("HARKMCP_CONFIRM_URL", "HARKMCP_CONFIRM_TOKEN", "HARKMCP_GITHUB_URL"):
    os.environ.pop(k, None)
SCRIPT = Path(__file__).resolve().parent.parent / "hark-mcp" / "hark_mcp.py"
BUNDLED = Path(__file__).resolve().parent.parent / "HarkMCP" / "hark_mcp.py"
spec = importlib.util.spec_from_file_location("hark_mcp_github_test", SCRIPT)
hm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hm)
DENIED = (PermissionError, hm.ToolError)
INVALID = (ValueError, hm.ToolError)
GH = ["github_list_accounts", "github_open_url", "github_read_page", "github_list_invitations", "github_respond_invitation"]


class Pure(unittest.TestCase):
    def test_both_copies_are_identical(self):
        self.assertEqual(SCRIPT.read_bytes(), BUNDLED.read_bytes())

    def test_url_only_github_com(self):
        self.assertEqual(hm.github_url_ok(" https://github.com/a/b?x=1 "), "https://github.com/a/b?x=1")
        self.assertEqual(hm.github_url_ok("https://github.com"), "https://github.com")
        for bad in ["http://github.com/", "https://gist.github.com/", "https://api.github.com/user", "https://github.com.evil.com/",
                    "https://u:p@github.com/", "https://github.com:8443/", "https://github.com:x/", "https://github.com\\@evil.com",
                    "javascript:alert(1)", "https://github.com/a b", "", "https://evil.com/https://github.com/", None, 5]:
            with self.assertRaises(ValueError, msg=repr(bad)):
                hm.github_url_ok(bad)

    def test_targets(self):
        self.assertEqual(hm.github_target_ok("SmileElaina/HarkTabs"), "SmileElaina/HarkTabs")
        self.assertEqual(hm.github_target_ok("org:acme"), "org:acme")
        self.assertEqual(hm.github_target_ok("orgs/acme"), "org:acme")
        self.assertEqual(hm.github_target_ok("https://github.com/orgs/acme/invitation"), "org:acme")
        self.assertEqual(hm.github_target_ok("https://github.com/a/b/invitations"), "a/b")
        for bad in ["", "a", "a/b/c", "../x", "a/..", "a/b.git", "orgs/x/y", "https://github.com/a/b", "https://evil.com/a/b/invitations", None]:
            with self.assertRaises(ValueError, msg=repr(bad)):
                hm.github_target_ok(bad)

    def test_account_ids(self):
        self.assertEqual(hm.github_account_ok("github-2"), "github-2")
        self.assertEqual(hm.github_account_ok(""), "")
        for bad in ["mail-1", "github-x", "../github", "chatgpt"]:
            with self.assertRaises(ValueError):
                hm.github_account_ok(bad)

    def test_levels_and_defaults(self):
        self.assertEqual(set(hm.GITHUB_TOOL_LEVELS), set(GH))
        self.assertEqual(hm.GITHUB_TOOL_LEVELS["github_respond_invitation"], "full")
        for name in GH:
            self.assertIs(hm.TOOL_DEFAULTS[name], False)
            self.assertIs(hm.tool_enabled({}, name), False)


class Handler(http.server.BaseHTTPRequestHandler):
    seen = []

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Handler.seen.append((self.path, self.headers.get("Authorization"), body))
        answer = {"ok": True, "text": "done " + body["action"]} if body.get("action") != "respond" or body.get("op") == "accept" \
            else {"ok": False, "error": "The PC user declined"}
        data = json.dumps(answer).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *args):
        pass


class Tools(unittest.TestCase):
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
        os.environ["HARKMCP_GITHUB_URL"] = f"http://127.0.0.1:{self.server.server_port}/github"
        os.environ["HARKMCP_CONFIRM_TOKEN"] = "confirm-token"
        os.environ["HARKMCP_SERVICE_ID"] = "svc"
        self.use("full", {name: True for name in GH})

    def tearDown(self):
        hm.ACCESS.reset(self.token)
        for k in ("HARKMCP_GITHUB_URL", "HARKMCP_CONFIRM_TOKEN", "HARKMCP_SERVICE_ID"):
            os.environ.pop(k, None)

    def use(self, permission, tools):
        hm.save_config({"port": 1, "public_hostname": "", "tools": tools, "keys": {
            "k": {"hash": hashlib.sha256(b"key").hexdigest(), "permission": permission, "enabled": True, "name": "测试连接"}}})
        if hasattr(self, "token"):
            hm.ACCESS.reset(self.token)
        self.token = hm.ACCESS.set({"id": "k", "hash": hashlib.sha256(b"key").hexdigest()})

    def test_switched_off_by_default(self):
        self.use("full", {})
        for call in (lambda: hm.github_list_accounts(), lambda: hm.github_open_url("github", "https://github.com/")):
            with self.assertRaises(DENIED):
                call()
        self.assertEqual(Handler.seen, [])

    def test_levels(self):
        self.use("read", {name: True for name in GH})
        self.assertEqual(hm.github_list_accounts(), "done accounts")
        self.assertEqual(hm.github_read_page("github", "https://github.com/a/b", 999999), "done read")
        self.assertEqual(Handler.seen[-1][2]["max_chars"], 60000)
        with self.assertRaises(DENIED):
            hm.github_respond_invitation("github", "a/b", "accept")
        self.use("none", {name: True for name in GH})
        with self.assertRaises(DENIED):
            hm.github_list_accounts()

    def test_channel_request(self):
        self.assertEqual(hm.github_open_url("github-2", "https://github.com/a/b"), "done open")
        path, auth, body = Handler.seen[-1]
        self.assertEqual((path, auth), ("/github", "Bearer confirm-token"))
        self.assertEqual({k: body[k] for k in ("action", "key", "key_id", "service", "account", "url")},
                         {"action": "open", "key": "测试连接", "key_id": "k", "service": "svc", "account": "github-2", "url": "https://github.com/a/b"})
        self.assertEqual(hm.github_list_invitations("github", "a/b, org:acme ,"), "done invitations")
        self.assertEqual(Handler.seen[-1][2]["check"], ["a/b", "org:acme"])
        self.assertEqual(hm.github_respond_invitation("github", "a/b", "ACCEPT"), "done respond")
        self.assertEqual(Handler.seen[-1][2]["op"], "accept")
        with self.assertRaises(DENIED):  # HarkTabs said no (e.g. the PC user declined)
            hm.github_respond_invitation("github", "a/b", "decline")

    def test_bad_input_never_reaches_harktabs(self):
        for call in (lambda: hm.github_open_url("github", "https://evil.com/"), lambda: hm.github_read_page("github", "http://github.com/"),
                     lambda: hm.github_respond_invitation("github", "a/b", "merge"), lambda: hm.github_respond_invitation("github", "a", "accept"),
                     lambda: hm.github_open_url("mail-1", "https://github.com/")):
            with self.assertRaises(INVALID):
                call()
        self.assertEqual(Handler.seen, [])

    def test_fails_closed_without_harktabs(self):
        for url in ("", "http://example.com/github", f"http://127.0.0.1:{self.server.server_port}/confirm", "https://127.0.0.1/github"):
            os.environ["HARKMCP_GITHUB_URL"] = url
            with self.assertRaises(DENIED):
                hm.github_list_accounts()
        self.assertEqual(Handler.seen, [])


if __name__ == "__main__":
    unittest.main()
