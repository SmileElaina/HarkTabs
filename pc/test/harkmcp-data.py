"""HarkMCP data folder + first-run migration (no mcp package needed: the CLI runs before the mcp import).

Usage: python test/harkmcp-data.py   (from pc/)
"""
import json
import hashlib
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "HarkMCP" / "hark_mcp.py"
KEY_RE = re.compile(r"hmcp_[A-Za-z0-9_-]{16,}")


class DataDirTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="harkmcp-test-"))
        self.app = self.tmp / "resources" / "HarkMCP"  # bundled copy, as installed
        self.app.mkdir(parents=True)
        shutil.copy2(SCRIPT, self.app / "hark_mcp.py")
        self.home = self.tmp / "AppData" / "HarkTabs" / "HarkMCP"

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def run_cli(self, *args, **env):
        e = {k: v for k, v in os.environ.items() if not k.startswith("HARKMCP_")}
        e["HARKMCP_HOME"] = str(self.home)
        e.update(env)
        r = subprocess.run([sys.executable, str(self.app / "hark_mcp.py"), *args], cwd=str(self.app),
                           env=e, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r

    def old_config(self, where, keys):
        where.parent.mkdir(parents=True, exist_ok=True)
        where.write_text(json.dumps({"roots": ["X:\\proj"], "port": 8765, "public_hostname": "h", "keys": keys}), encoding="utf-8")

    def test_fresh_home_created_and_newkey_output_unchanged(self):
        self.assertFalse(self.home.exists())
        self.assertEqual(self.run_cli("keys").stdout.strip(), "(no keys)")
        self.assertTrue(self.home.is_dir(), "HARKMCP_HOME created")
        out = self.run_cli("newkey", "acc-a1", "--account-id", "a1").stdout
        key = KEY_RE.search(out).group(0)
        self.assertEqual(out.strip(), key, "newkey prints only the key on stdout")
        cfg = json.loads((self.home / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(cfg["keys"]["acc-a1"]["hash"], hashlib.sha256(key.encode()).hexdigest())
        self.assertEqual(cfg["keys"]["acc-a1"]["accountId"], "a1")
        self.assertFalse((self.app / "config.json").exists(), "nothing written next to the script")
        self.assertEqual(self.run_cli("keys").stdout.strip(), "acc-a1")
        self.assertIn("Revoked 'acc-a1'", self.run_cli("revoke", "acc-a1").stdout)

    def test_migrates_from_next_to_script_first(self):
        self.old_config(self.app / "config.json", {"main": "hmcp_" + "a" * 20})
        self.old_config(self.tmp / "old" / "config.json", {"other": "hmcp_" + "b" * 20})
        r = self.run_cli("keys", HARKMCP_OLD_CONFIG=str(self.tmp / "old" / "config.json"))
        self.assertEqual(r.stdout.strip(), "main")
        self.assertIn("Copied old config", r.stderr)
        self.assertTrue((self.app / "config.json").exists(), "old config never deleted")

    def test_migrates_from_env_old_config(self):
        old = self.tmp / "legacy" / "HarkTabs" / "HarkMCP" / "config.json"
        self.old_config(old, {"smile-a1": "hmcp_" + "c" * 20})
        self.assertEqual(self.run_cli("keys", HARKMCP_OLD_CONFIG=str(old)).stdout.strip(), "smile-a1")
        self.assertTrue(old.exists())
        # second run: existing new config is never overwritten
        self.old_config(old, {"changed": "hmcp_" + "d" * 20})
        self.assertEqual(self.run_cli("keys", HARKMCP_OLD_CONFIG=str(old)).stdout.strip(), "smile-a1")

    def test_default_home_without_env(self):
        e = {k: v for k, v in os.environ.items() if not k.startswith("HARKMCP_")}
        e.update(HOME=str(self.tmp / "u"), USERPROFILE=str(self.tmp / "u"), APPDATA=str(self.tmp / "roaming"))
        r = subprocess.run([sys.executable, str(self.app / "hark_mcp.py"), "newkey", "x"], cwd=str(self.app),
                           env=e, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        want = (self.tmp / "roaming" / "HarkTabs" / "HarkMCP") if os.name == "nt" else (self.tmp / "u" / ".harkmcp")
        self.assertTrue((want / "config.json").is_file(), want)

    def test_broken_old_config_skipped(self):
        bad = self.tmp / "bad.json"
        bad.write_text("not json", encoding="utf-8")
        self.assertEqual(self.run_cli("keys", HARKMCP_OLD_CONFIG=str(bad)).stdout.strip(), "(no keys)")


if __name__ == "__main__":
    unittest.main(verbosity=2)
