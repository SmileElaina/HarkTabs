"""File access levels (受限 / 沙箱模式 / 完全访问), the always-deny list and app control for HarkMCP.

Needs the HarkMCP Python dependencies (mcp). Uses temporary folders only; never touches real keys, real
browser profiles or real windows (the Windows helper is replaced by a fake, except for a harmless self-test).
Usage (from pc/): python test/harkmcp-sandbox.py      (set NO_PROXY=127.0.0.1 when a proxy is configured)
"""
import base64
import hashlib
import http.server
import importlib.util
import json
import os
import shutil
import stat
import subprocess
import tempfile
import threading
import time
import unittest
from pathlib import Path

TMP = Path(os.path.realpath(tempfile.mkdtemp(prefix="harkmcp-sb-")))  # long path: Windows runners give an 8.3 short TEMP
os.environ["HARKMCP_HOME"] = str(TMP / "home")
os.environ["HARKMCP_PROTECTED"] = str(TMP / "harktabs-data")
# A fake Windows user profile: the deny list is built from these variables.
FAKE_HOME = TMP / "user"
os.environ["USERPROFILE"] = str(FAKE_HOME)
os.environ["APPDATA"] = str(FAKE_HOME / "AppData" / "Roaming")
os.environ["LOCALAPPDATA"] = str(FAKE_HOME / "AppData" / "Local")
# The fake Windows folder is given to hark_mcp through env_path only (patched below): on Windows the real
# SystemRoot must stay in os.environ, or Winsock (asyncio, sockets) and PowerShell fail to start.
FAKE_SYSROOT = TMP / "Windows"
os.environ["HARKTABS_PID"] = "424242"
os.environ["HARKTABS_EXE"] = r"C:\Program Files\HarkTabs\HarkTabs.exe"
for k in ("HARKMCP_CONFIRM_URL", "HARKMCP_CONFIRM_TOKEN"):
    os.environ.pop(k, None)
SCRIPT = Path(__file__).resolve().parent.parent / "hark-mcp" / "hark_mcp.py"
spec = importlib.util.spec_from_file_location("hark_mcp_sandbox_under_test", SCRIPT)
hm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hm)
_real_env_path = hm.env_path
hm.env_path = lambda name: FAKE_SYSROOT if name == "SystemRoot" else _real_env_path(name)
DENIED = (PermissionError, hm.ToolError)
INVALID = (ValueError, hm.ToolError)
CASES = json.loads((Path(__file__).resolve().parent / "app-control-cases.json").read_text(encoding="utf-8"))


def can_symlink(target: Path, link: Path, directory=True) -> bool:
    try:
        link.symlink_to(target, target_is_directory=directory)
        return True
    except (OSError, NotImplementedError):
        return False


