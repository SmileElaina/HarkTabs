"""Workspace confinement, per-tool switches, file tools and PC approval for HarkMCP.

Needs the HarkMCP Python dependencies (mcp). Uses temporary folders only; never touches real keys.
Usage (from pc/): python test/harkmcp-workspaces.py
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

TMP = Path(tempfile.mkdtemp(prefix="harkmcp-ws-"))
os.environ["HARKMCP_HOME"] = str(TMP / "home")
os.environ["HARKMCP_PROTECTED"] = str(TMP / "harktabs-data")
for k in ("HARKMCP_CONFIRM_URL", "HARKMCP_CONFIRM_TOKEN"):
    os.environ.pop(k, None)
SCRIPT = Path(__file__).resolve().parent.parent / "hark-mcp" / "hark_mcp.py"
spec = importlib.util.spec_from_file_location("hark_mcp_under_test", SCRIPT)
hm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hm)
DENIED = (PermissionError, hm.ToolError)
INVALID = (ValueError, hm.ToolError)


class Base(unittest.TestCase):
    def setUp(self):
        self.base = Path(tempfile.mkdtemp(dir=TMP))
        self.rw = self.base / "rw"
        self.ro = self.base / "ro"
        self.nested = self.ro / "inner-rw"
        self.outside = self.base / "outside"
        for d in (self.rw, self.ro, self.nested, self.outside, TMP / "harktabs-data"):
            d.mkdir(parents=True, exist_ok=True)
        (self.rw / "a.txt").write_text("alpha\nbeta\nalpha\n", encoding="utf-8")
        (self.ro / "r.txt").write_text("read only\n", encoding="utf-8")
        (self.outside / "secret.txt").write_text("outside", encoding="utf-8")
        self.cfg = {"port": 1, "public_hostname": "", "keys": {
            "k": {"hash": hashlib.sha256(b"key").hexdigest(), "permission": "full", "enabled": True, "name": "测试连接"}},
            "workspaces": [{"path": str(self.rw), "mode": "write"}, {"path": str(self.ro), "mode": "read"},
                           {"path": str(self.nested), "mode": "write"}]}
        self.save()
        self.token = hm.ACCESS.set({"id": "k", "hash": hashlib.sha256(b"key").hexdigest()})

    def tearDown(self):
        hm.ACCESS.reset(self.token)
        shutil.rmtree(self.base, ignore_errors=True)

    def save(self):
        hm.save_config(self.cfg)


class PathRules(unittest.TestCase):
    def test_windows_comparison_is_case_insensitive_and_boundary_safe(self):
        self.assertTrue(hm.is_within(r"C:\Proj\App\x.txt", "c:/proj/app", nt=True))
        self.assertTrue(hm.is_within(r"C:\PROJ\APP", "c:\\proj\\app\\", nt=True))
        self.assertFalse(hm.is_within(r"C:\Proj\AppData\x", r"C:\Proj\App", nt=True))
        self.assertTrue(hm.is_within(r"d:\work\x", "D:\\", nt=True))
        self.assertFalse(hm.is_within("/a/B/c", "/a/b", nt=False))

    def test_windows_special_paths_rejected(self):
        for bad in [r"C:\p\file.txt:secret", r"\\?\C:\Windows", r"\\.\PhysicalDrive0", r"C:\p\NUL", r"C:\p\con.txt", "a\x00b"]:
            with self.assertRaises((PermissionError, ValueError), msg=bad):
                hm.check_raw_path(bad, nt=True)
        hm.check_raw_path(r"C:\p\console.txt", nt=True)
        hm.check_raw_path(r"\\server\share\x.txt", nt=True)

    def test_old_roots_become_writable_workspaces(self):
        self.assertEqual(hm.workspaces({"roots": ["X:\\a"]}), [{"path": "X:\\a", "mode": "write"}])
        self.assertEqual(hm.workspaces({"roots": ["X:\\a"], "workspaces": [{"path": "Y:\\b", "mode": "weird"}]}),
                         [{"path": "Y:\\b", "mode": "read"}])

    def test_tool_defaults(self):
        self.assertTrue(hm.tool_enabled({}, "read_file"))
        self.assertTrue(hm.tool_enabled({}, "read_image"))
        self.assertTrue(hm.tool_enabled({}, "delete_path"))
        self.assertFalse(hm.tool_enabled({}, "run_command"))
        self.assertFalse(hm.tool_enabled({}, "start_process"))
        self.assertFalse(hm.tool_enabled({"tools": {"read_file": False}}, "read_file"))


class Confinement(Base):
    def test_read_write_modes_and_nested_workspace(self):
        self.assertIn("alpha", hm.read_file(str(self.rw / "a.txt")))
        self.assertIn("read only", hm.read_file(str(self.ro / "r.txt")))
        with self.assertRaisesRegex(DENIED, "read-only"):
            hm.write_file(str(self.ro / "new.txt"), "x")
        hm.write_file(str(self.nested / "ok.txt"), "nested write")
        self.assertEqual((self.nested / "ok.txt").read_text(), "nested write")
        hm.write_file("rel.txt", "relative goes to first workspace")
        self.assertTrue((self.rw / "rel.txt").exists())

    def test_escape_attempts(self):
        with self.assertRaises(DENIED):
            hm.read_file(str(self.rw / ".." / "outside" / "secret.txt"))
        with self.assertRaises(DENIED):
            hm.read_file("../outside/secret.txt")
        with self.assertRaises(DENIED):
            hm.read_file(str(self.outside / "secret.txt"))
        link = self.rw / "escape"
        try:
            link.symlink_to(self.outside, target_is_directory=True)
        except (OSError, NotImplementedError):
            self.skipTest("symlinks not available")
        with self.assertRaises(DENIED):
            hm.read_file(str(link / "secret.txt"))
        with self.assertRaises(DENIED):
            hm.write_file(str(link / "planted.txt"), "x")
        self.assertFalse((self.outside / "planted.txt").exists())
        self.assertNotIn("secret.txt", hm.list_dir(str(self.rw), depth=3))
        self.assertNotIn("secret", hm.search_text("outside", str(self.rw)))
        # a link from a read-write workspace into a read-only one is read-only
        ro_link = self.rw / "to-ro"
        ro_link.symlink_to(self.ro, target_is_directory=True)
        with self.assertRaisesRegex(DENIED, "read-only"):
            hm.write_file(str(ro_link / "x.txt"), "x")

    def test_protected_folders(self):
        self.cfg["workspaces"].append({"path": str(TMP), "mode": "write"})
        self.save()
        with self.assertRaisesRegex(DENIED, "managed by HarkTabs"):
            hm.read_file(str(hm.CONFIG_PATH))
        with self.assertRaisesRegex(DENIED, "managed by HarkTabs"):
            hm.write_file(str(TMP / "harktabs-data" / "config.json"), "{}")
        with self.assertRaisesRegex(DENIED, "managed by HarkTabs"):
            hm.delete_path(str(TMP / "home"))

    def test_disabled_tool_and_permission_level(self):
        self.cfg["tools"] = {"read_file": False}
        self.save()
        with self.assertRaisesRegex(DENIED, "switched off"):
            hm.read_file(str(self.rw / "a.txt"))
        self.cfg["tools"] = {}
        self.cfg["keys"]["k"]["permission"] = "read"
        self.save()
        with self.assertRaisesRegex(DENIED, "does not allow"):
            hm.write_file(str(self.rw / "b.txt"), "x")

    def test_no_workspaces(self):
        self.cfg["workspaces"] = []
        self.save()
        with self.assertRaisesRegex(DENIED, "No workspace"):
            hm.list_dir(".")


class FileTools(Base):
    def test_search_info_edit_move_delete(self):
        (self.rw / "src").mkdir()
        (self.rw / "src" / "Main.PY").write_text("print('Hello')\n", encoding="utf-8")
        (self.rw / "gbk.txt").write_bytes("中文 旧\n".encode("gbk"))
        self.assertIn("Main.PY", hm.search_files("*.py", str(self.rw)))
        self.assertIn("Main.PY", hm.search_files("main", str(self.rw)))
        self.assertIn("Main.PY:1:", hm.search_text("hello", str(self.rw)))
        self.assertEqual(hm.search_text("hello", str(self.rw), case_sensitive=True), "No matches.")
        self.assertIn("read-write", hm.file_info(str(self.rw / "a.txt")))
        self.assertIn("read-only", hm.file_info(str(self.ro / "r.txt")))
        png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x04\x00\x00\x00\xb5\x1c\x0c\x02\x00\x00\x00\x0bIDATx\xdac\xfc\x0f\x00\x00\x01\x05\x01\x01'\x18\xe3f\x00\x00\x00\x00IEND\xaeB`\x82"
        (self.ro / "preview.png").write_bytes(png)
        img = hm.read_image(str(self.ro / "preview.png"))
        self.assertIsInstance(img, list)
        self.assertIsInstance(img[1], hm.Image)
        txt_img = hm.read_image(str(self.ro / "preview.png"), as_text=True)
        self.assertIn("data:image/png;base64,", txt_img)
        with self.assertRaises(DENIED):
            hm.read_image(str(self.outside / "secret.txt"))
        self.assertIn("appears 2 times", hm.edit_file(str(self.rw / "a.txt"), "alpha", "A"))
        hm.edit_file(str(self.rw / "a.txt"), "beta", "B")
        hm.edit_file(str(self.rw / "a.txt"), "alpha", "A", replace_all=True)
        self.assertEqual((self.rw / "a.txt").read_text(), "A\nB\nA\n")
        hm.edit_file(str(self.rw / "gbk.txt"), "旧", "新")
        self.assertEqual((self.rw / "gbk.txt").read_bytes().decode("gbk"), "中文 新\n")
        self.assertIn("Already exists", hm.write_file(str(self.rw / "a.txt"), "x", create_only=True))
        hm.create_folder(str(self.rw / "deep" / "er"))
        hm.move_path(str(self.rw / "a.txt"), str(self.rw / "deep" / "er" / "b.txt"))
        self.assertTrue((self.rw / "deep" / "er" / "b.txt").exists())
        with self.assertRaisesRegex(DENIED, "read-only"):
            hm.move_path(str(self.rw / "deep" / "er" / "b.txt"), str(self.ro / "b.txt"))
        with self.assertRaisesRegex(DENIED, "read-only"):
            hm.move_path(str(self.ro / "r.txt"), str(self.rw / "r.txt"))
        with self.assertRaises(DENIED):
            hm.move_path(str(self.rw / "deep"), str(self.outside / "deep"))
        with self.assertRaisesRegex(DENIED, "workspace folder itself"):
            hm.delete_path(str(self.rw))
        with self.assertRaisesRegex(DENIED, "read-only"):
            hm.delete_path(str(self.ro / "r.txt"))
        self.assertIn("Moved", hm.delete_path(str(self.rw / "deep")))
        self.assertFalse((self.rw / "deep").exists())
        (self.rw / "bin.dat").write_bytes(b"\x00\x01\x02")
        self.assertIn("binary", hm.read_file(str(self.rw / "bin.dat")))

    def test_hard_link_refused(self):
        target = self.outside / "secret.txt"
        link = self.rw / "hard.txt"
        try:
            os.link(target, link)
        except OSError:
            self.skipTest("hard links not available")
        with self.assertRaisesRegex(DENIED, "hard links"):
            hm.write_file(str(link), "changed")
        self.assertEqual(target.read_text(), "outside")


class Approval(Base):
    def setUp(self):
        super().setUp()
        self.answers, self.seen = [], []
        test = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(handler):
                test.seen.append((handler.headers.get("Authorization"),
                                  json.loads(handler.rfile.read(int(handler.headers["Content-Length"])))))
                body = json.dumps({"approved": test.answers.pop(0) if test.answers else False}).encode()
                handler.send_response(200)
                handler.send_header("Content-Type", "application/json")
                handler.end_headers()
                handler.wfile.write(body)

            def log_message(self, *_):
                pass
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.real_argv = hm.shell_argv
        if os.name != "nt":
            hm.shell_argv = lambda command, shell: ["sh", "-c", command]

    def tearDown(self):
        hm.shell_argv = self.real_argv
        self.server.shutdown()
        self.server.server_close()
        for k in ("HARKMCP_CONFIRM_URL", "HARKMCP_CONFIRM_TOKEN"):
            os.environ.pop(k, None)
        super().tearDown()

    def connect(self):
        os.environ["HARKMCP_CONFIRM_URL"] = f"http://127.0.0.1:{self.server.server_port}/confirm"
        os.environ["HARKMCP_CONFIRM_TOKEN"] = "confirm-token"

    def test_command_off_by_default_then_needs_approval(self):
        with self.assertRaisesRegex(DENIED, "switched off"):
            hm.run_command("echo hi", str(self.rw))
        self.cfg["tools"] = {"run_command": True}
        self.save()
        with self.assertRaisesRegex(DENIED, "HarkTabs is not available"):
            hm.run_command("echo hi", str(self.rw))
        self.connect()
        with self.assertRaisesRegex(DENIED, "only"):
            hm.run_command("echo hi", str(self.ro))
        with self.assertRaises(DENIED):
            hm.run_command("echo hi", str(self.outside))
        self.assertEqual(self.seen, [], "no dialog for a refused cwd")
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.run_command("echo denied > made.txt", str(self.rw))
        self.assertFalse((self.rw / "made.txt").exists())
        self.answers = [True]
        out = hm.run_command("echo approved", str(self.rw))
        self.assertIn("approved", out)
        auth, body = self.seen[-1]
        self.assertEqual(auth, "Bearer confirm-token")
        self.assertEqual(body["command"], "echo approved")
        self.assertEqual(Path(body["cwd"]), self.rw.resolve())
        self.assertEqual(body["key"], "测试连接")
        self.assertEqual(body["kind"], "run_command")

    def test_confirm_url_must_be_local(self):
        self.cfg["tools"] = {"run_command": True}
        self.save()
        os.environ["HARKMCP_CONFIRM_URL"] = "http://example.com/confirm"
        os.environ["HARKMCP_CONFIRM_TOKEN"] = "t"
        with self.assertRaisesRegex(DENIED, "not available"):
            hm.run_command("echo hi", str(self.rw))

    def rules_mode(self, mode, rules=()):
        self.cfg["tools"] = {"run_command": True, "start_process": True, "send_input": True, "stop_process": True}
        self.cfg["commands"] = {"approval": mode, "rules": list(rules)}
        self.save()
        self.connect()

    def test_rules_mode_runs_matches_without_dialog(self):
        self.rules_mode("rules", [{"program": "echo", "args": ["rule-ok"], "workspace": "*"}])
        out = hm.run_command("echo rule-ok extra", str(self.rw))
        # Windows may print each argument on its own line; check the words, not the spacing.
        self.assertEqual(out.split("--- stdout ---", 1)[1].split()[:2], ["rule-ok", "extra"])
        self.assertIn("allowed by rule echo rule-ok", out)
        self.assertEqual(self.seen, [], "matched rule: no dialog")
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.run_command("echo other", str(self.rw))
        self.assertEqual(len(self.seen), 1, "unmatched command still asks")
        self.assertEqual(Path(self.seen[-1][1]["workspace"]), self.rw.resolve())
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.run_command("echo rule-ok; touch chained.txt", str(self.rw))
        self.assertEqual(len(self.seen), 2, "chained command never matches a rule")
        self.assertFalse((self.rw / "chained.txt").exists())
        with self.assertRaisesRegex(DENIED, "only"):
            hm.run_command("echo rule-ok", str(self.ro))
        log = (hm.LOG_DIR / "commands.log").read_text(encoding="utf-8")
        self.assertIn('"how": "rule: echo rule-ok"', log)

    def test_rule_scoped_to_one_workspace(self):
        self.rules_mode("rules", [{"program": "echo", "args": [], "workspace": str(self.nested)}])
        self.answers = [False]
        with self.assertRaisesRegex(DENIED, "declined"):
            hm.run_command("echo hi", str(self.rw))
        self.assertIn("hi", hm.run_command("echo hi", str(self.nested)))
        self.assertEqual(len(self.seen), 1)

    def test_ask_mode_ignores_rules(self):
        self.rules_mode("ask", [{"program": "echo", "args": [], "workspace": "*"}])
        self.answers = [True]
        hm.run_command("echo asked", str(self.rw))
        self.assertEqual(len(self.seen), 1)

    def test_allow_all_skips_dialog_but_keeps_limits(self):
        self.rules_mode("all")
        out = hm.run_command("echo all-mode; echo chained", str(self.rw))
        self.assertIn("chained", out)
        self.assertIn("全部放行", out)
        self.assertEqual(self.seen, [])
        with self.assertRaisesRegex(DENIED, "only"):
            hm.run_command("echo x", str(self.ro))
        with self.assertRaises(DENIED):
            hm.run_command("echo x", str(self.outside))
        self.cfg["tools"]["run_command"] = False
        self.save()
        with self.assertRaisesRegex(DENIED, "switched off"):
            hm.run_command("echo x", str(self.rw))
        if os.name != "nt":
            self.cfg["tools"]["run_command"] = True
            self.save()
            self.assertIn("TIMEOUT", hm.run_command("sleep 5", str(self.rw), timeout_sec=1))
        self.assertEqual(self.seen, [])

    def test_send_input_asks_in_rules_mode(self):
        if os.name == "nt":
            self.skipTest("covered by the Windows real-machine check")
        self.rules_mode("rules", [{"program": "cat", "args": [], "workspace": "*"}])
        hm.start_process("cat-test", "cat", str(self.rw))
        try:
            self.assertEqual(self.seen, [], "start_process matched the rule")
            self.answers = [False]
            with self.assertRaisesRegex(DENIED, "declined"):
                hm.send_input("cat-test", "hello")
            self.assertEqual(self.seen[-1][1]["kind"], "send_input")
            self.cfg["commands"]["approval"] = "all"
            self.save()
            self.assertIn("Sent", hm.send_input("cat-test", "hello"))
            self.assertEqual(len(self.seen), 1)
        finally:
            hm.stop_process("cat-test")

    def test_timeout_kills_command(self):
        if os.name == "nt":
            self.skipTest("covered by the Windows real-machine check")
        self.cfg["tools"] = {"run_command": True}
        self.save()
        self.connect()
        self.answers = [True]
        self.assertIn("TIMEOUT", hm.run_command("sleep 5", str(self.rw), timeout_sec=1))



CASES = json.loads((Path(__file__).resolve().parent / "command-rules-cases.json").read_text(encoding="utf-8"))


class CommandRules(unittest.TestCase):
    """Same table as test/pc-workspaces.test.js: HarkTabs and HarkMCP must split commands identically."""

    def test_shared_parse_cases(self):
        for command, shell, tokens in CASES["parse"]:
            got, reason = hm.parse_command(command, shell)
            if tokens is None:
                self.assertIsNone(got, f"{command!r} ({shell}) must never match a rule")
                self.assertTrue(reason)
            else:
                self.assertEqual(got, tokens, f"{command!r} ({shell})")

    def test_shared_match_cases(self):
        root = Path(tempfile.mkdtemp(dir=TMP))
        for rule, command, expected in CASES["match"]:
            prog, *args = rule.split()
            cfg = {"commands": {"approval": "rules", "rules": [{"program": prog, "args": args, "workspace": "*"}]}}
            for shell in ("powershell", "cmd"):
                got = hm.matching_rule(cfg, command, shell, root, root, nt=True) is not None
                self.assertEqual(got, expected, f"{rule} vs {command} ({shell})")

    def test_config_reading(self):
        self.assertEqual(hm.approval_mode({}), "ask")
        self.assertEqual(hm.approval_mode({"commands": {"approval": "yolo"}}), "ask")
        self.assertEqual(hm.approval_mode({"commands": {"approval": "all"}}), "all")
        rules = hm.command_rules({"commands": {"rules": [
            {"program": "cmd", "args": ["/c"]}, {"program": "PowerShell.exe"}, {"program": "C:\\x\\git"},
            {"program": "git", "args": ["a b"]}, {"program": "git", "args": "status"},
            {"program": "GIT.exe", "args": ["status"], "workspace": "D:\\c"}]}}, nt=True)
        self.assertEqual(rules, [{"program": "git", "args": ["status"], "workspace": "D:\\c"}])

    def test_workspace_scope_and_shadowing(self):
        a, b = Path(tempfile.mkdtemp(dir=TMP)), Path(tempfile.mkdtemp(dir=TMP))
        cfg = {"commands": {"approval": "rules", "rules": [{"program": "git", "args": ["status"], "workspace": str(a)}]}}
        self.assertIsNotNone(hm.matching_rule(cfg, "git status", "cmd", a, a.resolve()))
        self.assertIsNone(hm.matching_rule(cfg, "git status", "cmd", b, b.resolve()), "other workspace")
        (a / "git.bat").write_text("echo planted", encoding="utf-8")
        self.assertIsNone(hm.matching_rule(cfg, "git status", "cmd", a, a.resolve()), "git.bat in the folder could run instead")


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
