"""Real HTTP verification. Requires the HarkMCP Python dependencies; uses temporary folders only."""
import hashlib
import concurrent.futures
import http.server
import json
import pathlib
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class AccessHTTP(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory(prefix="hark-mcp-http-")
        cls.base = pathlib.Path(cls.tmp.name)
        cls.root = cls.base / "project"
        cls.root.mkdir()
        (cls.root / "hello.txt").write_text("hello", encoding="utf-8")
        (cls.base / "outside.txt").write_text("outside", encoding="utf-8")
        (cls.base / "service").mkdir()
        shutil.copy(pathlib.Path(__file__).parent.parent / "hark-mcp" / "hark_mcp.py", cls.base / "service")
        cls.port = free_port()
        cls.cfg = {"port": cls.port, "roots": [str(cls.root)], "public_hostname": "example.test",
                   "keys": {"old": "old-key", "reader": {"hash": hashlib.sha256(b"read-key").hexdigest(),
                            "permission": "read", "accountId": "a1", "enabled": True},
                            "coordinator": {"hash": hashlib.sha256(b"coord-key").hexdigest(), "permission": "none", "enabled": True},
                            "writer": {"hash": hashlib.sha256(b"write-key").hexdigest(),
                            "permission": "write", "accountId": "a2", "enabled": True}}}
        cls.save()
        cls.log = (cls.base / "server.log").open("w", encoding="utf-8")
        cls.proc = subprocess.Popen([sys.executable, "hark_mcp.py"], cwd=cls.base / "service",
                                    stdout=cls.log, stderr=subprocess.STDOUT,
                                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                                    env={**os.environ, "HARKMCP_HOME": str(cls.base / "home")})
        for _ in range(80):
            try:
                cls.rpc("read-key", "initialize", {"protocolVersion": "2025-06-18", "capabilities": {},
                        "clientInfo": {"name": "test", "version": "1"}})
                return
            except urllib.error.URLError:
                if cls.proc.poll() is not None:
                    break
                time.sleep(.1)
        cls.proc.terminate()
        cls.proc.wait(timeout=5)
        cls.log.close()
        raise RuntimeError((cls.base / "server.log").read_text(encoding="utf-8"))

    @classmethod
    def save(cls):
        (cls.base / "home").mkdir(exist_ok=True)
        (cls.base / "home" / "config.json").write_text(json.dumps(cls.cfg), encoding="utf-8")

    @classmethod
    def rpc(cls, key, method, params=None, endpoint="/mcp"):
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode()
        request = urllib.request.Request(f"http://127.0.0.1:{cls.port}{endpoint}", data=body,
                  headers={"Authorization": "Bearer " + key, "Content-Type": "application/json",
                           "Accept": "application/json, text/event-stream"})
        with urllib.request.urlopen(request, timeout=5) as response:
            return json.loads(response.read())

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait(timeout=5)
        cls.log.close()
        cls.tmp.cleanup()

    def test_permissions_roots_hot_revoke_and_legacy(self):
        def call(key, name, arguments):
            return self.rpc(key, "tools/call", {"name": name, "arguments": arguments})["result"]
        result = call("read-key", "read_file", {"path": "hello.txt"})
        self.assertFalse(result.get("isError", False), result)
        self.assertIn("hello", result["content"][0]["text"])
        denied = call("read-key", "write_file", {"path": "denied.txt", "content": "no"})
        self.assertTrue(denied.get("isError"), denied)
        outside = call("write-key", "read_file", {"path": "../outside.txt"})
        self.assertTrue(outside.get("isError"), outside)
        written = call("write-key", "write_file", {"path": "written.txt", "content": "yes"})
        self.assertFalse(written.get("isError", False), written)
        self.assertEqual((self.root / "written.txt").read_text(), "yes")
        def concurrent_write(index):
            key = "read-key" if index % 2 == 0 else "write-key"
            result = call(key, "write_file", {"path": f"parallel-{index}.txt", "content": "parallel"})
            return index, result.get("isError", False)
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            for index, denied in pool.map(concurrent_write, range(8)):
                self.assertEqual(denied, index % 2 == 0)
        legacy = call("old-key", "read_file", {"path": "hello.txt"})
        self.assertFalse(legacy.get("isError", False), legacy)
        self.cfg["keys"]["reader"]["enabled"] = False
        self.save()
        with self.assertRaises(urllib.error.HTTPError) as error:
            self.rpc("read-key", "tools/list")
        self.assertEqual(error.exception.code, 401)
        self.cfg["keys"]["reader"]["enabled"] = True
        self.cfg["keys"]["reader"]["hash"] = hashlib.sha256(b"rotated-key").hexdigest()
        self.save()
        with self.assertRaises(urllib.error.HTTPError):
            self.rpc("read-key", "tools/list")
        self.assertIn("tools", self.rpc("rotated-key", "tools/list")["result"])
        del self.cfg["keys"]["reader"]
        self.save()
        with self.assertRaises(urllib.error.HTTPError):
            self.rpc("rotated-key", "tools/list")

    def test_workspace_modes_and_tool_switches_over_http(self):
        def call(key, name, arguments):
            return self.rpc(key, "tools/call", {"name": name, "arguments": arguments})["result"]
        names = {t["name"] for t in self.rpc("write-key", "tools/list")["result"]["tools"]}
        for name in ("list_projects", "search_files", "search_text", "file_info", "edit_file", "move_path",
                     "delete_path", "create_folder", "run_command"):
            self.assertIn(name, names)
        try:
            self.cfg["workspaces"] = [{"path": str(self.root), "mode": "read"}]
            self.save()
            self.assertIn("read-only", call("write-key", "list_projects", {})["content"][0]["text"])
            denied = call("write-key", "write_file", {"path": "ro.txt", "content": "no"})
            self.assertTrue(denied.get("isError"), denied)
            self.assertFalse((self.root / "ro.txt").exists())
            self.cfg["workspaces"] = [{"path": str(self.root), "mode": "write"}]
            self.cfg["tools"] = {"read_file": False}
            self.save()
            off = call("write-key", "read_file", {"path": "hello.txt"})
            self.assertTrue(off.get("isError"), off)
            self.assertIn("switched off", off["content"][0]["text"])
            self.cfg["tools"] = {}
            self.save()
            command = call("old-key", "run_command", {"command": "echo must-not-run"})
            self.assertTrue(command.get("isError"), command)
            self.assertIn("switched off", command["content"][0]["text"])
        finally:
            self.cfg.pop("workspaces", None)
            self.cfg.pop("tools", None)
            self.save()

    def test_collaboration_proxy_replaces_credentials_and_respects_disable(self):
        observed = []
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(handler):
                observed.append(dict(handler.headers))
                handler.rfile.read(int(handler.headers["Content-Length"]))
                payload = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"tools": []}}).encode()
                handler.send_response(200)
                handler.send_header("Content-Type", "application/json")
                handler.end_headers()
                handler.wfile.write(payload)
            def log_message(self, *_):
                pass
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            self.cfg["keys"]["coordinator"]["collaboration"] = {
                "url": f"http://127.0.0.1:{server.server_port}/mcp", "token": "internal-brain-key", "connectionId": "c1"}
            self.save()
            denied = self.rpc("coord-key", "tools/call", {"name": "read_file", "arguments": {"path": "hello.txt"}})["result"]
            self.assertTrue(denied.get("isError"), denied)
            denied = self.rpc("coord-key", "tools/call", {"name": "run_command", "arguments": {"command": "echo must-not-run"}})["result"]
            self.assertTrue(denied.get("isError"), denied)
            result = self.rpc("coord-key", "tools/list", endpoint="/collaboration/mcp")
            self.assertEqual(result["result"], {"tools": []})
            self.cfg["computer_enabled"] = False
            self.save()
            with self.assertRaises(urllib.error.HTTPError) as paused:
                self.rpc("read-key", "tools/list")
            self.assertEqual(paused.exception.code, 403)
            self.assertEqual(self.rpc("coord-key", "tools/list", endpoint="/collaboration/mcp")["result"], {"tools": []})
            self.cfg["computer_enabled"] = True
            self.save()
            self.assertEqual(observed[-1]["Authorization"], "Bearer internal-brain-key")
            self.assertNotIn("Origin", observed[-1])
            self.cfg["keys"]["coordinator"]["enabled"] = False
            self.save()
            with self.assertRaises(urllib.error.HTTPError) as error:
                self.rpc("coord-key", "tools/list", endpoint="/collaboration/mcp")
            self.assertEqual(error.exception.code, 401)
            self.cfg["keys"]["coordinator"]["enabled"] = True
            self.save()
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