class Base(unittest.TestCase):
    level = "sandbox"

    def setUp(self):
        self.base = Path(tempfile.mkdtemp(dir=TMP))
        self.rw = self.base / "rw"
        self.ro = self.base / "ro"
        self.outside = self.base / "outside"
        for d in (self.rw, self.ro, self.outside, TMP / "harktabs-data", TMP / "Windows" / "System32"):
            d.mkdir(parents=True, exist_ok=True)
        (self.rw / "a.txt").write_text("alpha\n", encoding="utf-8")
        (self.ro / "r.txt").write_text("read only\n", encoding="utf-8")
        (self.outside / "notes.txt").write_text("personal notes\n", encoding="utf-8")
        # fake secrets
        self.ssh = FAKE_HOME / ".ssh"
        self.ssh.mkdir(parents=True, exist_ok=True)
        (self.ssh / "id_ed25519").write_text("PRIVATE KEY", encoding="utf-8")
        self.chrome = FAKE_HOME / "AppData" / "Local" / "Google" / "Chrome" / "User Data" / "Default"
        self.chrome.mkdir(parents=True, exist_ok=True)
        (self.chrome / "Cookies").write_bytes(b"cookie db")
        (self.chrome / "Preferences").write_text("{}", encoding="utf-8")
        self.cfg = {"port": 1, "public_hostname": "", "file_access": self.level, "keys": {
            "k": {"hash": hashlib.sha256(b"key").hexdigest(), "permission": "full", "enabled": True, "name": "测试连接"}},
            "workspaces": [{"path": str(self.rw), "mode": "write"}, {"path": str(self.ro), "mode": "read"}]}
        self.save()
        self.token = hm.ACCESS.set({"id": "k", "hash": hashlib.sha256(b"key").hexdigest()})
        # fake HarkTabs confirm channel
        self.answers, self.seen = [], []
        test = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(handler):
                test.seen.append(json.loads(handler.rfile.read(int(handler.headers["Content-Length"]))))
                body = json.dumps({"approved": test.answers.pop(0) if test.answers else False}).encode()
                handler.send_response(200)
                handler.send_header("Content-Type", "application/json")
                handler.end_headers()
                handler.wfile.write(body)

            def log_message(self, *_):
                pass
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        hm.ACCESS.reset(self.token)
        self.server.shutdown()
        self.server.server_close()
        for k in ("HARKMCP_CONFIRM_URL", "HARKMCP_CONFIRM_TOKEN"):
            os.environ.pop(k, None)
        shutil.rmtree(self.base, ignore_errors=True)

    def save(self):
        hm.save_config(self.cfg)

    def connect(self):
        os.environ["HARKMCP_CONFIRM_URL"] = f"http://127.0.0.1:{self.server.server_port}/confirm"
        os.environ["HARKMCP_CONFIRM_TOKEN"] = "confirm-token"

    def audit_lines(self):
        path = hm.LOG_DIR / "commands.log"
        return [json.loads(x) for x in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


class Levels(unittest.TestCase):
    def test_missing_level_is_restricted_but_new_config_is_sandbox(self):
        self.assertEqual(hm.file_access({}), "restricted")
        self.assertEqual(hm.file_access({"file_access": "yolo"}), "restricted")
        self.assertEqual(hm.file_access({"file_access": "full"}), "full")
        saved = hm.CONFIG_PATH.read_bytes() if hm.CONFIG_PATH.exists() else None
        try:
            if saved is not None:
                hm.CONFIG_PATH.unlink()
            self.assertEqual(hm.load_config()["file_access"], "sandbox", "brand-new install")
            hm.CONFIG_PATH.write_text(json.dumps({"keys": {}}), encoding="utf-8")
            self.assertNotIn("file_access", hm.load_config(), "existing config is not widened by the script")
        finally:
            if saved is not None:
                hm.CONFIG_PATH.write_bytes(saved)

    def test_app_names_shared_cases(self):
        for raw, expected in CASES["names"]:
            self.assertEqual(hm.app_name(raw), expected, raw)
        cfg = {"app_control": {"apps": ["Antigravity", "antigravity.exe", "cmd.exe", 5, "Code"], "confirm_input": "yes"}}
        self.assertEqual(hm.app_control(cfg), {"apps": ["antigravity.exe", "code.exe"], "confirm_input": False, "ask": True, "sensitive_keys": []})
        self.assertEqual(hm.app_control({}), {"apps": [], "confirm_input": False, "ask": True, "sensitive_keys": []})
        self.assertEqual(hm.app_control({"app_control": {"apps": ["vmconnect.exe"], "sensitive_keys": ["VMConnect", "code.exe", "cmd.exe"]}})["sensitive_keys"], ["vmconnect.exe"])
        self.assertFalse(hm.app_control({"app_control": {"ask": False}})["ask"])
        self.assertEqual(hm.app_name("cmd", terminals=True), "cmd.exe")
        self.assertIsNone(hm.app_name("HarkTabs.exe", terminals=True))
        self.assertIsNone(hm.app_name("regedit", terminals=True))

    def test_new_tools_default_off(self):
        for name in ("list_windows", "focus_window", "screenshot_window", "read_window_text", "type_text", "send_keys"):
            self.assertFalse(hm.tool_enabled({}, name), name)


class Sandbox(Base):
    level = "sandbox"

    def test_reads_whole_disk(self):
        self.assertIn("personal notes", hm.read_file(str(self.outside / "notes.txt")))
        self.assertIn("notes.txt", hm.list_dir(str(self.outside)))
        self.assertIn("notes.txt:1:", hm.search_text("personal", str(self.outside)))
        self.assertIn("notes.txt", hm.search_files("*.txt", str(self.outside)))
        self.assertIn("outside the workspaces", hm.file_info(str(self.outside / "notes.txt")))
        self.assertIn("沙箱模式", hm.list_projects())

    def test_write_inside_read_write_workspace_needs_no_dialog(self):
        hm.write_file(str(self.rw / "b.txt"), "x")
        hm.edit_file(str(self.rw / "a.txt"), "alpha", "beta")
        hm.create_folder(str(self.rw / "d"))
        hm.move_path(str(self.rw / "b.txt"), str(self.rw / "d" / "b.txt"))
        hm.delete_path(str(self.rw / "d"))
        self.assertEqual(self.seen, [])

    def test_write_outside_without_harktabs_fails_closed(self):
        with self.assertRaisesRegex(DENIED, "not available"):
            hm.write_file(str(self.outside / "new.txt"), "x")
        self.assertFalse((self.outside / "new.txt").exists())
        with self.assertRaisesRegex(DENIED, "needs approval"):
            hm.locate(str(self.outside / "new.txt"), write=True)  # callers that forget approve_writes fail closed

    def test_write_outside_asks_and_respects_answer(self):
        self.connect()
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.write_file(str(self.outside / "new.txt"), "内容 preview")
        self.assertFalse((self.outside / "new.txt").exists())
        body = self.seen[-1]
        self.assertEqual(body["kind"], "file_write")
        self.assertEqual(body["op"], "write_file")
        self.assertEqual([Path(p) for p in body["paths"]], [(self.outside / "new.txt").resolve()])
        self.assertEqual(body["preview"], "内容 preview")
        self.assertEqual(body["key"], "测试连接")
        self.assertEqual(body["key_id"], "k")  # HarkTabs routes the approval card by key id
        self.answers = [True]
        self.assertIn("Wrote", hm.write_file(str(self.outside / "new.txt"), "ok"))
        self.assertEqual((self.outside / "new.txt").read_text(), "ok")
        log = self.audit_lines()[-1]
        self.assertEqual((log["how"], log["kind"]), ("approved", "write_file"))
        # read-only workspace: asks too
        self.answers = [True]
        hm.edit_file(str(self.ro / "r.txt"), "read only", "changed")
        self.assertEqual(self.seen[-1]["op"], "edit_file")
        self.assertIn("- read only", self.seen[-1]["preview"])
        self.assertEqual((self.ro / "r.txt").read_text(), "changed\n")

    def test_move_asks_once_for_both_ends_and_delete_asks(self):
        self.connect()
        (self.outside / "m.txt").write_text("m", encoding="utf-8")
        self.answers = [True]
        hm.move_path(str(self.outside / "m.txt"), str(self.ro / "m.txt"))
        self.assertEqual(len(self.seen), 1)
        self.assertEqual(len(self.seen[-1]["paths"]), 2)
        self.answers = [True]
        hm.move_path(str(self.ro / "m.txt"), str(self.rw / "m.txt"))
        self.assertEqual(len(self.seen[-1]["paths"]), 1, "only the end outside read-write workspaces is listed")
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.delete_path(str(self.outside / "notes.txt"))
        self.assertTrue((self.outside / "notes.txt").exists())
        self.answers = [True]
        self.assertIn("Moved", hm.delete_path(str(self.outside / "notes.txt")))
        self.assertFalse((self.outside / "notes.txt").exists())
        self.assertEqual(self.seen[-1]["op"], "delete_path")

    def test_commands_still_need_read_write_workspace(self):
        self.cfg["tools"] = {"run_command": True}
        self.cfg["commands"] = {"approval": "all"}
        self.save()
        with self.assertRaisesRegex(DENIED, "only run inside read-write"):
            hm.run_command("echo hi", str(self.outside))
        with self.assertRaisesRegex(DENIED, "only run inside read-write"):
            hm.run_command("echo hi", str(self.ro))

    def test_relative_path_without_workspaces(self):
        self.cfg["workspaces"] = []
        self.save()
        with self.assertRaisesRegex(DENIED, "full path"):
            hm.read_file("notes.txt")
        self.assertIn("personal", hm.read_file(str(self.outside / "notes.txt")))

    def test_hard_link_outside_workspaces_not_read(self):
        link = self.outside / "alias.txt"
        try:
            os.link(self.chrome / "Preferences", link)
        except OSError:
            self.skipTest("hard links not available")
        with self.assertRaisesRegex(DENIED, "hard links"):
            hm.read_file(str(link))
        self.assertEqual(hm.search_text("{}", str(self.outside)), "No matches.")


class Full(Base):
    level = "full"

    def test_writes_anywhere_without_dialog_and_audits(self):
        hm.write_file(str(self.outside / "new.txt"), "x")
        hm.edit_file(str(self.ro / "r.txt"), "read only", "edited")
        hm.move_path(str(self.outside / "new.txt"), str(self.outside / "moved.txt"))
        hm.delete_path(str(self.outside / "moved.txt"))
        self.assertEqual(self.seen, [])
        kinds = [(x["how"], x["kind"]) for x in self.audit_lines()[-4:]]
        self.assertEqual(kinds, [("full", "write_file"), ("full", "edit_file"), ("full", "move_path"), ("full", "delete_path")])

    def test_critical_and_system_folders(self):
        with self.assertRaisesRegex(DENIED, "system folder|always blocked"):
            hm.delete_path(str(FAKE_HOME))
        with self.assertRaisesRegex(DENIED, "Windows folder"):
            hm.write_file(str(TMP / "Windows" / "System32" / "evil.dll"), "x")
        self.assertIn("System32", hm.list_dir(str(TMP / "Windows")), "reading the Windows folder is fine")


class DenyList(Base):
    level = "full"

    def test_secrets_blocked_at_every_level(self):
        for level in ("restricted", "sandbox", "full"):
            self.cfg["file_access"] = level
            self.cfg["workspaces"] = [{"path": str(FAKE_HOME), "mode": "write"}]
            self.save()
            for bad in (self.ssh / "id_ed25519", self.chrome / "Cookies", self.chrome / "Preferences",
                        hm.CONFIG_PATH, TMP / "harktabs-data" / "x.json"):
                with self.assertRaises(DENIED, msg=f"{level}: {bad}"):
                    hm.read_file(str(bad))
            with self.assertRaises(DENIED, msg=level):
                hm.write_file(str(self.ssh / "authorized_keys"), "attacker key")
            self.assertFalse((self.ssh / "authorized_keys").exists())
            with self.assertRaises(DENIED, msg=level):
                hm.delete_path(str(self.ssh))
            listing = hm.list_dir(str(FAKE_HOME), depth=4)
            self.assertNotIn("id_ed25519", listing, level)
            self.assertNotIn("Cookies", listing, level)
            self.assertNotIn("PRIVATE", hm.search_text("PRIVATE", str(FAKE_HOME)), level)

    def test_blocked_names_anywhere(self):
        (self.outside / "Login Data").write_bytes(b"x")
        (self.outside / ".git-credentials").write_text("https://u:token@github.com", encoding="utf-8")
        with self.assertRaisesRegex(DENIED, "always blocked"):
            hm.read_file(str(self.outside / "Login Data"))
        with self.assertRaisesRegex(DENIED, "always blocked"):
            hm.read_file(str(self.outside / ".git-credentials"))
        self.assertNotIn("token", hm.search_text("token", str(self.outside)))

    def test_links_into_denied_places(self):
        if not can_symlink(self.ssh, self.rw / "ssh-link"):
            self.skipTest("symlinks not available")
        with self.assertRaisesRegex(DENIED, "always blocked"):
            hm.read_file(str(self.rw / "ssh-link" / "id_ed25519"))
        (self.rw / "key-link").symlink_to(self.ssh / "id_ed25519")
        with self.assertRaisesRegex(DENIED, "always blocked"):
            hm.read_file(str(self.rw / "key-link"))
        with self.assertRaisesRegex(DENIED, "always blocked"):
            hm.write_file(str(self.rw / "ssh-link" / "authorized_keys"), "x")
        self.assertNotIn("id_ed25519", hm.list_dir(str(self.rw), depth=3))
        # a link inside a denied folder pointing out is still refused (checked on the path as given, too)
        (self.ssh / "out-link").symlink_to(self.outside / "notes.txt")
        try:
            with self.assertRaisesRegex(DENIED, "always blocked"):
                hm.read_file(str(self.ssh / "out-link"))
        finally:
            (self.ssh / "out-link").unlink()
        # "..": a lexical escape into the denied folder
        with self.assertRaisesRegex(DENIED, "always blocked"):
            hm.read_file(str(self.rw / ".." / ".." / "user" / ".ssh" / "id_ed25519"))

    def test_denied_folder_that_is_itself_a_link(self):
        real = self.outside / "real-aws"
        real.mkdir()
        (real / "credentials").write_text("aws secret", encoding="utf-8")
        aws = FAKE_HOME / ".aws"
        if aws.exists() or aws.is_symlink():
            aws.unlink() if aws.is_symlink() else shutil.rmtree(aws)
        if not can_symlink(real, aws):
            self.skipTest("symlinks not available")
        hm.DENY_CACHE["key"] = None  # the deny list is cached for a second
        try:
            with self.assertRaisesRegex(DENIED, "always blocked"):
                hm.read_file(str(real / "credentials"))
        finally:
            aws.unlink()

    def test_deny_list_contents(self):
        keys = {hm.path_key(p) for p in hm.denied_paths()}
        for p in (FAKE_HOME / ".ssh", FAKE_HOME / "AppData" / "Roaming" / "HarkTabs",
                  FAKE_HOME / "AppData" / "Local" / "Microsoft" / "Edge", FAKE_HOME / "AppData" / "Roaming" / "Mozilla",
                  FAKE_HOME / "AppData" / "Roaming" / "Microsoft" / "Credentials", FAKE_HOME / ".git-credentials",
                  TMP / "Windows" / "System32" / "config"):
            self.assertIn(hm.path_key(p), keys, p)


class FakeHelper:
    """Stands in for the PowerShell helper: records requests, answers like the real one."""

    def __init__(self):
        self.requests = []
        self.windows = [
            {"hwnd": 1001, "pid": 77, "exe": "antigravity.exe", "title": "Antigravity - 项目 A", "minimized": False},
            {"hwnd": 1002, "pid": 424242, "exe": "antigravity.exe", "title": "pretend HarkTabs pid"},
            {"hwnd": 1003, "pid": 88, "exe": "chrome.exe", "title": "Bank"},
        ]
        self.error = None
        self.window_override = None

    def __call__(self, request, timeout, exe="", script=None):
        self.requests.append(request)
        if self.error:
            return self.error
        if request["op"] == "list":
            return {"windows": self.windows, "hidden": 3}
        window = self.window_override or next((w for w in self.windows if w["hwnd"] == request.get("hwnd")), self.windows[0])
        out = {"window": window}
        if request["op"] == "screenshot":
            out.update(png=base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode(), width=800, height=600)
        if request["op"] == "text":
            out.update(text="[Document] Task finished", elements=3, truncated=False)
        if request["op"] == "type":
            out["typed"] = 1
        if request["op"] == "keys":
            out["sent"] = len(request["combos"])
        return out


class AppControl(Base):
    level = "restricted"
    TOOLS = ("list_windows", "focus_window", "screenshot_window", "read_window_text", "type_text", "send_keys")

    def setUp(self):
        super().setUp()
        hm.APP_GRANTS.clear()
        self.fake = FakeHelper()
        self.real = hm.run_appctl
        hm.run_appctl = self.fake

    def tearDown(self):
        hm.run_appctl = self.real
        super().tearDown()

    def enable(self, apps=("Antigravity.exe",), confirm=False, ask=False):
        self.cfg["tools"] = {t: True for t in self.TOOLS}
        self.cfg["app_control"] = {"apps": list(apps), "confirm_input": confirm, "ask": ask}
        self.save()

    def test_off_by_default_and_needs_apps(self):
        with self.assertRaisesRegex(DENIED, "switched off"):
            hm.list_windows()
        self.enable(apps=())
        with self.assertRaisesRegex(DENIED, "No apps"):
            hm.list_windows()
        self.enable(apps=("cmd.exe", "HarkTabs.exe"))
        with self.assertRaisesRegex(DENIED, "No apps"):
            hm.type_text(1001, "dir")
        self.assertEqual(self.fake.requests, [], "nothing reached the helper")

    def test_needs_full_permission(self):
        self.enable()
        self.cfg["keys"]["k"]["permission"] = "write"
        self.save()
        with self.assertRaisesRegex(DENIED, "does not allow"):
            hm.list_windows()

    def test_list_filters_and_guard_is_sent(self):
        self.enable()
        out = hm.list_windows()
        self.assertIn("Antigravity - 项目 A", out)
        self.assertNotIn("Bank", out, "a window of another app is dropped even if the helper returned it")
        self.assertNotIn("pretend HarkTabs pid", out, "HarkTabs' pid is never listed")
        req = self.fake.requests[-1]
        self.assertEqual(req["allow"], ["antigravity.exe"])
        self.assertIn("harktabs.exe", req["never"])
        self.assertNotIn("cmd.exe", req["never"], "terminals are not on the never list; they are not on the allow list either")
        self.assertNotIn("cmd.exe", req["allow"])
        self.assertIn(424242, req["deny_pids"])
        self.assertIn(os.getpid(), req["deny_pids"])
        self.assertEqual(req["deny_paths"], [os.environ["HARKTABS_EXE"]])

    def test_type_text_chinese_newlines_and_audit(self):
        self.enable()
        out = hm.type_text(1001, "请修复登录页\n第二行", submit=True)
        self.assertIn("pressed Enter", out)
        req = self.fake.requests[-1]
        self.assertEqual(req["op"], "type")
        self.assertEqual(req["hwnd"], 1001)
        self.assertEqual(req["parts"], [{"text": "请修复登录页"}, {"key": 13, "mods": [16]}, {"text": "第二行"},
                                        {"key": 13, "mods": []}])
        self.assertEqual(len(self.fake.requests), 1, "no extra helper call when 每次输入前确认 is off")
        log = self.audit_lines()[-1]
        self.assertEqual(log["kind"], "type_text")
        self.assertIn("请修复登录页", log["command"])
        self.assertEqual(hm.type_parts("a\nb", newline="enter")[1], {"key": 13, "mods": []})
        long = "x" * 450
        self.assertEqual([len(p["text"]) for p in hm.type_parts(long)], [200, 200, 50])
        for bad in ("", "a\x1bb", "x" * (hm.MAX_TYPE_CHARS + 1)):
            with self.assertRaises(INVALID):
                hm.type_text(1001, bad)
        with self.assertRaises(INVALID):
            hm.type_text(1001, "x", newline="ctrl+enter")
        for bad in (0, -1, True, "1001"):
            with self.assertRaises(INVALID):
                hm.focus_window(bad)

    def test_helper_refusals_and_defence_in_depth(self):
        self.enable()
        self.fake.error = {"error": "The app 'chrome.exe' is not on the HarkTabs app control list.", "code": "not_allowed"}
        with self.assertRaisesRegex(DENIED, "not on the HarkTabs app control list"):
            hm.type_text(1003, "hi")
        self.fake.error = {"error": "Another window came to the front; stopped after 3 characters.", "code": "focus_lost"}
        with self.assertRaisesRegex(hm.ToolError, "came to the front"):
            hm.type_text(1001, "hello")
        self.fake.error = None
        self.fake.window_override = {"hwnd": 1003, "pid": 88, "exe": "chrome.exe", "title": "Bank"}
        with self.assertRaisesRegex(DENIED, "allowed app"):
            hm.read_window_text(1003)
        self.fake.window_override = {"hwnd": 1002, "pid": 424242, "exe": "antigravity.exe", "title": "x"}
        with self.assertRaisesRegex(DENIED, "allowed app"):
            hm.focus_window(1002)

    def test_confirm_before_input(self):
        self.enable(confirm=True)
        with self.assertRaisesRegex(DENIED, "not available"):
            hm.type_text(1001, "hi")
        self.connect()
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.send_keys(1001, "ctrl+enter")
        self.assertEqual([r["op"] for r in self.fake.requests], ["info", "info"], "declined: nothing typed")
        self.assertEqual(self.seen[-1]["kind"], "app_input")
        self.assertEqual(self.seen[-1]["command"], "ctrl+enter")
        self.assertEqual(self.seen[-1]["exe"], "antigravity.exe")
        self.answers = [True]
        hm.type_text(1001, "继续")
        self.assertEqual(self.fake.requests[-1]["op"], "type")

    def test_sensitive_keys_always_ask(self):
        self.enable(confirm=False)
        with self.assertRaisesRegex(DENIED, "not available"):
            hm.send_keys(1001, "win+r")
        self.connect()
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.send_keys(1001, "ctrl+shift+esc")
        self.assertNotIn("keys", [r["op"] for r in self.fake.requests], "declined: nothing sent")
        self.assertEqual(self.seen[-1]["kind"], "app_input")
        self.assertEqual(self.seen[-1]["sensitive"], ["ctrl+shift+esc"])
        self.answers = [True]
        self.assertIn("Sent 2", hm.send_keys(1001, "win+r, enter"))
        self.assertEqual(self.seen[-1]["sensitive"], ["win+r"])
        before = len(self.seen)
        hm.send_keys(1001, "enter")
        self.assertEqual(len(self.seen), before, "plain keys with confirm off: no dialog")
        self.cfg["app_control"]["sensitive_keys"] = ["antigravity.exe"]
        self.save()
        self.assertIn("Sent 1", hm.send_keys(1001, "win+r"))
        self.assertEqual(len(self.seen), before, "trusted app: sensitive keys without a dialog")

    def test_ask_mode_lists_everything_and_asks_once(self):
        self.enable(apps=(), ask=True)
        self.fake.windows.append({"hwnd": 1004, "pid": 99, "exe": "cmd.exe", "title": "C:\\Windows\\system32\\cmd.exe"})
        self.fake.windows.append({"hwnd": 1005, "pid": 98, "exe": "harktabs.exe", "title": "HarkTabs"})
        out = hm.list_windows()
        self.assertEqual(self.fake.requests[-1]["allow"], ["*"])
        self.assertIn("Bank", out)
        self.assertIn("asks the PC user first", out)
        self.assertIn("terminal: every input is confirmed", out)
        self.assertNotIn("HarkTabs  [", out, "never-controllable apps are not listed even when peeking")
        self.assertNotIn("pretend HarkTabs pid", out)
        with self.assertRaisesRegex(DENIED, "not available"):
            hm.read_window_text(1003)
        self.connect()
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.read_window_text(1003)
        self.assertEqual(self.seen[-1]["kind"], "app_access")
        self.assertEqual(self.seen[-1]["exe"], "chrome.exe")
        self.assertEqual(self.seen[-1]["op"], "app")
        self.assertNotIn("text", [r["op"] for r in self.fake.requests], "declined: nothing read")
        self.answers = [True]
        self.assertIn("Task finished", hm.read_window_text(1003))
        self.assertEqual(self.fake.requests[-1]["allow"], ["chrome.exe"])
        asked = len(self.seen)
        hm.screenshot_window(1003)
        self.assertEqual(len(self.seen), asked, "approved for 30 minutes: no second dialog")
        hm.APP_GRANTS["chrome.exe"] = time.monotonic() - 1
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.focus_window(1003)

    def test_terminal_always_confirms_every_input(self):
        self.enable(apps=("Antigravity.exe",), ask=True, confirm=False)
        self.fake.windows.append({"hwnd": 1004, "pid": 99, "exe": "cmd.exe", "title": "cmd"})
        self.connect()
        self.answers = [True, False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.type_text(1004, "del /s *", submit=True)
        self.assertEqual([x["kind"] for x in self.seen[-2:]], ["app_access", "app_input"])
        self.assertEqual(self.seen[-2]["op"], "terminal")
        self.assertIs(self.seen[-1]["terminal"], True)
        self.assertNotIn("type", [r["op"] for r in self.fake.requests])
        self.answers = [True]
        hm.type_text(1004, "dir")
        self.assertEqual(self.seen[-1]["kind"], "app_input", "granted terminal: still one dialog per input")
        self.assertEqual(self.fake.requests[-1]["op"], "type")
        n = len(self.seen)
        hm.type_text(1001, "继续")
        self.assertEqual(len(self.seen), n, "listed app with 每次输入前确认 off: no dialog")

    def test_list_only_mode_never_asks(self):
        self.enable(apps=("Antigravity.exe",), ask=False)
        self.connect()
        self.fake.error = {"error": "The app 'chrome.exe' is not on the HarkTabs app control list.", "code": "not_allowed"}
        with self.assertRaisesRegex(DENIED, "not on the HarkTabs app control list"):
            hm.read_window_text(1003)
        self.assertEqual(self.seen, [])

    def test_keys(self):
        self.assertEqual(hm.parse_keys("ctrl+shift+p"), [[{"vk": 0x11, "ext": 0}, {"vk": 0x10, "ext": 0}, {"vk": 0x50, "ext": 0}]])
        self.assertEqual(hm.parse_keys("ctrl+a, delete"), [[{"vk": 0x11, "ext": 0}, {"vk": 0x41, "ext": 0}], [{"vk": 0x2E, "ext": 1}]])
        self.assertEqual(len(hm.parse_keys("down down enter")), 3)
        self.assertEqual(hm.parse_keys("F5"), [[{"vk": 0x74, "ext": 0}]])
        for sensitive in ("win+r", "lwin", "win", "start", "alt+tab", "alt+f4", "ctrl+esc", "ctrl+shift+esc", "alt+space", "apps"):
            combos, flagged = hm.parse_keys(sensitive, with_sensitive=True)
            self.assertEqual(flagged, [sensitive], msg=sensitive)
        self.assertEqual(hm.parse_keys("win+r"), [[{"vk": 0x5B, "ext": 1}, {"vk": 0x52, "ext": 0}]])
        self.assertEqual(hm.parse_keys("ctrl+a, enter", with_sensitive=True)[1], [])
        self.assertEqual(hm.parse_keys("ctrl+alt+end", with_sensitive=True)[1], [])
        with self.assertRaisesRegex(DENIED, "ctrl\\+alt\\+end"):
            hm.parse_keys("ctrl+alt+delete")
        for bad in ("", "ctrl", "ctrl+", "hyper+x", "a+b", ", ,"):
            with self.assertRaises((ValueError, PermissionError), msg=bad):
                hm.parse_keys(bad)
        with self.assertRaises(ValueError):
            hm.parse_keys(" ".join(["a"] * (hm.MAX_COMBOS + 1)))
        self.enable()
        self.assertIn("Sent 2", hm.send_keys(1001, "ctrl+a, delete"))

    def test_screenshot_and_text(self):
        self.enable()
        out = hm.screenshot_window(1001, max_width=10)
        self.assertIsInstance(out[1], hm.Image)
        self.assertIn("800x600", out[0])
        self.assertEqual(self.fake.requests[-1]["max_width"], 400)
        text = hm.screenshot_window(1001, max_width=1000, as_text=True)
        self.assertIsInstance(text, str)
        self.assertIn("data:image/png;base64,iVBOR", text)
        self.assertIn("Task finished", hm.read_window_text(1001))
        self.fake.windows[0] = dict(self.fake.windows[0])
        self.fake.error = None


class Helper(unittest.TestCase):
    def test_not_windows_and_timeout(self):
        if os.name != "nt":
            with self.assertRaisesRegex(OSError, "only works on Windows"):
                hm.run_appctl({"op": "list"}, 5)
        hang = TMP / ("hang.cmd" if os.name == "nt" else "hang.sh")
        if os.name == "nt":
            self.skipTest("timeout covered on other systems")
        hang.write_text("#!/bin/sh\nexec sleep 30\n", encoding="utf-8")
        hang.chmod(hang.stat().st_mode | stat.S_IEXEC)
        t0 = time.time()
        with self.assertRaisesRegex(TimeoutError, "did not answer"):
            hm.run_appctl({"op": "list"}, 1, exe=str(hang))
        self.assertLess(time.time() - t0, 10)

    def test_powershell_helper_compiles(self):
        """Parses the helper and compiles its user32 bindings. On Windows also runs a real, harmless 'list' with an
        allow list that matches nothing. Elsewhere it needs pwsh (HARKMCP_TEST_PWSH or on PATH)."""
        pwsh = os.environ.get("HARKMCP_TEST_PWSH") or shutil.which("pwsh") or (shutil.which("powershell") if os.name == "nt" else None)
        if not pwsh:
            self.skipTest("PowerShell not available")
        head = hm.APPCTL_SCRIPT.split("# ---- operations ----")[0]
        self.assertIn("# ---- operations ----", hm.APPCTL_SCRIPT)
        script = TMP / "appctl-head.ps1"
        script.write_text(head, encoding="utf-8-sig")
        self.assertEqual(hm.run_appctl({"op": "selftest"}, 90, exe=pwsh, script=script), {"ok": True})
        parse = subprocess.run([pwsh, "-NoProfile", "-NonInteractive", "-Command",
                                "$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseFile($env:HARK_PS,[ref]$t,[ref]$e);$e.Count"],
                               capture_output=True, text=True, timeout=90, env=dict(os.environ, HARK_PS=str(hm.appctl_script_path())))
        self.assertEqual(parse.stdout.strip(), "0", parse.stderr)
        if os.name == "nt":
            result = hm.run_appctl({"op": "list", "allow": ["harkmcp-test-nothing.exe"], "never": sorted(hm.APP_NEVER),
                                    "deny_pids": [os.getpid()], "deny_paths": []}, 60)
            self.assertEqual(result.get("windows"), [], result)


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
