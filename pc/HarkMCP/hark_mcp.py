"""
Hark PC MCP server (Windows).

Lets your Hark accounts work on this PC through MCP: list, read, search, write, edit, move, delete (to the
Recycle Bin) files. The user picks a file access level in HarkTabs:
  restricted (受限)  file tools only inside the workspace folders (each read-only or read-write);
  sandbox (沙箱模式) reads anywhere on the disk; writes outside read-write workspaces need the PC user's OK;
  full (完全访问)    reads and writes anywhere without asking.
An always-deny list (keys, browser profiles, credential stores, HarkTabs' own data ...) applies at every level.
Commands and background programs are off by default; when switched on, the
user chooses how they are authorised in HarkTabs: ask every time (default), allow matching rules
(program + argument prefix) without asking, or allow everything.
App control (list / focus / screenshot / read / type into windows of whitelisted apps) is off by default.

Usage (in this folder):
  py hark_mcp.py                 start the server; manage account keys in HarkTabs
  py hark_mcp.py newkey <name>   add a key for another Hark account, prints it once
  py hark_mcp.py revoke <name>   delete a key (that account loses access at once)
  py hark_mcp.py keys            list key names (never prints keys)

Only listens on 127.0.0.1 (Cloudflare Tunnel brings outside traffic in).
Every request requires Authorization: Bearer <key>. Config changes apply on the next
request. File paths are checked as real paths (links followed, then checked);
approved or rule-allowed commands run as the Windows user and are NOT a sandbox. Commands with shell
chaining, redirection or substitution never match a rule.
Close this window and the PC is unreachable.
Config and process logs live in HARKMCP_HOME or %APPDATA%/HarkTabs/HarkMCP,
separate from the bundled script. Existing keys and roots are migrated on first run.
"""
import asyncio
import contextvars
import errno
import functools
import hashlib
import hmac
import json
import os
import secrets
import shutil
import subprocess
import sys
import threading
import time
import re
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
HARKTABS_ACCESS_VERSION = 4
LEGACY_CONFIG = None  # optional legacy path override; migrations normally use HARKMCP_OLD_CONFIG


def data_home() -> Path:
    """Keys/config and logs live here, never in the (bundled, wiped-on-update) script folder."""
    env = os.environ.get("HARKMCP_HOME", "").strip()
    if env:
        return Path(env).expanduser()
    if os.name == "nt":
        base = os.environ.get("APPDATA", "").strip() or str(Path.home() / "AppData" / "Roaming")
        return Path(base) / "HarkTabs" / "HarkMCP"
    return Path.home() / ".harkmcp"


HOME = data_home()
HOME.mkdir(parents=True, exist_ok=True)
CONFIG_PATH = HOME / "config.json"
LOG_DIR = HOME / "logs"
DEFAULT_CONFIG = {
    "roots": [str(Path.home() / "Projects")],
    "port": 8765,
    "computer_enabled": True,
    "public_hostname": "",
    "keys": {},
}
# Only for a brand-new config: an existing config without "file_access" stays restricted (受限) until HarkTabs
# migrates it, so an old or hand-edited config never silently widens access.
NEW_CONFIG = {"file_access": "sandbox"}
MAX_OUTPUT = 60_000  # characters returned per call


# ---------------- config ----------------
def migrate_config() -> str:
    """First run in the new data folder: copy the first existing old config.json. Never deletes the old one."""
    if CONFIG_PATH.exists():
        return ""
    candidates = [HERE / "config.json"]
    old = os.environ.get("HARKMCP_OLD_CONFIG", "").strip()
    if old:
        candidates.append(Path(old).expanduser())
    if LEGACY_CONFIG:
        candidates.append(Path(LEGACY_CONFIG))
    for c in candidates:
        try:
            if not c.is_file() or c.resolve() == CONFIG_PATH.resolve():
                continue
            if not isinstance(json.loads(c.read_text(encoding="utf-8-sig")), dict):
                continue
            shutil.copy2(c, CONFIG_PATH)
            # stderr: stdout of the CLI is parsed by HarkTabs
            print(f"Copied old config from {c} to {CONFIG_PATH}", file=sys.stderr)
            return str(c)
        except (OSError, ValueError):
            continue
    return ""


MIGRATED_FROM = migrate_config()


def load_config() -> dict:
    if CONFIG_PATH.exists():
        cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8-sig"))
        for k, v in DEFAULT_CONFIG.items():
            cfg.setdefault(k, v)
    else:
        cfg = json.loads(json.dumps({**DEFAULT_CONFIG, **NEW_CONFIG}))
    hostname = os.environ.get("HARKMCP_PUBLIC_HOSTNAME", "").strip()
    if hostname:
        cfg["public_hostname"] = hostname
    return cfg


def save_config(cfg: dict) -> None:
    pending = CONFIG_PATH.with_suffix('.json.tmp')
    pending.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    try:
        pending.replace(CONFIG_PATH)
    except OSError as error:
        if error.errno != errno.EXDEV:
            raise
        CONFIG_PATH.write_bytes(pending.read_bytes())
        pending.unlink()


def new_key(cfg: dict, name: str, account_id: str = "") -> str:
    key = "hmcp_" + secrets.token_urlsafe(32)
    cfg["keys"][name] = {"name": name, "hash": hashlib.sha256(key.encode()).hexdigest(),
                         "permission": "full", "enabled": True, "accountId": account_id, "createdAt": int(time.time() * 1000)}
    save_config(cfg)
    return key


# ---------------- helpers ----------------
def decode(b: bytes) -> str:
    for enc in ("utf-8", "gbk"):
        try:
            return b.decode(enc)
        except UnicodeDecodeError:
            pass
    return b.decode("utf-8", errors="replace")


def clip(s: str) -> str:
    if len(s) <= MAX_OUTPUT:
        return s
    half = MAX_OUTPUT // 2
    return s[:half] + f"\n\n...[{len(s) - MAX_OUTPUT} chars cut]...\n\n" + s[-half:]


ACCESS = contextvars.ContextVar("hark_mcp_access", default=None)
LEVELS = {"none": -1, "read": 0, "write": 1, "full": 2}


def credential_hash(value):
    return hashlib.sha256(value.encode()).hexdigest() if isinstance(value, str) else value.get("hash", "")


def access_config():
    """Recheck the current key for each tool, including calls in long-lived sessions."""
    access = ACCESS.get()
    cfg = load_config()
    value = cfg["keys"].get(access["id"]) if access else None
    if value is None or (isinstance(value, dict) and value.get("enabled") is False):
        raise PermissionError("This key was disabled or revoked.")
    if not hmac.compare_digest(credential_hash(value), access["hash"]):
        raise PermissionError("This key was rotated. Reconnect with the new key.")
    return cfg, ({"permission": "full"} if isinstance(value, str) else value)


def require_permission(level):
    cfg, grant = access_config()
    if LEVELS.get(grant.get("permission", "read"), -1) < LEVELS[level]:
        raise PermissionError("This key does not allow this tool.")
    return cfg


# ---------------- workspaces ----------------
# Each workspace is a folder the user added in HarkTabs, with its own mode:
#   "read"  = 只读, "write" = 可读写.
# Older configs only have "roots"; those keep their old behaviour (readable and writable).
IS_WINDOWS = os.name == "nt"
MODES = ("read", "write")
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", ".hg", ".svn"}
RESERVED = re.compile(r"^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\..*)?$", re.I)


def workspaces(cfg: dict) -> list:
    raw = cfg.get("workspaces")
    if isinstance(raw, list):
        out = []
        for w in raw:
            if isinstance(w, dict) and isinstance(w.get("path"), str) and w["path"].strip():
                out.append({"path": w["path"].strip(), "mode": w.get("mode") if w.get("mode") in MODES else "read"})
        return out
    return [{"path": str(r), "mode": "write"} for r in cfg.get("roots") or [] if isinstance(r, str) and r.strip()]


def path_key(p, nt: bool = IS_WINDOWS) -> str:
    """Comparison key: Windows paths are case-insensitive and use either slash."""
    s = str(p)
    if nt:
        s = s.replace("/", "\\").casefold()
        sep = "\\"
    else:
        sep = "/"
    if len(s) > 1 and s.endswith(sep) and not (nt and re.fullmatch(r"[a-z]:\\", s)):
        s = s.rstrip(sep)
    return s


def is_within(child, parent, nt: bool = IS_WINDOWS) -> bool:
    c, p = path_key(child, nt), path_key(parent, nt)
    sep = "\\" if nt else "/"
    return c == p or c.startswith(p if p.endswith(sep) else p + sep)


def check_raw_path(path: str, nt: bool = IS_WINDOWS) -> None:
    if not isinstance(path, str) or not path.strip():
        raise ValueError("Path is empty.")
    if "\x00" in path or any(ord(ch) < 32 for ch in path):
        raise PermissionError("Path contains control characters.")
    if nt:
        s = path.replace("/", "\\")
        if s.startswith("\\\\?\\") or s.startswith("\\\\.\\"):
            raise PermissionError("Device paths are not allowed.")
        rest = s[2:] if re.match(r"^[A-Za-z]:", s) else s
        if ":" in rest:
            raise PermissionError("Alternate data streams are not allowed.")
        for part in rest.split("\\"):
            if part and RESERVED.match(part.rstrip(" .")):
                raise PermissionError("Windows device names are not allowed.")


def protected_paths() -> list:
    """Never readable or writable through file tools: keys, logs, this script, HarkTabs data and install folders."""
    items = [HOME, HERE]
    for p in os.environ.get("HARKMCP_PROTECTED", "").split(os.pathsep):
        if p.strip():
            items.append(Path(p.strip()))
    out = []
    for p in items:
        try:
            out.append(p.resolve())
        except OSError:
            out.append(p)
    return out


# ---------------- file access level ----------------
# config.json "file_access":
#   "restricted" (受限)   file tools only inside the workspaces (read-only / read-write per workspace).
#   "sandbox"    (沙箱模式) read tools may read the whole disk; writes inside read-write workspaces work as before,
#                          writes anywhere else (or inside read-only workspaces) need the PC user's OK in HarkTabs.
#   "full"       (完全访问) whole-disk read and write without asking.
# Missing / unknown = restricted. Brand-new configs start in sandbox; HarkTabs migrates older configs once.
FILE_ACCESS_LEVELS = ("restricted", "sandbox", "full")
FILE_ACCESS_TEXT = {"restricted": "restricted (受限)", "sandbox": "sandbox (沙箱模式)", "full": "full access (完全访问)"}


def file_access(cfg: dict) -> str:
    level = cfg.get("file_access")
    return level if level in FILE_ACCESS_LEVELS else "restricted"


# ---- always-deny list (every level, cannot be switched off) ----
# Secrets and other programs' private data: SSH / cloud / package-registry credentials, Windows credential
# stores, browser profiles (cookies, saved passwords), HarkTabs' own data. Checked on the path as given (after
# resolving "..") AND on the real path (after following links / junctions), so a link into these places fails.
DENY_NAMES = frozenset({
    ".git-credentials", ".netrc", "_netrc", ".pypirc",
    "login data", "login data for account", "cookies", "web data", "local state", "key3.db", "key4.db",
    "logins.json", "cookies.sqlite", "signons.sqlite", "cert9.db",
})


def env_path(name: str):
    v = os.environ.get(name, "").strip()
    return Path(v) if v else None


def user_home() -> Path:
    return env_path("USERPROFILE") or Path.home()


def denied_paths() -> list:
    """Folders / files no file tool may touch, whatever the access level."""
    home = user_home()
    roaming = env_path("APPDATA") or home / "AppData" / "Roaming"
    local = env_path("LOCALAPPDATA") or home / "AppData" / "Local"
    program_data = env_path("ProgramData")
    items = [roaming / "HarkTabs", roaming / "hark-tabs", local / "HarkTabs", local / "hark-tabs"]
    # browsers (profiles hold cookies, saved passwords and session tokens)
    items += [local / "Google" / n for n in ("Chrome", "Chrome Beta", "Chrome Dev", "Chrome SxS")]
    items += [local / "Microsoft" / n for n in ("Edge", "Edge Beta", "Edge Dev", "Edge SxS")]
    items += [local / "Chromium", local / "BraveSoftware", local / "Vivaldi", local / "Yandex", roaming / "Opera Software",
              roaming / "Mozilla", local / "Mozilla", roaming / "Thunderbird", local / "Tencent" / "QQBrowser",
              roaming / "360se6", local / "360Chrome", roaming / "SogouExplorer"]
    # Windows credential stores and keys
    items += [roaming / "Microsoft" / "Credentials", local / "Microsoft" / "Credentials", roaming / "Microsoft" / "Protect",
              roaming / "Microsoft" / "Crypto", local / "Microsoft" / "Vault",
              local / "Microsoft" / "TokenBroker"]
    if program_data:
        items += [program_data / "Microsoft" / "Vault", program_data / "Microsoft" / "Crypto"]
    sysroot = env_path("SystemRoot")
    if sysroot:
        items += [sysroot / "System32" / "config"]
    # developer / CLI credentials in the user folder
    items += [home / n for n in (".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".cloudflared",
                                 ".git-credentials", ".npmrc", ".pypirc", ".netrc", "_netrc")]
    items += [home / ".config" / "gh"]
    items += [roaming / "GitHub CLI", roaming / "gcloud"]
    return items


DENY_CACHE = {"key": None, "at": 0.0, "entries": []}
DENY_ENV = ("HARKMCP_PROTECTED", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "ProgramData", "SystemRoot")


def deny_entries() -> list:
    """(path, managed) pairs: the denied paths as written and as real paths (a denied folder can itself be a link).
    Cached for a second: listing or searching a big folder checks every entry against this list."""
    key = tuple(os.environ.get(n, "") for n in DENY_ENV)
    now = time.monotonic()
    if DENY_CACHE["key"] == key and now - DENY_CACHE["at"] < 1.0:
        return DENY_CACHE["entries"]
    out = [(p, True) for p in protected_paths()]
    for p in denied_paths():
        out.append((p, False))
        try:
            r = p.resolve()
            if path_key(r) != path_key(p):
                out.append((r, False))
        except OSError:
            pass
    DENY_CACHE.update(key=key, at=now, entries=out)
    return out


MANAGED_MESSAGE = "This folder is managed by HarkTabs and cannot be used by file tools."
DENIED_MESSAGE = ("This location holds keys, passwords or browser data and is always blocked "
                  "(HarkTabs 永久禁止列表; cannot be allowed).")


def check_denied(paths, write: bool = False) -> None:
    """Refuse the always-deny list. For writes (and deletes / moves) also refuse a folder that contains a denied one."""
    entries = deny_entries()
    for p in paths:
        if Path(p).name.casefold() in DENY_NAMES:
            raise PermissionError(DENIED_MESSAGE)
        for blocked, managed in entries:
            if is_within(p, blocked) or (write and is_within(blocked, p)):
                raise PermissionError(MANAGED_MESSAGE if managed else DENIED_MESSAGE)


def check_critical(p: Path) -> None:
    """Folders that must never be moved or deleted as a whole, at any level: drive / share roots, the user folder,
    the Users folder and Windows itself."""
    s = str(p)
    if p.parent == p or re.fullmatch(r"\\\\[^\\]+\\[^\\]+\\?", s):
        raise PermissionError("A drive or network share root cannot be moved or deleted.")
    critical = [user_home(), user_home().parent, env_path("SystemRoot"), env_path("ProgramFiles"), env_path("ProgramFiles(x86)")]
    for c in critical:
        if c is not None and path_key(c) == path_key(p):
            raise PermissionError("This system folder cannot be moved or deleted.")


def check_system_write(p: Path) -> None:
    sysroot = env_path("SystemRoot")
    if sysroot is not None and is_within(p, sysroot):
        raise PermissionError("Files inside the Windows folder cannot be changed by file tools.")


def locate(path: str, write: bool = False, cfg: dict = None, allow_pending: bool = False):
    """Resolve path (following symlinks / junctions) and return (real path, info).
    info: root / mode of the most specific workspace containing the real path (None outside workspaces), and
    "outside": True for a write that is not inside a read-write workspace (sandbox / full access only).
    In sandbox mode such a write needs approve_writes(); callers that handle it pass allow_pending=True,
    everyone else is refused (fails closed)."""
    if cfg is None:
        cfg, _ = access_config()
    check_raw_path(path)
    level = file_access(cfg)
    spaces = []
    for w in workspaces(cfg):
        try:
            root = Path(w["path"]).expanduser().resolve()
        except OSError:
            continue
        if root.is_dir():
            spaces.append((root, w["mode"]))
    if not spaces and level == "restricted":
        raise PermissionError("No workspace folders configured. Add one in HarkTabs → MCP 服务 → 本地连接.")
    p = Path(path).expanduser()
    if not p.is_absolute():
        if not spaces:
            raise PermissionError("Use a full path (for example D:\\Code\\app\\README.md): there are no workspace folders "
                                  "for a relative path to start from.")
        p = spaces[0][0] / p
    given = Path(os.path.abspath(p))
    p = p.resolve()
    check_denied([given, p], write)
    inside = [s for s in spaces if is_within(p, s[0])]
    root, mode = max(inside, key=lambda s: len(path_key(s[0]))) if inside else (None, None)
    info = {"root": root, "mode": mode, "outside": False}
    if level == "restricted":
        if not inside:
            raise PermissionError("Path is outside the workspace folders (file access level: 受限 restricted).")
        if write and mode != "write":
            raise PermissionError(f"Workspace {root} is read-only (只读).")
        return p, info
    if write:
        check_system_write(p)
        if mode != "write":
            info["outside"] = True
            if level == "sandbox" and not allow_pending:
                where = f"in read-only workspace {root}" if root else "outside the workspaces"
                raise PermissionError(f"{p} is {where}; writing there needs approval on the PC.")
    return p, info


def approve_writes(op: str, targets: list, cfg: dict, summary: str, preview: str = "") -> str:
    """targets: [(real path, info)] from locate(write=True, allow_pending=True). Writes outside read-write workspaces
    ask the PC user in sandbox mode (拒绝 / 允许一次 / 允许并加入工作区) and run directly with full access.
    Every such write is recorded in logs/commands.log. Returns "" (inside workspaces), "approved" or "full"."""
    outside = [str(p) for p, info in targets if info.get("outside")]
    if not outside:
        return ""
    level = file_access(cfg)
    if level == "full":
        how = "full"
    elif level == "sandbox":
        detail = {"op": op, "paths": outside[:4]}
        if preview:
            detail["preview"] = preview[:1000]
        ask_pc("file_write", command=summary, cwd=str(Path(outside[0]).parent), **detail)
        how = "approved"
    else:
        raise PermissionError("Path is outside the workspace folders.")
    audit(how, op, summary, outside[0])
    return how


def require_write_target(p: Path) -> None:
    """Refuse hard-linked files: writing them would also change a copy outside the workspace."""
    try:
        st = os.stat(p)
    except FileNotFoundError:
        return
    if not os.path.isdir(p) and st.st_nlink > 1:
        raise PermissionError("This file has hard links; edit it outside HarkTabs if you really mean to.")


def require_read_target(p: Path, info: dict) -> None:
    """Outside the workspaces a hard-linked file could be another name for a denied file, so it is not read."""
    if info.get("root") is not None:
        return
    try:
        linked = p.is_file() and os.stat(p).st_nlink > 1
    except OSError:
        return
    if linked:
        raise PermissionError("This file outside the workspaces has hard links and is not read.")


def walk_files(base: Path, cfg: dict, limit: int = 20000, deadline: float = 0.0, content: bool = False):
    """Yield files under base without leaving the allowed area through links. Skips heavy folders and denied places."""
    count = 0
    for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
        if deadline and time.time() > deadline:
            return
        kept = []
        for d in sorted(dirnames, key=str.lower):
            if d in SKIP_DIRS:
                continue
            full = Path(dirpath) / d
            if full.is_symlink() or (hasattr(os.path, "isjunction") and os.path.isjunction(full)):
                continue
            try:
                locate(str(full), cfg=cfg)
            except (PermissionError, ValueError, OSError):
                continue
            kept.append(d)
        dirnames[:] = kept
        for f in sorted(filenames, key=str.lower):
            full = Path(dirpath) / f
            try:
                _, info = locate(str(full), cfg=cfg)
                if content:
                    require_read_target(full, info)
            except (PermissionError, ValueError, OSError):
                continue
            yield full
            count += 1
            if count >= limit:
                return


# ---------------- tool switches ----------------
# Default: file tools on, command / process tools off. Command tools also need the PC user's
# approval for every call (dialog in HarkTabs).
TOOL_DEFAULTS = {
    "list_projects": True, "list_dir": True, "read_file": True, "read_image": True, "search_files": True, "search_text": True, "file_info": True,
    "write_file": True, "edit_file": True, "create_folder": True, "move_path": True, "delete_path": True,
    "run_command": False, "start_process": False, "send_input": False, "stop_process": False,
    "list_processes": False, "read_process_log": False,
    "list_windows": False, "focus_window": False, "screenshot_window": False, "read_window_text": False,
    "type_text": False, "send_keys": False,
    "github_list_accounts": False, "github_open_url": False, "github_read_page": False,
    "github_list_invitations": False, "github_respond_invitation": False,
    "agent_list_sessions": False, "agent_send": False, "agent_wait_reply": False,
    "hub_board": True,
}


def tool_enabled(cfg: dict, name: str) -> bool:
    tools = cfg.get("tools") if isinstance(cfg.get("tools"), dict) else {}
    value = tools.get(name)
    return value if isinstance(value, bool) else TOOL_DEFAULTS.get(name, False)


# ---------------- approval on the PC ----------------
def ask_pc(kind: str, http_timeout: float = 400, **detail) -> None:
    """Ask the person at the PC (HarkTabs dialog). Raises unless they approve. Fails closed."""
    url = os.environ.get("HARKMCP_CONFIRM_URL", "").strip()
    token = os.environ.get("HARKMCP_CONFIRM_TOKEN", "").strip()
    target = urllib.parse.urlparse(url)
    if not token or target.scheme != "http" or target.hostname != "127.0.0.1" or target.path != "/confirm":
        raise PermissionError("This tool needs approval on the PC, but HarkTabs is not available. Start 电脑 MCP from HarkTabs.")
    access = ACCESS.get() or {}
    key = access.get("id", "")
    try:
        grant = load_config()["keys"].get(key)
        label = grant.get("name", key) if isinstance(grant, dict) else key
    except (OSError, ValueError):
        label = key
    # key_id lets HarkTabs show the approval card in the window of the Hark account this key belongs to
    body = json.dumps({"kind": kind, "key": label, "key_id": key, "service": os.environ.get("HARKMCP_SERVICE_ID", ""), **detail}).encode()
    request = urllib.request.Request(url, data=body, method="POST",
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=max(5.0, float(http_timeout))) as response:  # HarkTabs answers within 2 min per dialog, at most 2 queued
            answer = json.loads(response.read() or b"{}")
    except (OSError, ValueError, urllib.error.URLError):
        raise PermissionError("Could not get approval from HarkTabs; nothing was run.")
    if answer.get("approved") is not True:
        raise PermissionError(answer.get("reason") or "The PC user declined. Nothing was run.")


# ---------------- GitHub accounts in HarkTabs ----------------
# The github_* tools use the GitHub accounts signed in inside HarkTabs (partitions persist:github, persist:github-N).
# HarkTabs does the work (github-tools.js) behind POST /github on the same local confirm channel (127.0.0.1, random port,
# per-launch token). Cookies and tokens never leave HarkTabs; only page text / results come back. Accepting or declining
# an invitation always shows a HarkTabs dialog on the PC. HarkTabs re-checks the key's permission and the tool switch.
GITHUB_TOOL_LEVELS = {
    "github_list_accounts": "read", "github_open_url": "read", "github_read_page": "read",
    "github_list_invitations": "read", "github_respond_invitation": "full",
}
GITHUB_LOGIN = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$")
GITHUB_REPO = re.compile(r"^[A-Za-z0-9._-]{1,100}$")
GITHUB_ACCOUNT = re.compile(r"^github(?:-[0-9]{1,6})?$")


def github_url_ok(url: str) -> str:
    """Only https://github.com and its paths (no subdomain, credentials or port). Returns the URL or raises ValueError."""
    if not isinstance(url, str):
        raise ValueError("url must be text")
    s = url.strip()
    if not s or len(s) > 2000 or re.search(r"[\x00-\x20\x7f\\]", s):
        raise ValueError("Only https://github.com URLs are allowed (no spaces, control characters or backslashes).")
    u = urllib.parse.urlsplit(s)
    try:
        port = u.port
    except ValueError:
        port = "bad"
    if u.scheme.lower() != "https" or (u.hostname or "") != "github.com" or u.username or u.password or port is not None \
            or not re.match(r"^https://github\.com(/|$)", s, re.I):
        raise ValueError("Only https://github.com URLs are allowed.")
    return s


def github_account_ok(account_id: str) -> str:
    s = account_id.strip() if isinstance(account_id, str) else ""
    if s and not GITHUB_ACCOUNT.match(s):
        raise ValueError("account_id looks like 'github' or 'github-2'; call github_list_accounts first.")
    return s


def github_target_ok(target: str) -> str:
    """'owner/repo', 'org:NAME' or an invitation page URL. Returns it trimmed or raises ValueError."""
    s = target.strip() if isinstance(target, str) else ""
    if s.lower().startswith("https://"):
        path = urllib.parse.urlsplit(github_url_ok(s)).path.strip("/")
        m = re.match(r"^orgs/([^/]+)/invitation$", path, re.I) or re.match(r"^([^/]+)/([^/]+)/invitations$", path)
        if not m:
            raise ValueError("This URL is not an invitation page.")
        s = "org:" + m.group(1) if path.lower().startswith("orgs/") else m.group(1) + "/" + m.group(2)
    m = re.match(r"^(?:org:|orgs/)([^/\s]+)$", s, re.I)
    if m and GITHUB_LOGIN.match(m.group(1)):
        return "org:" + m.group(1)
    m = re.match(r"^([^/\s]+)/([^/\s]+)$", s)
    if m and GITHUB_LOGIN.match(m.group(1)) and m.group(1).lower() != "orgs" and GITHUB_REPO.match(m.group(2)) \
            and m.group(2) not in (".", "..") and not m.group(2).lower().endswith(".git"):
        return s
    raise ValueError("target must be 'owner/repo' or 'org:NAME'.")


def github_call(action: str, timeout: float = 120, **args) -> str:
    """Ask HarkTabs to do one GitHub action. Fails closed when HarkTabs is not there."""
    url = os.environ.get("HARKMCP_GITHUB_URL", "").strip()
    token = os.environ.get("HARKMCP_CONFIRM_TOKEN", "").strip()
    target = urllib.parse.urlparse(url)
    if not token or target.scheme != "http" or target.hostname != "127.0.0.1" or target.path != "/github":
        raise PermissionError("GitHub tools need a HarkTabs version that has them. Start 电脑 MCP from HarkTabs.")
    access = ACCESS.get() or {}
    key = access.get("id", "")
    try:
        grant = load_config()["keys"].get(key)
        label = grant.get("name", key) if isinstance(grant, dict) else key
    except (OSError, ValueError):
        label = key
    body = json.dumps({"action": action, "key": label, "key_id": key, "service": os.environ.get("HARKMCP_SERVICE_ID", ""),
                       **args}).encode()
    request = urllib.request.Request(url, data=body, method="POST",
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            answer = json.loads(response.read() or b"{}")
    except (OSError, ValueError, urllib.error.URLError):
        raise PermissionError("Could not reach HarkTabs for the GitHub tools; nothing was done.")
    if answer.get("ok") is not True:
        raise PermissionError(str(answer.get("error") or "HarkTabs refused this GitHub action."))
    return clip(str(answer.get("text") or ""))


# ---------------- command authorisation ----------------
# config.json "commands": {"approval": "ask" | "rules" | "all", "rules": [{"program", "args", "workspace"}]}
#   ask   (每次确认, default and when absent): every run_command / start_process / send_input needs the dialog.
#   rules (按规则放行): a plain command whose program + leading arguments match a rule runs without the dialog;
#         anything else still needs it. send_input always needs it.
#   all   (全部放行): no dialog at all. Tool switches, the read-write cwd check, timeout and output cap still apply.
# A rule never matches a command that contains shell chaining, redirection, substitution or variable
# expansion (see parse_command); such commands always need the dialog unless the mode is "all".
APPROVAL_MODES = ("ask", "rules", "all")
MAX_RULES = 200
MAX_RULE_ARGS = 20
UNSAFE_CHARS = frozenset("&|;<>`$%(){}^!")
SMART_QUOTES = frozenset("\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f")
QUOTES = {"powershell": "\"'", "cmd": "\""}
PROGRAM_SUFFIXES = (".exe", ".cmd", ".bat", ".com")
# Programs whose job is running other commands: a rule for them would allow anything, so they never count.
SHELL_PROGRAMS = frozenset({"cmd", "powershell", "pwsh", "powershell_ise", "bash", "sh", "wsl", "wscript", "cscript",
                            "mshta", "rundll32", "regsvr32", "start", "invoke-expression", "iex", "invoke-command", "icm",
                            "start-process", "saps", "runas", "schtasks", "env", "sudo"})


def parse_command(command, shell: str = "powershell"):
    """Split a command into tokens for rule matching. Returns (tokens, "") for a plain command, or
    (None, reason) when it contains anything a rule must never cover: chaining / pipes (& && || | ;),
    redirection (< >), substitution or expansion (` $ $( % %VAR% ! ^ ( ) { }), newlines, control /
    invisible characters, smart quotes, unbalanced or ambiguous quotes, and PowerShell @splat / # comments."""
    if not isinstance(command, str) or not command.strip():
        return None, "empty command"
    for ch in command:
        if ch in "\r\n":
            return None, "contains a newline"
        if ch in UNSAFE_CHARS:
            return None, f"contains {ch!r} (chaining, redirection or substitution)"
        if ch == "\t" or ch == " ":
            continue
        if ch in SMART_QUOTES or unicodedata.category(ch)[0] in "CZ":
            return None, "contains an invisible or special character"
    if re.search(r"\\[\"']", command):
        return None, "ambiguous quotes"
    quotes = QUOTES["cmd"] if shell == "cmd" else QUOTES["powershell"]
    tokens, cur, quote, started, prev = [], [], None, False, ""
    for ch in command:
        if quote:
            if ch == quote:
                quote = None
            else:
                cur.append(ch)
        elif ch in " \t":
            if started:
                tokens.append("".join(cur))
                cur, started = [], False
        elif ch in quotes:
            if prev and prev in quotes:
                return None, "ambiguous quotes"
            quote, started = ch, True
        else:
            if not started and shell != "cmd" and ch in "@#":
                return None, f"starts an argument with {ch!r}"
            cur.append(ch)
            started = True
        prev = ch
    if quote:
        return None, "unbalanced quotes"
    if started:
        tokens.append("".join(cur))
    return (tokens, "") if tokens else (None, "empty command")


def program_key(token: str, nt: bool = IS_WINDOWS) -> str:
    """git.exe / GIT / git -> git on Windows. Programs given with a path never match a rule."""
    p = token.casefold() if nt else token
    if nt:
        for suffix in PROGRAM_SUFFIXES:
            if p.endswith(suffix) and len(p) > len(suffix):
                p = p[: -len(suffix)]
                break
    return p


def plain_token(t) -> bool:
    return isinstance(t, str) and bool(t) and len(t) <= 200 and not re.search(r"[\s\"']", t) and parse_command(t)[0] == [t]


def plain_program(t) -> bool:
    return plain_token(t) and not re.search(r"[\\/:]", t) and program_key(t, True) not in SHELL_PROGRAMS


def approval_mode(cfg: dict) -> str:
    commands = cfg.get("commands") if isinstance(cfg.get("commands"), dict) else {}
    mode = commands.get("approval")
    return mode if mode in APPROVAL_MODES else "ask"


def command_rules(cfg: dict, nt: bool = IS_WINDOWS) -> list:
    """Valid rules only; anything malformed is ignored (fails towards asking)."""
    commands = cfg.get("commands") if isinstance(cfg.get("commands"), dict) else {}
    out = []
    for r in (commands.get("rules") if isinstance(commands.get("rules"), list) else [])[:MAX_RULES]:
        if not isinstance(r, dict) or not plain_program(r.get("program")):
            continue
        args = r.get("args", [])
        if not isinstance(args, list) or len(args) > MAX_RULE_ARGS or not all(plain_token(a) for a in args):
            continue
        ws = r.get("workspace", "*")
        if not isinstance(ws, str) or not ws.strip():
            continue
        out.append({"program": program_key(r["program"], nt), "args": list(args), "workspace": ws.strip()})
    return out


def rule_text(rule: dict) -> str:
    return " ".join([rule["program"], *rule["args"]])


def shadowed_in_cwd(program: str, wd: Path, nt: bool = IS_WINDOWS) -> bool:
    """A file named like the program in the working folder (git.bat, npm.cmd ...) could be run instead of the
    real program (cmd searches the current folder first). Such a command is never rule-allowed."""
    key = program_key(program, nt)
    try:
        with os.scandir(wd) as entries:
            for entry in entries:
                name = entry.name.casefold() if nt else entry.name
                if name == key or name.rsplit(".", 1)[0] == key:
                    return True
    except OSError:
        return True
    return False


def matching_rule(cfg: dict, command: str, shell: str, wd: Path, root: Path, nt: bool = IS_WINDOWS):
    tokens, _ = parse_command(command, shell)
    if not tokens or not plain_program(tokens[0]):
        return None
    key = program_key(tokens[0], nt)
    for rule in command_rules(cfg, nt):
        if rule["program"] != key or tokens[1:1 + len(rule["args"])] != rule["args"]:
            continue
        if rule["workspace"] != "*":
            try:
                if path_key(Path(rule["workspace"]).expanduser().resolve(), nt) != path_key(root, nt):
                    continue
            except OSError:
                continue
        if shadowed_in_cwd(tokens[0], wd, nt):
            return None
        return rule
    return None


AUDIT_MAX = 1024 * 1024


def audit(how: str, kind: str, command: str, cwd: str) -> None:
    """Append-only record of every command that ran (logs/commands.log in the HarkMCP data folder)."""
    try:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        path = LOG_DIR / "commands.log"
        if path.exists() and path.stat().st_size > AUDIT_MAX:
            os.replace(path, LOG_DIR / "commands.log.1")
        access = ACCESS.get() or {}
        line = json.dumps({"time": time.strftime("%Y-%m-%d %H:%M:%S"), "key": access.get("id", ""), "how": how,
                           "kind": kind, "cwd": cwd, "command": command}, ensure_ascii=False)
        with open(path, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def authorize(kind: str, command: str, cwd: Path, root: Path, shell: str = "", **detail) -> str:
    """Decide whether a command may run. Returns "all", "rule: <text>" or "approved"; raises when refused."""
    cfg = load_config()
    mode = approval_mode(cfg)
    how = ""
    if mode == "all":
        how = "all"
    elif mode == "rules" and kind in ("run_command", "start_process"):
        rule = matching_rule(cfg, command, shell, cwd, root)
        if rule:
            how = "rule: " + rule_text(rule)
    if not how:
        ask_pc(kind, command=command, cwd=str(cwd), shell=shell, workspace=str(root), **detail)
        how = "approved"
    audit(how, kind, command, str(cwd))
    return how


def run_env(how: str):
    """Rule-allowed commands never pick up a program from the current folder."""
    return dict(os.environ, NoDefaultCurrentDirectoryInExePath="1") if how.startswith("rule") else None


def shell_argv(command: str, shell: str) -> list:
    if shell == "cmd":
        return ["cmd.exe", "/d", "/s", "/c", "chcp 65001>nul & " + command]
    prefix = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; "
    return ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", prefix + command]


NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
NEW_GROUP = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)


def kill_tree(proc) -> None:
    if IS_WINDOWS:
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, creationflags=NO_WINDOW)
    else:
        proc.kill()


def command_shell(shell: str) -> str:
    if shell not in ("powershell", "cmd"):
        raise ValueError("shell must be 'powershell' or 'cmd'.")
    return shell


# ---------------- text helpers ----------------
def decode_with(b: bytes):
    """Return (text, encoding, bom). Keeps the file's encoding for edits."""
    if b.startswith(b"\xef\xbb\xbf"):
        return b[3:].decode("utf-8", errors="replace"), "utf-8", b"\xef\xbb\xbf"
    for enc in ("utf-8", "gbk"):
        try:
            return b.decode(enc), enc, b""
        except UnicodeDecodeError:
            pass
    raise ValueError("This file is not UTF-8 or GBK text; edit_file only changes text files.")


def looks_binary(b: bytes) -> bool:
    return b"\x00" in b[:8192]


MAX_READ_BYTES = 10 * 1024 * 1024   # read_file loads files up to this size at once; bigger files stream by line
MAX_SEARCH_BYTES = 2 * 1024 * 1024  # search_text skips bigger files
MAX_EDIT_BYTES = 10 * 1024 * 1024


def send_to_recycle_bin(p: Path) -> str:
    if IS_WINDOWS:
        import ctypes
        from ctypes import wintypes

        class SHFILEOPSTRUCTW(ctypes.Structure):
            _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT), ("pFrom", wintypes.LPCWSTR),
                        ("pTo", wintypes.LPCWSTR), ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wintypes.BOOL),
                        ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", wintypes.LPCWSTR)]
        FO_DELETE, FOF_SILENT, FOF_NOCONFIRMATION, FOF_ALLOWUNDO, FOF_NOERRORUI = 3, 0x4, 0x10, 0x40, 0x400
        op = SHFILEOPSTRUCTW(None, FO_DELETE, str(p) + "\0", None,
                             FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI, False, None, None)
        code = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
        if code != 0 or op.fAnyOperationsAborted or p.exists():
            raise OSError(f"Could not move to the Recycle Bin (code {code}). Nothing was deleted.")
        return "Recycle Bin"
    # Development / tests on other systems: move into the service's own trash folder.
    trash = HOME / "trash" / time.strftime("%Y%m%d-%H%M%S")
    trash.mkdir(parents=True, exist_ok=True)
    shutil.move(str(p), str(trash / p.name))
    return str(trash)


# ---------------- MCP server ----------------
CFG = load_config()

def cli(args: list) -> bool:
    if args[:1] == ["newkey"] and (len(args) == 2 or len(args) == 4 and args[2] == "--account-id"):
        print(new_key(CFG, args[1], args[3] if len(args) == 4 else ""))
    elif args[:1] == ["revoke"] and len(args) == 2:
        CFG["keys"].pop(args[1], None)
        save_config(CFG)
        print(f"Revoked '{args[1]}'. Takes effect on the next request.")
    elif args[:1] == ["keys"]:
        print("\n".join(CFG["keys"].keys()) or "(no keys)")
    else:
        return False
    return True


if __name__ == "__main__" and cli(sys.argv[1:]):
    sys.exit(0)

from mcp.server.mcpserver import MCPServer  # noqa: E402
from mcp.server.mcpserver.exceptions import ToolError  # noqa: E402
from mcp.server.mcpserver import Image  # noqa: E402

mcp = MCPServer(
    name="harktabs-pc",
    instructions=(
        "Tools on this Windows PC. Call list_projects first: it shows the file access level and the workspace "
        "folders, each read-only (只读) or read-write (可读写). At 受限 file tools only work inside these folders; at 沙箱模式 "
        "read tools can read any folder (full paths) and writes outside read-write workspaces ask the PC user; at 完全访问 "
        "everything except blocked places is allowed. Relative paths start at the first workspace. Some tools may be "
        "switched off by the user. github_* tools use the GitHub accounts signed in inside HarkTabs (call github_list_accounts "
        "first; accepting or declining an invitation asks the PC user every time). hub_board shows the 本地统筹中心 board; the other "
        "hub_* tools only exist for connections with the 统筹中心 role. App control tools (list_windows, screenshot_window, read_window_text, type_text, "
        "send_keys) only reach apps the user allowed. run_command and process tools run in PowerShell by "
        "default and usually need the user's approval on the PC; commands joined with && | ; or using redirection / "
        "$(...) / %VAR% always ask, so prefer one plain command per call."
    ),
)


def pc_tool(level):
    def register(function):
        name = function.__name__

        @functools.wraps(function)
        def checked(*args, **kwargs):
            try:
                cfg = require_permission(level)
                if not tool_enabled(cfg, name):
                    raise PermissionError(f"The tool '{name}' is switched off in HarkTabs (本地连接 → 工具).")
                return function(*args, **kwargs)
            except (OSError, ValueError) as error:
                # Anticipated refusals and file errors: the caller sees the reason, not a generic crash.
                raise ToolError(str(error) or error.__class__.__name__) from error
        return mcp.tool()(checked)
    return register


# ---- read tools ----
@pc_tool("read")
def list_projects() -> str:
    """List the workspace folders, whether each is read-only or read-write, and the folders directly inside each."""
    cfg = access_config()[0]
    level = file_access(cfg)
    out = [f"File access level: {FILE_ACCESS_TEXT[level]}. " + {
        "restricted": "File tools only work inside the workspace folders below.",
        "sandbox": "Read tools can read any folder on this PC (full paths), except blocked places such as keys and "
                   "browser data. Writing inside read-write workspaces works directly; writing anywhere else asks the PC "
                   "user first.",
        "full": "Read and write tools can use any folder on this PC (full paths), except blocked places such as keys "
                "and browser data."}[level]]
    for w in workspaces(cfg):
        r, label = w["path"], "read-write" if w["mode"] == "write" else "read-only"
        p = Path(r)
        if not p.is_dir():
            out.append(f"{r}  [{label}]  (missing)")
            continue
        try:
            subs = sorted(x.name for x in p.iterdir() if x.is_dir() and not x.name.startswith("."))
        except OSError:
            subs = []
        out.append(f"{r}  [{label}]\n  " + "\n  ".join(subs) if subs else f"{r}  [{label}]  (empty)")
    if len(out) == 1:
        out.append("No workspace folders configured.")
    return "\n".join(out)


@pc_tool("read")
def list_dir(path: str = ".", depth: int = 1) -> str:
    """List files and folders under path (depth 1-4). Skips .git and node_modules."""
    cfg, _ = access_config()
    base, _ = locate(path, cfg=cfg)
    if not base.is_dir():
        return f"Not a folder: {base}"
    depth = max(1, min(depth, 4))
    lines = []

    def walk(p: Path, d: int, indent: str):
        try:
            items = sorted(p.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower()))
        except PermissionError:
            lines.append(indent + "[no permission]")
            return
        for x in items:
            if x.name in SKIP_DIRS:
                continue
            try:
                locate(str(x), cfg=cfg)
            except (PermissionError, ValueError, OSError):
                continue
            if x.is_dir():
                lines.append(f"{indent}{x.name}/" + ("  -> link" if x.is_symlink() else ""))
                if d < depth and not x.is_symlink():
                    walk(x, d + 1, indent + "  ")
            else:
                lines.append(f"{indent}{x.name}  ({x.stat().st_size} B)")
            if len(lines) > 2000:
                return

    walk(base, 1, "")
    return clip(f"{base}\n" + "\n".join(lines))


@pc_tool("read")
def read_file(path: str, start_line: int = 1, max_lines: int = 2000) -> str:
    """Read a text file. Use start_line/max_lines (max 5000) for big files. Output is capped at 60,000 characters."""
    p, info = locate(path)
    if not p.is_file():
        return f"Not a file: {p}"
    require_read_target(p, info)
    s = max(1, start_line)
    max_lines = max(1, min(max_lines, 5000))
    size = p.stat().st_size
    with open(p, "rb") as f:
        if looks_binary(f.read(8192)):
            return f"{p} looks like a binary file ({size} B); not shown."
        f.seek(0)
        if size <= MAX_READ_BYTES:
            lines = decode(f.read()).splitlines()
            chunk = lines[s - 1: s - 1 + max_lines]
            total = str(len(lines))
        else:
            chunk = []
            for i, raw in enumerate(f, 1):
                if i >= s:
                    chunk.append(decode(raw).rstrip("\r\n"))
                if len(chunk) >= max_lines:
                    break
            total = f"? ({size} B, large file)"
    head = f"{p}  (lines {s}-{s + len(chunk) - 1} of {total})\n"
    return clip(head + "\n".join(chunk))


IMAGE_FORMATS = {
    ".png": ("png", "image/png"), ".jpg": ("jpeg", "image/jpeg"), ".jpeg": ("jpeg", "image/jpeg"),
    ".webp": ("webp", "image/webp"), ".gif": ("gif", "image/gif"), ".bmp": ("bmp", "image/bmp"),
}
MAX_IMAGE_READ_BYTES = 10 * 1024 * 1024


def load_image_item(path: str):
    """Locate and read a local raster image under the same read/deny rules as read_file."""
    p, info = locate(path)
    if not p.is_file():
        raise ValueError(f"Not a file: {p}")
    require_read_target(p, info)
    ext = p.suffix.lower()
    if ext not in IMAGE_FORMATS:
        raise ValueError(f"Unsupported image format '{ext}' (supported: png, jpg, jpeg, webp, gif, bmp).")
    size = p.stat().st_size
    if size <= 0 or size > MAX_IMAGE_READ_BYTES:
        raise ValueError(f"Image must be between 1 B and {MAX_IMAGE_READ_BYTES} B (got {size} B).")
    data = p.read_bytes()
    fmt, mime = IMAGE_FORMATS[ext]
    return p, size, fmt, mime, data


@pc_tool("read")
def read_image(path: str, as_text: bool = False) -> list[str | Image] | str:
    """Read a local image file (PNG, JPEG, WebP, GIF, BMP, up to 10 MB) so it displays directly in chat.
    as_text=true returns a data:image/...;base64,... string for clients that drop MCP image items."""
    p, size, fmt, mime, data = load_image_item(path)
    if as_text:
        import base64
        return f"{p} ({size} B)\ndata:{mime};base64," + base64.b64encode(data).decode("ascii")
    return [f"{p} ({size} B)", Image(data=data, format=fmt)]


@pc_tool("read")
def search_files(pattern: str, path: str = ".", max_results: int = 200) -> str:
    """Find files by name under path. pattern is a wildcard like '*.py' or 'config*'; without wildcards it matches part of the name. Case-insensitive."""
    import fnmatch
    cfg, _ = access_config()
    base, _ = locate(path, cfg=cfg)
    if not base.is_dir():
        return f"Not a folder: {base}"
    max_results = max(1, min(max_results, 1000))
    pat = pattern.strip().lower()
    if not pat:
        raise ValueError("pattern is empty.")
    wild = any(ch in pat for ch in "*?[")
    hits, deadline = [], time.time() + 30
    for f in walk_files(base, cfg, deadline=deadline):
        n = f.name.lower()
        if fnmatch.fnmatchcase(n, pat) if wild else pat in n:
            hits.append(str(f))
            if len(hits) >= max_results:
                hits.append(f"... stopped at {max_results} results")
                break
    if time.time() > deadline:
        hits.append("... stopped after 30 s; narrow the path")
    return clip("\n".join(hits) or "No matching files.")


@pc_tool("read")
def search_text(query: str, path: str = ".", file_pattern: str = "*", regex: bool = False,
                case_sensitive: bool = False, max_results: int = 200) -> str:
    """Search text inside files under path. Returns file:line: text. Skips binary files, files over 2 MB, .git and node_modules."""
    import fnmatch
    cfg, _ = access_config()
    base, info = locate(path, cfg=cfg)
    if not query:
        raise ValueError("query is empty.")
    flags = 0 if case_sensitive else re.I
    try:
        rx = re.compile(query if regex else re.escape(query), flags)
    except re.error as e:
        raise ValueError(f"Bad regular expression: {e}")
    max_results = max(1, min(max_results, 1000))
    hits, deadline = [], time.time() + 30
    if base.is_file():
        require_read_target(base, info)
    files = [base] if base.is_file() else walk_files(base, cfg, deadline=deadline, content=True)
    pat = (file_pattern or "*").lower()
    for f in files:
        if time.time() > deadline:
            hits.append("... stopped after 30 s; narrow the path or file_pattern")
            break
        if not fnmatch.fnmatchcase(f.name.lower(), pat):
            continue
        try:
            if f.stat().st_size > MAX_SEARCH_BYTES:
                continue
            b = f.read_bytes()
        except OSError:
            continue
        if looks_binary(b):
            continue
        for i, line in enumerate(decode(b).splitlines(), 1):
            if rx.search(line):
                hits.append(f"{f}:{i}: {line.strip()[:300]}")
                if len(hits) >= max_results:
                    hits.append(f"... stopped at {max_results} results")
                    return clip("\n".join(hits))
    return clip("\n".join(hits) or "No matches.")


@pc_tool("read")
def file_info(path: str) -> str:
    """Show type, size, modified time and which workspace (read-only or read-write) a path belongs to."""
    p, ws = locate(path)
    where = (f"workspace {ws['root']} ({'read-write' if ws['mode'] == 'write' else 'read-only'})" if ws["root"]
             else "outside the workspaces (writing here asks the PC user unless file access is 完全访问)")
    if not p.exists():
        return f"{p}: does not exist ({where})"
    st = p.stat()
    kind = "folder" if p.is_dir() else "file"
    when = lambda t: time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(t))
    try:
        size = f"size: {st.st_size} B" if kind == "file" else f"items: {sum(1 for _ in p.iterdir())}"
    except OSError:
        size = "items: ? (no permission)"
    return "\n".join([
        f"path: {p}", f"type: {kind}", size,
        f"modified: {when(st.st_mtime)}", f"created: {when(getattr(st, 'st_birthtime', st.st_ctime))}",
        f"location: {where}",
    ])


# ---- write tools ----
# Inside read-write workspaces they work directly. Outside them (or in read-only workspaces): refused at 受限,
# asked on the PC at 沙箱模式 (拒绝 / 允许一次 / 允许并加入工作区), allowed at 完全访问. The deny list always applies.
def write_target(path: str, cfg: dict):
    return locate(path, write=True, cfg=cfg, allow_pending=True)


def recheck(p: Path, info: dict, cfg: dict) -> None:
    """After creating parent folders: the path must not have moved somewhere that needs a new approval."""
    _, again = locate(str(p), write=True, cfg=cfg, allow_pending=True)
    if again["outside"] and not info["outside"]:
        raise PermissionError("The folder changed while writing; nothing was written.")


def is_workspace_root(p: Path, cfg: dict) -> bool:
    for w in workspaces(cfg):
        try:
            if path_key(Path(w["path"]).expanduser().resolve()) == path_key(p):
                return True
        except OSError:
            continue
    return False


@pc_tool("write")
def write_file(path: str, content: str, append: bool = False, create_only: bool = False) -> str:
    """Create or overwrite a text file (UTF-8). append=true adds to the end; create_only=true refuses to overwrite. Creates folders as needed.
    Outside read-write workspaces this may need the PC user's approval (depends on the file access level)."""
    cfg, _ = access_config()
    p, info = write_target(path, cfg)
    if p.is_dir():
        return f"Is a folder: {p}"
    if create_only and p.exists():
        return f"Already exists, not overwritten: {p}"
    require_write_target(p)
    action = "append to" if append else ("overwrite" if p.exists() else "create")
    approve_writes("write_file", [(p, info)], cfg, f"{action} {p} ({len(content)} chars)", preview=content)
    p.parent.mkdir(parents=True, exist_ok=True)
    recheck(p, info, cfg)
    with open(p, "a" if append else "w", encoding="utf-8", newline="") as f:
        f.write(content)
    return f"{'Appended' if append else 'Wrote'} {len(content)} chars to {p}"


@pc_tool("write")
def edit_file(path: str, old_text: str, new_text: str, replace_all: bool = False) -> str:
    """Replace old_text with new_text in a text file. old_text must appear exactly once unless replace_all=true. Keeps the file's encoding.
    Outside read-write workspaces this may need the PC user's approval."""
    cfg, _ = access_config()
    p, info = write_target(path, cfg)
    if not p.is_file():
        return f"Not a file: {p}"
    require_write_target(p)
    if not old_text:
        raise ValueError("old_text is empty.")
    if p.stat().st_size > MAX_EDIT_BYTES:
        raise ValueError("File is larger than 10 MB.")
    raw = p.read_bytes()
    if looks_binary(raw):
        raise ValueError("This looks like a binary file.")
    text, enc, bom = decode_with(raw)
    count = text.count(old_text)
    if count == 0:
        return "old_text was not found; nothing changed."
    if count > 1 and not replace_all:
        return f"old_text appears {count} times; add more context or set replace_all=true. Nothing changed."
    approve_writes("edit_file", [(p, info)], cfg, f"edit {p} (replace {count if replace_all else 1} occurrence(s))",
                   preview=f"- {old_text[:450]}\n+ {new_text[:450]}")
    text = text.replace(old_text, new_text) if replace_all else text.replace(old_text, new_text, 1)
    pending = p.with_name(p.name + ".harkmcp-edit")
    pending.write_bytes(bom + text.encode(enc))
    os.replace(pending, p)
    return f"Replaced {count if replace_all else 1} occurrence(s) in {p}"


@pc_tool("write")
def create_folder(path: str) -> str:
    """Create a folder (and missing parent folders). Outside read-write workspaces this may need the PC user's approval."""
    cfg, _ = access_config()
    p, info = write_target(path, cfg)
    if p.is_dir():
        return f"Folder ready: {p}"
    approve_writes("create_folder", [(p, info)], cfg, f"create folder {p}")
    p.mkdir(parents=True, exist_ok=True)
    return f"Folder ready: {p}"


@pc_tool("write")
def move_path(source: str, destination: str, overwrite: bool = False) -> str:
    """Move or rename a file or folder. Will not overwrite unless overwrite=true (files only).
    Places outside read-write workspaces may need the PC user's approval (one dialog for both)."""
    cfg, _ = access_config()
    src, src_info = write_target(source, cfg)
    if not src.exists():
        return f"Does not exist: {src}"
    if is_workspace_root(src, cfg):
        raise PermissionError("A workspace folder itself cannot be moved.")
    check_critical(src)
    dst, dst_info = write_target(destination, cfg)
    if dst.exists() and path_key(dst) != path_key(src):
        if not overwrite or dst.is_dir():
            return f"Destination already exists: {dst}"
        require_write_target(dst)
    if src.is_dir() and is_within(dst, src):
        raise ValueError("Cannot move a folder into itself.")
    approve_writes("move_path", [(src, src_info), (dst, dst_info)], cfg, f"move {src} -> {dst}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    recheck(dst, dst_info, cfg)
    if dst.exists() and overwrite:
        os.replace(src, dst)
    else:
        shutil.move(str(src), str(dst))
    return f"Moved {src} -> {dst}"


@pc_tool("write")
def delete_path(path: str) -> str:
    """Delete a file or folder by moving it to the Windows Recycle Bin (can be restored). Workspace folders themselves cannot be deleted.
    Outside read-write workspaces this may need the PC user's approval."""
    cfg, _ = access_config()
    p, info = write_target(path, cfg)
    if not p.exists() and not p.is_symlink():
        return f"Does not exist: {p}"
    if is_workspace_root(p, cfg):
        raise PermissionError("A workspace folder itself cannot be deleted.")
    check_critical(p)
    approve_writes("delete_path", [(p, info)], cfg, f"delete {p} (to the Recycle Bin)")
    where = send_to_recycle_bin(p)
    return f"Moved {p} to {where}"


# ---- commands and processes (off by default; every run needs approval on the PC) ----
def command_cwd(cwd: str):
    wd, ws = locate(cwd, write=True, allow_pending=True)
    if ws["outside"]:
        where = f"workspace {ws['root']} is read-only" if ws["root"] else "it is outside the workspaces"
        raise PermissionError(f"Commands only run inside read-write workspaces; {where}.")
    if not wd.is_dir():
        raise ValueError(f"Not a folder: {wd}")
    return wd, ws["root"]


@pc_tool("full")
def run_command(command: str, cwd: str = ".", timeout_sec: int = 120, shell: str = "powershell") -> str:
    """Run a command and wait for it (max 1800 s). Depending on the PC user's settings it needs their approval in
    HarkTabs, or runs at once when it matches one of their rules.
    cwd must be inside a read-write workspace. shell: 'powershell' (default) or 'cmd'. Output is capped.
    For servers or anything long-running use start_process instead."""
    shell = command_shell(shell)
    wd, root = command_cwd(cwd)
    timeout_sec = max(1, min(timeout_sec, 1800))
    if not command.strip():
        raise ValueError("command is empty.")
    how = authorize("run_command", command, wd, root, shell=shell, timeout=timeout_sec)
    t0 = time.time()
    proc = subprocess.Popen(shell_argv(command, shell), cwd=str(wd), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            stdin=subprocess.DEVNULL, creationflags=NO_WINDOW | NEW_GROUP, env=run_env(how))
    try:
        out_b, err_b = proc.communicate(timeout=timeout_sec)
    except subprocess.TimeoutExpired:
        kill_tree(proc)
        out_b, err_b = proc.communicate()
        return clip(f"TIMEOUT after {timeout_sec}s (process tree killed)\n{decode(out_b or b'')}{decode(err_b or b'')}")
    out, err = decode(out_b), decode(err_b)
    allowed = "" if how == "approved" else f", allowed by {'rule ' + how[6:] if how.startswith('rule') else '全部放行'}"
    msg = f"exit code {proc.returncode}  ({time.time() - t0:.1f}s, cwd {wd}{allowed})\n"
    if out:
        msg += "--- stdout ---\n" + out
    if err:
        msg += "\n--- stderr ---\n" + err
    return clip(msg)


PROCS: dict = {}  # name -> {"proc", "log", "command", "cwd", "started"}
PROCS_LOCK = threading.Lock()


def process_name(name: str) -> str:
    if not re.fullmatch(r"[\w.-]{1,80}", name) or name in (".", ".."):
        raise ValueError("Use a short process name without folders.")
    return name


@pc_tool("full")
def start_process(name: str, command: str, cwd: str = ".", shell: str = "powershell") -> str:
    """Start a long-running program in the background (e.g. a local dev server). Needs the PC user's approval in
    HarkTabs unless their settings allow it (rules / allow all).
    cwd must be inside a read-write workspace. Output goes to logs/<name>.log; read it with read_process_log."""
    process_name(name)
    shell = command_shell(shell)
    wd, root = command_cwd(cwd)
    with PROCS_LOCK:
        cur = PROCS.get(name)
        if cur and cur["proc"].poll() is None:
            return f"'{name}' is already running (pid {cur['proc'].pid})."
    how = authorize("start_process", command, wd, root, shell=shell, name=name)
    with PROCS_LOCK:
        cur = PROCS.get(name)
        if cur and cur["proc"].poll() is None:
            return f"'{name}' is already running (pid {cur['proc'].pid})."
        LOG_DIR.mkdir(exist_ok=True)
        log_path = LOG_DIR / f"{name}.log"
        logf = open(log_path, "wb")
        proc = subprocess.Popen(
            shell_argv(command, shell), cwd=str(wd), stdout=logf, stderr=subprocess.STDOUT,
            stdin=subprocess.PIPE, creationflags=NO_WINDOW | NEW_GROUP, env=run_env(how),
        )
        PROCS[name] = {"proc": proc, "log": log_path, "command": command, "root": str(root),
                       "cwd": str(wd), "started": time.strftime("%Y-%m-%d %H:%M:%S")}
    return f"Started '{name}' (pid {proc.pid}). Log: {log_path}"


@pc_tool("full")
def send_input(name: str, text: str) -> str:
    """Type a line into a running process's console (e.g. 'stop' for a running server). Needs the PC user's approval
    in HarkTabs unless they chose 全部放行 (rules never cover typed input)."""
    p = PROCS.get(process_name(name))
    if not p or p["proc"].poll() is not None:
        return f"'{name}' is not running."
    authorize("send_input", text, Path(p["cwd"]), Path(p.get("root", p["cwd"])), name=name)
    p["proc"].stdin.write((text + "\n").encode("utf-8"))
    p["proc"].stdin.flush()
    return f"Sent to '{name}': {text}"


@pc_tool("full")
def stop_process(name: str) -> str:
    """Force-stop a process started with start_process (and its children).
    For stateful servers prefer send_input(name, 'stop') first so data saves cleanly."""
    p = PROCS.get(process_name(name))
    if not p or p["proc"].poll() is not None:
        return f"'{name}' is not running."
    kill_tree(p["proc"])
    return f"Stopped '{name}'."


@pc_tool("full")
def list_processes() -> str:
    """Show processes started with start_process and whether they still run."""
    if not PROCS:
        return "None."
    rows = []
    for n, p in PROCS.items():
        code = p["proc"].poll()
        state = "running" if code is None else f"exited ({code})"
        rows.append(f"{n}: {state}, pid {p['proc'].pid}, since {p['started']}, cmd: {p['command']}")
    return "\n".join(rows)


@pc_tool("full")
def read_process_log(name: str, tail_lines: int = 200) -> str:
    """Read the last lines of a background process's output."""
    log_path = LOG_DIR / f"{process_name(name)}.log"
    if not log_path.exists():
        return f"No log for '{name}'."
    lines = decode(log_path.read_bytes()).splitlines()
    return clip("\n".join(lines[-max(1, min(tail_lines, 5000)):]))


# ---------------- app control (off by default) ----------------
# Lets a Hark account drive windows of apps the PC user whitelisted in HarkTabs (本地连接 → 应用控制), e.g. find an
# Antigravity window, type a task into it, then screenshot / read its text to report progress. Implemented with
# Windows PowerShell + user32 / UI Automation (no native build). Everything runs as the logged-in Windows user.
# config.json "app_control": {"apps": ["antigravity.exe", ...], "confirm_input": false, "ask": true}
# "ask" (default true): a window of an app that is not on the list can still be used once the PC user approves it in
# a HarkTabs dialog (拒绝 / 允许 30 分钟 / 允许并加入名单). false = only the list.
# HarkTabs itself (its pid and executable), its confirm dialog and system UI can never be targeted (APP_NEVER).
# Terminals and shells (APP_TERMINAL) can never be put on the list: each use needs a dialog (30 minutes at most), and
# every single input into them is shown to the PC user first, so they cannot be used to get round command approval.
APP_NEVER = frozenset({
    "harktabs.exe", "regedit.exe", "mmc.exe", "consent.exe", "credentialuibroker.exe", "lockapp.exe", "logonui.exe",
    "mstsc.exe", "taskmgr.exe", "cloudflared.exe",
})
APP_TERMINAL = frozenset({
    "cmd.exe", "powershell.exe", "pwsh.exe", "powershell_ise.exe", "windowsterminal.exe", "wt.exe", "conhost.exe",
    "openconsole.exe", "wsl.exe", "wslhost.exe", "bash.exe", "mintty.exe", "python.exe", "pythonw.exe", "py.exe",
})
APP_GRANT_SECONDS = 30 * 60
APP_GRANTS = {}  # exe -> monotonic expiry, from 允许 30 分钟 (in memory only, gone when HarkMCP restarts)
APP_NAME = re.compile(r"^[\w .()+\-\u4e00-\u9fff]{1,100}\.exe$", re.I)
MAX_APPS = 50


def app_name(name, terminals: bool = False):
    """'Antigravity' / 'Antigravity.EXE' -> 'antigravity.exe'. None for anything that is not a plain executable name,
    is on the never-controllable list, or is a terminal (unless terminals=True: a window that may be approved per use)."""
    if not isinstance(name, str):
        return None
    n = name.strip().casefold()
    if not n or "\\" in n or "/" in n or ":" in n:
        return None
    if not n.endswith(".exe"):
        n += ".exe"
    if not APP_NAME.match(n) or n in APP_NEVER or (n in APP_TERMINAL and not terminals):
        return None
    return n


def app_control(cfg: dict) -> dict:
    raw = cfg.get("app_control") if isinstance(cfg.get("app_control"), dict) else {}
    apps = []
    for a in (raw.get("apps") if isinstance(raw.get("apps"), list) else [])[:MAX_APPS]:
        n = app_name(a)
        if n and n not in apps:
            apps.append(n)
    # 敏感按键信任：名单里的程序发 Win 键 / Alt+Tab 等不再逐次弹窗（只能是名单里的程序，终端永远不行）
    trusted = []
    for a in (raw.get("sensitive_keys") if isinstance(raw.get("sensitive_keys"), list) else [])[:MAX_APPS]:
        n = app_name(a)
        if n and n in apps and n not in trusted:
            trusted.append(n)
    return {"apps": apps, "confirm_input": raw.get("confirm_input") is True, "ask": raw.get("ask") is not False,
            "sensitive_keys": trusted}


def app_granted() -> list:
    now = time.monotonic()
    for exe, until in list(APP_GRANTS.items()):
        if until <= now:
            APP_GRANTS.pop(exe, None)
    return sorted(APP_GRANTS)


def appctl_guard(cfg: dict) -> dict:
    """What the PowerShell helper re-checks on every call, right before it acts."""
    pids, paths = [os.getpid()], []
    for name in ("HARKTABS_PID",):
        try:
            pids.append(int(os.environ.get(name, "")))
        except ValueError:
            pass
    exe = os.environ.get("HARKTABS_EXE", "").strip()
    if exe:
        paths.append(exe)
    allow = app_control(cfg)["apps"] + [e for e in app_granted() if e not in app_control(cfg)["apps"]]
    return {"allow": allow, "never": sorted(APP_NEVER), "deny_pids": pids, "deny_paths": paths}


APPCTL_SCRIPT = r"""# HarkMCP app control helper (Windows PowerShell 5.1+). Request JSON on stdin, one JSON object on stdout (ASCII only).
# Every op re-checks the target window against the allow list sent by hark_mcp.py: the window's process executable
# must be in "allow", must not be in "never", must not be one of "deny_pids" (HarkTabs) or "deny_paths".
$ErrorActionPreference = 'Stop'
function Out-Json($o) {
  $j = $o | ConvertTo-Json -Compress -Depth 6
  $j = [regex]::Replace($j, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
  [Console]::Out.Write($j)
}
function Fail($code, $message) { Out-Json @{ error = $message; code = $code }; exit 0 }

$source = @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class HarkWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern int GetWindowTextLengthW(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint MapVirtualKeyW(uint code, uint type);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder s, ref uint size);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion u; }

  public static string ExePath(uint pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "";
    try { StringBuilder sb = new StringBuilder(1024); uint n = 1024; return QueryFullProcessImageNameW(h, 0, sb, ref n) ? sb.ToString() : ""; }
    finally { CloseHandle(h); }
  }
  public static List<IntPtr> TopWindows() {
    List<IntPtr> list = new List<IntPtr>();
    EnumWindows(delegate (IntPtr h, IntPtr l) {
      if (IsWindowVisible(h) && GetWindow(h, 4) == IntPtr.Zero && GetWindowTextLengthW(h) > 0) list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static string Title(IntPtr h) { int n = GetWindowTextLengthW(h); StringBuilder sb = new StringBuilder(n + 2); GetWindowTextW(h, sb, sb.Capacity); return sb.ToString(); }
  public static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  public static INPUT Key(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i;
  }
  public static uint Send(List<INPUT> inputs) { return inputs.Count == 0 ? 0 : SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT))); }
  public static bool Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    for (int attempt = 0; attempt < 2; attempt++) {
      IntPtr fg = GetForegroundWindow(); uint other;
      uint fgThread = GetWindowThreadProcessId(fg, out other), me = GetCurrentThreadId();
      bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
      try { BringWindowToTop(h); SetForegroundWindow(h); }
      finally { if (attached) AttachThreadInput(me, fgThread, false); }
      if (GetForegroundWindow() == h) return true;
      // Foreground lock: a lone Alt press lets this process set the foreground window.
      List<INPUT> alt = new List<INPUT>();
      alt.Add(Key(0x12, 0, 0)); alt.Add(Key(0x12, 0, 2));
      Send(alt);
      System.Threading.Thread.Sleep(50);
    }
    return GetForegroundWindow() == h;
  }
}
'@

$req = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -TypeDefinition $source -Language CSharp
if ($req.op -eq 'selftest') { Out-Json @{ ok = $true }; exit 0 }
[void][HarkWin]::SetProcessDPIAware()
# ---- operations ----

function Get-Info([IntPtr]$h) {
  if ($h -eq [IntPtr]::Zero -or -not [HarkWin]::IsWindow($h)) { return $null }
  $procId = [HarkWin]::Pid($h)
  $exePath = [HarkWin]::ExePath($procId)
  $exe = if ($exePath) { [IO.Path]::GetFileName($exePath).ToLowerInvariant() } else { '' }
  return @{ hwnd = [int64]$h; pid = [int64]$procId; exe = $exe; path = $exePath; title = [HarkWin]::Title($h) }
}
function Test-Allowed($info) {
  if (-not $info -or -not $info.exe) { return $false }
  if (@($req.deny_pids) -contains $info.pid) { return $false }
  foreach ($p in @($req.deny_paths)) { if ($p -and $info.path.ToLowerInvariant() -eq ([string]$p).ToLowerInvariant()) { return $false } }
  if (@($req.never) -contains $info.exe) { return $false }
  if (@($req.allow) -contains '*') { return $true }
  return (@($req.allow) -contains $info.exe)
}
function Get-Target {
  $h = [IntPtr][int64]$req.hwnd
  if ([HarkWin]::GetAncestor($h, 2) -ne $h) { Fail 'not_allowed' 'Only top-level windows from list_windows can be used.' }
  $info = Get-Info $h
  if (-not $info) { Fail 'gone' 'This window no longer exists. Call list_windows again.' }
  if (-not (Test-Allowed $info)) { Fail 'not_allowed' "The app '$($info.exe)' is not on the HarkTabs app control list." }
  return @{ handle = $h; info = $info }
}
function Assert-Foreground($t) {
  $fg = [HarkWin]::GetForegroundWindow()
  if ($fg -ne $t.handle) {
    $now = Get-Info $fg
    if (-not $now -or -not (Test-Allowed $now) -or $now.pid -ne $t.info.pid) { return $false }
  }
  return $true
}

switch ($req.op) {
  'list' {
    $out = New-Object System.Collections.ArrayList; $hidden = 0
    foreach ($h in [HarkWin]::TopWindows()) {
      $info = Get-Info $h
      if (Test-Allowed $info) { [void]$out.Add(@{ hwnd = $info.hwnd; pid = $info.pid; exe = $info.exe; title = $info.title; minimized = [HarkWin]::IsIconic($h) }) }
      else { $hidden++ }
    }
    Out-Json @{ windows = @($out); hidden = $hidden }
  }
  'info' { $t = Get-Target; Out-Json @{ window = $t.info } }
  'focus' {
    $t = Get-Target
    $ok = [HarkWin]::Focus($t.handle)
    Out-Json @{ window = $t.info; focused = $ok }
  }
  'screenshot' {
    $t = Get-Target
    Add-Type -AssemblyName System.Drawing
    $restored = $false
    if ([HarkWin]::IsIconic($t.handle)) { [void][HarkWin]::ShowWindow($t.handle, 9); Start-Sleep -Milliseconds 400; $restored = $true }
    $r = New-Object HarkWin+RECT
    [void][HarkWin]::GetWindowRect($t.handle, [ref]$r)
    $w = $r.Right - $r.Left; $hgt = $r.Bottom - $r.Top
    if ($w -le 0 -or $hgt -le 0 -or $w -gt 16000 -or $hgt -gt 16000) { Fail 'size' 'The window has no visible area.' }
    $bmp = New-Object System.Drawing.Bitmap $w, $hgt
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    $ok = [HarkWin]::PrintWindow($t.handle, $hdc, 2)
    $g.ReleaseHdc($hdc)
    if (-not $ok) {
      if (-not [HarkWin]::Focus($t.handle)) { $g.Dispose(); $bmp.Dispose(); Fail 'focus' 'Could not capture the window.' }
      Start-Sleep -Milliseconds 200
      $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
    }
    $g.Dispose()
    $max = [int]$req.max_width
    if ($max -gt 0 -and $w -gt $max) {
      $nh = [int][Math]::Max(1, [Math]::Round($hgt * $max / $w))
      $small = New-Object System.Drawing.Bitmap $bmp, $max, $nh
      $bmp.Dispose(); $bmp = $small
    }
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $png = [Convert]::ToBase64String($ms.ToArray())
    Out-Json @{ window = $t.info; png = $png; width = $bmp.Width; height = $bmp.Height; restored = $restored }
    $bmp.Dispose()
  }
  'text' {
    $t = Get-Target
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($t.handle)
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $sb = New-Object System.Text.StringBuilder
    $deadline = (Get-Date).AddSeconds([double]$req.budget)
    $maxChars = [int]$req.max_chars; $count = 0; $last = ''; $truncated = $false
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($root, 0))
    while ($stack.Count -gt 0) {
      if ((Get-Date) -gt $deadline -or $sb.Length -ge $maxChars -or $count -ge 6000) { $truncated = $true; break }
      $item = $stack.Pop(); $el = $item[0]; $depth = $item[1]; $count++
      try {
        $name = $el.Current.Name
        $type = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
        $text = $name
        $vp = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
          $v = $vp.Current.Value
          if ($v -and $v -ne $name) { $text = if ($name) { "$name = $v" } else { $v } }
        }
        if ($text -and $text -ne $last) {
          [void]$sb.Append(('  ' * [Math]::Min($depth, 12)) + "[$type] " + $text + "`n"); $last = $text
        }
        if ($depth -lt 60) {
          $children = New-Object System.Collections.ArrayList
          $c = $walker.GetFirstChild($el)
          while ($c -ne $null -and $children.Count -lt 500) { [void]$children.Add($c); $c = $walker.GetNextSibling($c) }
          for ($i = $children.Count - 1; $i -ge 0; $i--) { $stack.Push(@($children[$i], ($depth + 1))) }
        }
      } catch { continue }
    }
    $s = $sb.ToString()
    if ($s.Length -gt $maxChars) { $s = $s.Substring(0, $maxChars); $truncated = $true }
    Out-Json @{ window = $t.info; text = $s; elements = $count; truncated = $truncated }
  }
  'type' {
    $t = Get-Target
    if (-not [HarkWin]::Focus($t.handle)) { Fail 'focus' 'Could not bring the window to the front; nothing was typed.' }
    Start-Sleep -Milliseconds 120
    $typed = 0
    foreach ($part in @($req.parts)) {
      if (-not (Assert-Foreground $t)) { Fail 'focus_lost' "Another window came to the front; stopped after $typed characters." }
      $inputs = New-Object 'System.Collections.Generic.List[HarkWin+INPUT]'
      if ($part.key) {
        foreach ($vk in @($part.mods)) { $inputs.Add([HarkWin]::Key([uint16]$vk, [uint16][HarkWin]::MapVirtualKeyW([uint32]$vk, 0), 0)) }
        $inputs.Add([HarkWin]::Key([uint16]$part.key, [uint16][HarkWin]::MapVirtualKeyW([uint32]$part.key, 0), 0))
        $inputs.Add([HarkWin]::Key([uint16]$part.key, [uint16][HarkWin]::MapVirtualKeyW([uint32]$part.key, 0), 2))
        $mods = @($part.mods); [array]::Reverse($mods)
        foreach ($vk in $mods) { $inputs.Add([HarkWin]::Key([uint16]$vk, [uint16][HarkWin]::MapVirtualKeyW([uint32]$vk, 0), 2)) }
        $typed++
      } else {
        foreach ($ch in ([string]$part.text).ToCharArray()) {
          $inputs.Add([HarkWin]::Key(0, [uint16]$ch, 4)); $inputs.Add([HarkWin]::Key(0, [uint16]$ch, 6))
        }
        $typed += ([string]$part.text).Length
      }
      $sent = [HarkWin]::Send($inputs)
      if ($sent -ne $inputs.Count) { Fail 'blocked' "Windows blocked the input (stopped after $typed characters). The app may run as administrator." }
      Start-Sleep -Milliseconds 15
    }
    Out-Json @{ window = $t.info; typed = $typed }
  }
  'keys' {
    $t = Get-Target
    if (-not [HarkWin]::Focus($t.handle)) { Fail 'focus' 'Could not bring the window to the front; no keys were sent.' }
    Start-Sleep -Milliseconds 120
    $done = 0
    foreach ($combo in @($req.combos)) {
      if (-not (Assert-Foreground $t)) { Fail 'focus_lost' "Another window came to the front; stopped after $done key combos." }
      $inputs = New-Object 'System.Collections.Generic.List[HarkWin+INPUT]'
      $keys = @($combo)
      foreach ($k in $keys) { $inputs.Add([HarkWin]::Key([uint16]$k.vk, [uint16][HarkWin]::MapVirtualKeyW([uint32]$k.vk, 0), [uint32]$k.ext)) }
      $rev = @($combo); [array]::Reverse($rev)
      foreach ($k in $rev) { $inputs.Add([HarkWin]::Key([uint16]$k.vk, [uint16][HarkWin]::MapVirtualKeyW([uint32]$k.vk, 0), ([uint32]$k.ext -bor 2))) }
      $sent = [HarkWin]::Send($inputs)
      if ($sent -ne $inputs.Count) { Fail 'blocked' "Windows blocked the input (stopped after $done key combos). The app may run as administrator." }
      $done++
      Start-Sleep -Milliseconds 60
    }
    Out-Json @{ window = $t.info; sent = $done }
  }
  default { Fail 'bad_op' 'Unknown operation.' }
}
"""


def powershell_exe() -> str:
    root = os.environ.get("SystemRoot", r"C:\Windows")
    exe = Path(root) / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"
    return str(exe) if exe.exists() else "powershell.exe"


def appctl_script_path() -> Path:
    """The helper lives in the HarkMCP data folder (file tools can never touch it); rewritten when it changes."""
    digest = hashlib.sha256(APPCTL_SCRIPT.encode("utf-8")).hexdigest()[:12]
    folder = HOME / "appctl"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"appctl-{digest}.ps1"
    if not path.exists():
        pending = folder / f".appctl-{secrets.token_hex(4)}.tmp"
        pending.write_text(APPCTL_SCRIPT, encoding="utf-8-sig")  # BOM: Windows PowerShell 5.1 reads UTF-8 only with it
        os.replace(pending, path)
    return path


def run_appctl(request: dict, timeout: float, exe: str = "", script: Path = None) -> dict:
    """Run one helper call. Never hangs: the PowerShell process is killed after timeout seconds."""
    if not IS_WINDOWS and not exe:
        raise OSError("App control only works on Windows.")
    argv = [exe or powershell_exe(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]
    if IS_WINDOWS and not exe:
        argv.append("-Sta")
    argv += ["-File", str(script or appctl_script_path())]
    proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            creationflags=NO_WINDOW)
    try:
        out, err = proc.communicate(json.dumps(request, ensure_ascii=True).encode("ascii"), timeout=timeout)
    except subprocess.TimeoutExpired:
        kill_tree(proc)
        proc.communicate()
        raise TimeoutError(f"The window did not answer within {int(timeout)} s; stopped.")
    try:
        return json.loads(out.decode("ascii", errors="replace").strip() or "{}")
    except ValueError:
        raise OSError("App control helper failed: " + decode(err or out).strip()[-500:])


APPCTL_TIMEOUTS = {"list": 20, "info": 20, "focus": 20, "screenshot": 30, "text": 45, "type": 60, "keys": 30}


def appctl(cfg: dict, op: str, peek: bool = False, **args) -> dict:
    """peek=True (list in ask mode, and looking up a window before asking): every window except APP_NEVER / HarkTabs
    is visible, but nothing is done to it."""
    guard = appctl_guard(cfg)
    ask = app_control(cfg)["ask"]
    if peek:
        if op not in ("list", "info"):
            raise PermissionError("internal: peek is read-only")
        guard = dict(guard, allow=["*"])
    elif not guard["allow"] and not ask:
        raise PermissionError("No apps are on the app control list yet. The PC user adds them in HarkTabs → 本地连接 → 应用控制.")
    if not peek and op not in ("list",) and not guard["allow"]:
        guard = dict(guard, allow=[""])  # nothing approved yet: the helper refuses, ask_app() asks first
    result = run_appctl({"op": op, **args, **guard}, APPCTL_TIMEOUTS.get(op, 30))
    if result.get("error"):
        if result.get("code") == "not_allowed":
            raise PermissionError(result["error"])
        raise OSError(result["error"])
    # Defence in depth: whatever the helper reports must be on the list too (or merely not forbidden, when peeking).
    ok = (lambda w: app_name(w.get("exe"), terminals=True) is not None) if peek else (lambda w: app_name(w.get("exe"), terminals=True) in guard["allow"])
    windows = result.get("windows") if op == "list" else [result.get("window")]
    for w in windows or []:
        if not isinstance(w, dict) or not ok(w) or w.get("pid") in guard["deny_pids"]:
            if op == "list":
                result["windows"] = [x for x in result.get("windows") or [] if isinstance(x, dict)
                                     and ok(x) and x.get("pid") not in guard["deny_pids"]]
                break
            raise PermissionError("That window does not belong to an allowed app.")
    return result


def window_allowed(cfg: dict, exe: str) -> bool:
    return app_name(exe, terminals=True) in appctl_guard(cfg)["allow"]


def ask_app(cfg: dict, hwnd: int, http_timeout: float = 400) -> None:
    """Before acting on a window: if its app is neither on the list nor approved in the last 30 minutes, ask the PC
    user (拒绝 / 允许 30 分钟 / 允许并加入名单; terminals get no 加入名单). Raises unless approved."""
    if not app_control(cfg)["ask"]:
        return  # list only: the helper itself refuses windows of other apps
    info = appctl(cfg, "info", peek=True, hwnd=hwnd)["window"]
    exe = app_name(info.get("exe"), terminals=True)
    if not exe:
        raise PermissionError("That window can never be controlled.")
    if window_allowed(cfg, exe):
        return
    ask_pc("app_access", http_timeout=http_timeout, command=str(info.get("title", ""))[:300], cwd=window_label(info), exe=exe,
           title=str(info.get("title", ""))[:300], op="terminal" if exe in APP_TERMINAL else "app")
    APP_GRANTS[exe] = time.monotonic() + APP_GRANT_SECONDS


def window_handle(hwnd) -> int:
    if isinstance(hwnd, bool) or not isinstance(hwnd, int) or not 0 < hwnd < 2 ** 63:
        raise ValueError("hwnd must be a window number from list_windows.")
    return hwnd


def window_label(w: dict) -> str:
    return f"{w.get('title', '')}  [{w.get('exe', '')}, pid {w.get('pid', '?')}, hwnd {w.get('hwnd', '?')}]"


# ---- keys ----
VK = {"enter": 0x0D, "return": 0x0D, "tab": 0x09, "esc": 0x1B, "escape": 0x1B, "backspace": 0x08, "space": 0x20,
      "delete": 0x2E, "del": 0x2E, "insert": 0x2D, "ins": 0x2D, "home": 0x24, "end": 0x23, "pageup": 0x21, "pgup": 0x21,
      "pagedown": 0x22, "pgdn": 0x22, "up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
      ",": 0xBC, "comma": 0xBC, ".": 0xBE, "period": 0xBE, "/": 0xBF, "slash": 0xBF, ";": 0xBA, "'": 0xDE,
      "[": 0xDB, "]": 0xDD, "\\": 0xDC, "backslash": 0xDC, "-": 0xBD, "minus": 0xBD, "=": 0xBB, "equals": 0xBB, "plus": 0xBB,
      "`": 0xC0, "backquote": 0xC0}
VK.update({chr(c): c - 32 for c in range(ord("a"), ord("z") + 1)})
VK.update({str(d): 0x30 + d for d in range(10)})
VK.update({f"f{i}": 0x6F + i for i in range(1, 13)})
MODIFIERS = {"ctrl": 0x11, "control": 0x11, "shift": 0x10, "alt": 0x12, "win": 0x5B, "lwin": 0x5B, "rwin": 0x5C,
             "windows": 0x5B, "meta": 0x5B, "super": 0x5B, "cmd": 0x5B}
VK.update({"apps": 0x5D, "menu": 0x5D, "start": 0x5B})
EXTENDED = frozenset({0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0x5D})
# Keys that can leave the target window or open the system's own UI. They are not refused: every call that holds one
# asks the PC user first (whatever the 每次输入前确认 setting), and the dialog says why it is sensitive.
SENSITIVE_VK = frozenset({0x5B, 0x5C, 0x5D})
SENSITIVE_COMBOS = [({0x12}, 0x09), ({0x12}, 0x1B), ({0x11}, 0x1B), ({0x11, 0x10}, 0x1B), ({0x12}, 0x20),
                    ({0x12}, 0x73)]
# Ctrl+Alt+Del cannot be synthesized by any program (Windows reserves it). In a Hyper-V window use ctrl+alt+end.
REFUSED_COMBOS = [({0x11, 0x12}, 0x2E)]
MAX_COMBOS = 30


def parse_keys(spec: str, with_sensitive: bool = False):
    """'ctrl+shift+p' or 'ctrl+a, delete' -> [[{"vk", "ext"}, ...], ...]. With with_sensitive=True returns
    (combos, sensitive) where sensitive lists the parts (Win key, Alt+Tab, Ctrl+Esc ...) that need the PC user's
    approval because they can reach outside the target window."""
    if not isinstance(spec, str) or not spec.strip():
        raise ValueError("keys is empty, e.g. 'ctrl+shift+p' or 'ctrl+a, delete'.")
    combos, sensitive = [], []
    for part in [p for p in re.split(r"[\s,]+", spec.strip()) if p]:
        names = [n.casefold() for n in part.split("+")]
        if not all(names):
            raise ValueError(f"'{part}' is not a key combo; write keys like ctrl+s (use 'comma' / 'plus' for those keys).")
        mods, key = [], None
        for i, n in enumerate(names):
            last = i == len(names) - 1
            if n in MODIFIERS and not (last and MODIFIERS[n] in SENSITIVE_VK and key is None):
                if MODIFIERS[n] not in mods:
                    mods.append(MODIFIERS[n])
            elif key is None and n in VK:
                key = VK[n]
            elif key is None and last and n in MODIFIERS:  # a Win key pressed alone: 'win'
                key = MODIFIERS[n]
            else:
                raise ValueError(f"Unknown key '{n}' in '{part}'. Use names like ctrl, shift, alt, win, enter, tab, esc, a-z, 0-9, f1-f12, up.")
        if key is None:
            raise ValueError(f"'{part}' has no main key (e.g. ctrl+s).")
        if any(set(mods) == m and key == k for m, k in REFUSED_COMBOS):
            raise PermissionError(f"'{part}' cannot be sent by any program (Windows reserves it). In a Hyper-V window use ctrl+alt+end.")
        if key in SENSITIVE_VK or any(v in SENSITIVE_VK for v in mods) or any(set(mods) == m and key == k for m, k in SENSITIVE_COMBOS):
            sensitive.append(part)
        combos.append([{"vk": vk, "ext": 1 if vk in EXTENDED else 0} for vk in mods + [key]])
        if len(combos) > MAX_COMBOS:
            raise ValueError(f"At most {MAX_COMBOS} key combos per call.")
    if not combos:
        raise ValueError("keys is empty.")
    return (combos, sensitive) if with_sensitive else combos


MAX_TYPE_CHARS = 20000


def type_parts(text: str, newline: str = "shift+enter", submit: bool = False) -> list:
    """Split text into chunks typed as Unicode characters (Chinese works, the clipboard is untouched); line breaks
    become Shift+Enter (default, a new line in chat boxes) or Enter."""
    if not isinstance(text, str) or not text:
        raise ValueError("text is empty.")
    if len(text) > MAX_TYPE_CHARS:
        raise ValueError(f"text is longer than {MAX_TYPE_CHARS} characters.")
    if newline not in ("shift+enter", "enter"):
        raise ValueError("newline must be 'shift+enter' or 'enter'.")
    if any((ord(ch) < 32 and ch not in "\n\t") or ord(ch) == 127 for ch in text.replace("\r\n", "\n")):
        raise ValueError("text contains control characters; use send_keys for keys.")
    enter = {"key": 0x0D, "mods": [0x10] if newline == "shift+enter" else []}
    parts = []
    for i, line in enumerate(text.replace("\r\n", "\n").replace("\r", "\n").split("\n")):
        if i:
            parts.append(dict(enter))
        for start in range(0, len(line), 200):
            parts.append({"text": line[start:start + 200]})
    if submit:
        parts.append({"key": 0x0D, "mods": []})
    return parts


def confirm_input(cfg: dict, hwnd: int, kind: str, shown: str, sensitive: list | None = None) -> None:
    """每次输入前确认 (optional, default off): ask the PC user before typing / sending keys. Sensitive keys (Win key,
    Alt+Tab, Ctrl+Esc ...) are always asked, whatever the setting."""
    sensitive = list(sensitive or [])
    # A terminal can only be reached through a 30-minute grant (never the list), so look only when one is granted.
    if not sensitive and not app_control(cfg)["confirm_input"] and not any(e in APP_TERMINAL for e in app_granted()):
        return
    info = appctl(cfg, "info", hwnd=hwnd)["window"]
    exe = app_name(info.get("exe"), terminals=True)
    terminal = exe in APP_TERMINAL
    if sensitive and not terminal and exe in app_control(cfg)["sensitive_keys"]:
        sensitive = []  # the PC user trusts this app with sensitive keys (本地连接 → 应用控制)
    if sensitive or app_control(cfg)["confirm_input"] or terminal:  # a terminal: always, whatever the setting
        ask_pc("app_input", command=shown, cwd=window_label(info), op=kind, title=str(info.get("title", ""))[:300],
               exe=str(info.get("exe", "")), terminal=terminal, sensitive=sensitive)


@pc_tool("full")
def list_windows() -> str:
    """List open windows (title, app, pid, hwnd) that may be controlled. Windows of apps on the PC user's list (or
    approved in the last 30 minutes) are ready; others are marked "asks first": using one shows the PC user a dialog.
    Terminals are marked too: every input into them is confirmed on the PC. Use the hwnd with the other window tools."""
    cfg, _ = access_config()
    control = app_control(cfg)
    result = appctl(cfg, "list", peek=control["ask"])
    rows = []
    for w in result.get("windows") or []:
        exe = app_name(w.get("exe"), terminals=True)
        mark = "" if window_allowed(cfg, exe) else "  (asks the PC user first)"
        if exe in APP_TERMINAL:
            mark += "  (terminal: every input is confirmed on the PC)"
        rows.append(window_label(w) + ("  (minimized)" if w.get("minimized") else "") + mark)
    allowed = ", ".join(control["apps"]) or "(none)"
    head = f"Allowed apps: {allowed}" + ("; other apps ask the PC user first." if control["ask"] else "")
    return head + "\n" + ("\n".join(rows) if rows else "No open windows of these apps.")


@pc_tool("full")
def focus_window(hwnd: int) -> str:
    """Bring a window (hwnd from list_windows) to the front."""
    cfg, _ = access_config()
    ask_app(cfg, window_handle(hwnd))
    result = appctl(cfg, "focus", hwnd=window_handle(hwnd))
    state = "is now in front" if result.get("focused") else "could not be brought to the front (Windows refused)"
    return f"{window_label(result['window'])} {state}."


@pc_tool("full")
def screenshot_window(hwnd: int, max_width: int = 1600, as_text: bool = False) -> list[str | Image] | str:
    """Take a PNG screenshot of one window (hwnd from list_windows). A minimized window is restored first.
    max_width (400-3840) scales big windows down. as_text=true returns the PNG as one base64 text line
    ("data:image/png;base64,...") for clients that drop image results; use a small max_width (e.g. 1000)."""
    cfg, _ = access_config()
    ask_app(cfg, window_handle(hwnd))
    result = appctl(cfg, "screenshot", hwnd=window_handle(hwnd), max_width=max(400, min(int(max_width), 3840)))
    import base64
    data = base64.b64decode(result.get("png") or "")
    if not data.startswith(b"\x89PNG"):
        raise OSError("The screenshot could not be made.")
    note = " (it was minimized and has been restored)" if result.get("restored") else ""
    if as_text:
        return (f"{window_label(result['window'])}: {result.get('width')}x{result.get('height')} PNG{note}\n"
                "data:image/png;base64," + base64.b64encode(data).decode("ascii"))
    return [f"{window_label(result['window'])}: {result.get('width')}x{result.get('height')} PNG{note}",
            Image(data=data, format="png")]


@pc_tool("full")
def read_window_text(hwnd: int, max_chars: int = 20000) -> str:
    """Read the visible text of a window through Windows UI Automation (labels, buttons, text boxes, chat messages).
    Some apps expose little text; take a screenshot then. Output is capped (max_chars up to 60,000)."""
    cfg, _ = access_config()
    max_chars = max(500, min(int(max_chars), MAX_OUTPUT))
    ask_app(cfg, window_handle(hwnd))
    result = appctl(cfg, "text", hwnd=window_handle(hwnd), max_chars=max_chars, budget=30)
    more = "\n... (stopped early: limit reached)" if result.get("truncated") else ""
    return clip(f"{window_label(result['window'])}\n" + (result.get("text") or "(no text exposed by this window)") + more)


@pc_tool("full")
def type_text(hwnd: int, text: str, submit: bool = False, newline: str = "shift+enter") -> str:
    """Type text into a window (hwnd from list_windows) as if the PC user typed it; Chinese and other Unicode work.
    The window is brought to the front first; typing stops if another window comes to the front.
    Line breaks are sent as Shift+Enter (newline='shift+enter', a new line in most chat boxes) or Enter.
    submit=true presses Enter at the end. Click into the right box first is not possible: focus lands where the app
    keeps it, so check with a screenshot if unsure."""
    cfg, _ = access_config()
    hwnd = window_handle(hwnd)
    parts = type_parts(text, newline, submit)
    ask_app(cfg, hwnd)
    confirm_input(cfg, hwnd, "type_text", text + ("\n[Enter]" if submit else ""))
    result = appctl(cfg, "type", hwnd=hwnd, parts=parts)
    audit("typed", "type_text", text[:2000] + (" [Enter]" if submit else ""), window_label(result["window"]))
    return f"Typed {len(text)} characters into {window_label(result['window'])}" + (" and pressed Enter." if submit else ".")


@pc_tool("full")
def send_keys(hwnd: int, keys: str) -> str:
    """Send key combos to a window (hwnd from list_windows), e.g. 'ctrl+shift+p', 'enter', 'ctrl+a, delete', 'win+r'.
    Sensitive keys (the Windows key, Alt+Tab, Alt+F4, Ctrl+Esc, Ctrl+Shift+Esc, Alt+Space) ask the PC user first,
    unless they trust that app with sensitive keys (or the account is in its HarkTabs trust period). In a Hyper-V 虚拟机连接 window they go to the virtual machine; use ctrl+alt+end for Ctrl+Alt+Del there."""
    cfg, _ = access_config()
    hwnd = window_handle(hwnd)
    combos, sensitive = parse_keys(keys, with_sensitive=True)
    ask_app(cfg, hwnd)
    confirm_input(cfg, hwnd, "send_keys", keys, sensitive)
    result = appctl(cfg, "keys", hwnd=hwnd, combos=combos)
    audit("sent", "send_keys", keys, window_label(result["window"]))
    return f"Sent {result.get('sent', len(combos))} key combo(s) to {window_label(result['window'])}."


# ---- GitHub accounts in HarkTabs (off by default; HarkTabs re-checks permission and switches) ----
@pc_tool("read")
def github_list_accounts() -> str:
    """列出 HarkTabs 里的 GitHub 账号：id、名称、是否已登录和 GitHub 用户名（能从该账号的页面可靠读到时才给）。
    其他 github_* 工具的 account_id 用这里的 id（例如 github、github-2）。"""
    return github_call("accounts", timeout=90)


@pc_tool("read")
def github_open_url(account_id: str, url: str) -> str:
    """在指定 GitHub 账号里打开 github.com 网址，并在 HarkTabs 里切到这个账号的页面给用户看。
    只允许 https://github.com 及其子路径。"""
    return github_call("open", timeout=30, account=github_account_ok(account_id), url=github_url_ok(url))


@pc_tool("read")
def github_read_page(account_id: str, url: str = "", max_chars: int = 20000) -> str:
    """读取指定 GitHub 账号页面的文字。给 url（只允许 https://github.com）就在后台用该账号打开那页再读；不给就读这个账号
    当前显示的页面。max_chars 500–60000；令牌、密钥、安全设置、登录等页面不能读取，像令牌的内容会被隐藏。"""
    args = {"account": github_account_ok(account_id), "max_chars": max(500, min(int(max_chars), 60000))}
    if isinstance(url, str) and url.strip():
        args["url"] = github_url_ok(url)
    return github_call("read", timeout=60, **args)


@pc_tool("read")
def github_list_invitations(account_id: str, check: str = "") -> str:
    """列出指定 GitHub 账号待处理的仓库邀请和组织邀请（逐个打开邀请页确认仍待处理）。GitHub 没有列出全部仓库邀请的页面，
    知道仓库时可以在 check 里写（逗号分隔，最多 10 个），例如 'owner/repo, org:名字'。"""
    items = [github_target_ok(x) for x in (check.split(",") if isinstance(check, str) else []) if x.strip()][:10]
    return github_call("invitations", timeout=240, account=github_account_ok(account_id), check=items)


@pc_tool("full")
def github_respond_invitation(account_id: str, target: str, action: str = "accept") -> str:
    """接受（action='accept'）或拒绝（action='decline'）指定 GitHub 账号的一个邀请。target 是 'owner/repo'（仓库邀请）
    或 'org:名字'（组织邀请）。每次都会在电脑上弹 HarkTabs 确认框（显示账号、仓库 / 组织和操作），用户点「允许」才执行；
    用户拒绝或 2 分钟没回应就什么都不做。"""
    op = action.strip().lower() if isinstance(action, str) else ""
    if op not in ("accept", "decline"):
        raise ValueError("action must be 'accept' or 'decline'.")
    return github_call("respond", timeout=400, account=github_account_ok(account_id), target=github_target_ok(target), op=op)


# ---------------- Agent 传话 (agent_*) ----------------
# 给这台电脑上的本地 Agent（Codex / Antigravity / ZCode）发消息、等它做完再取回复。HarkTabs 做实际工作（agent-relay.js，
# 和本地 Agent 页同一套桥），走同一条本机确认通道的 POST /relay（127.0.0.1、随机端口、每次启动随机令牌）；
# HarkTabs 会重新检查这把密钥的权限和工具开关。Claude Code 不在这里（宿主机不本地运行 claude，只经统筹中心）。
RELAY_TOOL_LEVELS = {"agent_list_sessions": "read", "agent_send": "full", "agent_wait_reply": "read"}
RELAY_AGENTS = {"codex": "codex.exe", "agy": "antigravity.exe", "antigravity": "antigravity.exe", "zcode": "zcode.exe"}
RELAY_SESSION = re.compile(r"^[A-Za-z0-9_.:-]{1,200}$")
RELAY_DEFAULT_WAIT = 85
RELAY_MAX_WAIT = 300


def relay_agent_ok(agent: str) -> str:
    a = agent.strip().lower() if isinstance(agent, str) else ""
    if a not in RELAY_AGENTS:
        raise ValueError("agent must be codex, agy (Antigravity) or zcode. Claude Code only runs through the 统筹中心.")
    return "agy" if a == "antigravity" else a


def relay_session_ok(session_id: str) -> str:
    s = session_id.strip() if isinstance(session_id, str) else ""
    if not RELAY_SESSION.match(s):
        raise ValueError("session_id looks wrong; call agent_list_sessions first.")
    return s


def relay_call(action: str, timeout: float = 60, **args) -> dict:
    """Ask HarkTabs to do one Agent relay action. Fails closed when HarkTabs is not there."""
    url = os.environ.get("HARKMCP_RELAY_URL", "").strip()
    token = os.environ.get("HARKMCP_CONFIRM_TOKEN", "").strip()
    target = urllib.parse.urlparse(url)
    if not token or target.scheme != "http" or target.hostname != "127.0.0.1" or target.path != "/relay":
        raise PermissionError("Agent relay tools need a HarkTabs version that has them. Start 电脑 MCP from HarkTabs.")
    access = ACCESS.get() or {}
    key = access.get("id", "")
    try:
        grant = load_config()["keys"].get(key)
        label = grant.get("name", key) if isinstance(grant, dict) else key
    except (OSError, ValueError):
        label = key
    body = json.dumps({"action": action, "key": label, "key_id": key, "service": os.environ.get("HARKMCP_SERVICE_ID", ""),
                       **args}).encode()
    request = urllib.request.Request(url, data=body, method="POST",
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            answer = json.loads(response.read() or b"{}")
    except (OSError, ValueError, urllib.error.URLError):
        raise PermissionError("Could not reach HarkTabs for the Agent relay tools; nothing was done.")
    if answer.get("ok") is not True:
        raise PermissionError(str(answer.get("error") or "HarkTabs refused this Agent relay action."))
    return answer


def relay_screenshot(agent: str, confirm_timeout: float = 45.0):
    """Screenshot of the agent's first window, or (None, reason). Needs full permission, the screenshot_window switch
    and the program allowed in app control (same rules as screenshot_window)."""
    try:
        cfg = require_permission("full")
        if not tool_enabled(cfg, "screenshot_window"):
            return None, "截图没附上：「窗口截图」工具在 HarkTabs 本地连接 → 工具 里是关闭的。"
        exe = RELAY_AGENTS[agent]
        windows = appctl(cfg, "list", peek=app_control(cfg)["ask"]).get("windows") or []
        win = next((w for w in windows if app_name(w.get("exe"), terminals=True) == exe), None)
        if not win:
            return None, "截图没附上：没找到 " + exe + " 的窗口。"
        hwnd = window_handle(win.get("hwnd"))
        ask_app(cfg, hwnd, http_timeout=confirm_timeout)
        result = appctl(cfg, "screenshot", hwnd=hwnd, max_width=1600)
        import base64
        data = base64.b64decode(result.get("png") or "")
        if not data.startswith(b"\x89PNG"):
            return None, "截图没附上：截图失败。"
        return Image(data=data, format="png"), ""
    except (PermissionError, OSError, ValueError) as error:
        return None, "截图没附上：" + (str(error) or error.__class__.__name__)


@pc_tool("read")
def agent_list_sessions(agent: str = "") -> str:
    """列出这台电脑上本地 Agent 的对话（新 → 旧）：会话 ID、标题、是否运行中、更新时间、文件夹。
    agent 为 codex、agy（Antigravity）或 zcode；留空列出全部。agent_send 和 agent_wait_reply 用这里的 agent 和会话 ID。
    Claude Code 不在这里（只能经本地统筹中心运行）。"""
    args = {"agent": relay_agent_ok(agent)} if isinstance(agent, str) and agent.strip() else {}
    return clip(str(relay_call("list", timeout=120, **args).get("text") or ""))


@pc_tool("full")
def agent_send(agent: str, session_id: str, text: str) -> str:
    """把一条文字消息发进电脑上本地 Agent 的指定对话（agent 和 session_id 来自 agent_list_sessions），原样转发，不要改写用户的话。
    发完立刻返回；再用 agent_wait_reply 等它做完并取回复。上一条还在运行时可能发不了；Antigravity 桌面版建的对话要桌面版开着，只能发文字。"""
    if not isinstance(text, str) or not text.strip():
        raise ValueError("text is empty.")
    return clip(str(relay_call("send", timeout=90, agent=relay_agent_ok(agent), session_id=relay_session_ok(session_id),
                               text=text).get("text") or ""))


@pc_tool("read")
def agent_wait_reply(agent: str, session_id: str, wait_sec: int = RELAY_DEFAULT_WAIT,
                     screenshot: bool = False) -> list[str | Image] | str:
    """等电脑上本地 Agent 的指定对话做完，取回最后一轮的回复文字（命令、改文件、工具只列一行）。最多等 wait_sec 秒（5–300，默认 85；
    经网络隧道时超过约 100 秒可能被断开，所以默认不长）。还没做完会说「还在做」并附上目前的回复，过一会儿再调用继续等。
    没有在运行的对话会直接返回最后一轮。screenshot=true 时附上这个 Agent 的窗口截图（需要连接权限「查看、修改文件和运行命令」，
    「窗口截图」工具开着，并在应用控制里允许这个程序）。"""
    kind = relay_agent_ok(agent)
    sec = max(5, min(int(wait_sec), RELAY_MAX_WAIT))
    t0 = time.monotonic()
    answer = relay_call("wait", timeout=sec + 60, agent=kind, session_id=relay_session_ok(session_id), wait_sec=sec)
    text = clip(str(answer.get("text") or ""))
    attached = []
    cfg, _ = access_config()
    if tool_enabled(cfg, "read_image"):
        for img_path in (answer.get("images") or [])[:4]:
            if not isinstance(img_path, str) or not img_path.strip():
                continue
            try:
                _, _, fmt, _, data = load_image_item(img_path)
                attached.append(Image(data=data, format=fmt))
            except (PermissionError, OSError, ValueError):
                continue
    if screenshot:
        left = max(12.0, min(45.0, 90.0 - (time.monotonic() - t0)))
        image, note = relay_screenshot(kind, confirm_timeout=left)
        if image is None:
            text = text + "\n\n" + note
        else:
            attached.append(image)
    return [text, *attached] if attached else text


# ---------------- 本地统筹中心 (hub) ----------------
# Each key has a role in HarkTabs: "normal" (default) or "hub" (本地统筹中心执行者). The hub_* tools below are listed and
# callable only for hub keys; every other key only sees hub_board (read-only board). The work itself happens in HarkTabs
# (hub-tools.js) behind POST /dispatch on the same local confirm channel (127.0.0.1, random port, per-launch token):
# the shared dispatch library lives in HarkTabs' own data folder (%APPDATA%\HarkTabs\dispatch, never reachable by the file
# tools), and HarkTabs re-checks the key's role, the coordinator lock and shows the confirmation cards.
HUB_TOOLS = frozenset({"hub_task_list", "hub_task_get", "hub_task_create", "hub_task_update", "hub_lock", "hub_worktree_create",
                       "hub_worktree_remove", "hub_pump", "hub_commit", "hub_quota", "hub_run", "hub_audit"})
EXECUTOR_NAMES = ("claude", "codex", "agy", "zcode")
HUB_SLUG = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")
HUB_TASK_ID = re.compile(r"^(?:HT|SP)-\d{8}-\d{2,4}$")


def key_role(grant) -> str:
    return "hub" if isinstance(grant, dict) and grant.get("role") == "hub" else "normal"


def require_hub():
    cfg, grant = access_config()
    if key_role(grant) != "hub":
        raise PermissionError("Only a connection with the 统筹中心 (hub) role can use this tool. Other connections can only read hub_board.")
    return cfg


def hub_task_id(value) -> str:
    if not isinstance(value, str) or not HUB_TASK_ID.match(value.strip()):
        raise ValueError("id must be a task id like HT-20261120-01 (from hub_task_list).")
    return value.strip()


def dispatch_call(action: str, timeout: float = 60, **args) -> str:
    """Ask HarkTabs to do one 统筹中心 action. Fails closed when HarkTabs is not there."""
    url = os.environ.get("HARKMCP_DISPATCH_URL", "").strip()
    token = os.environ.get("HARKMCP_CONFIRM_TOKEN", "").strip()
    target = urllib.parse.urlparse(url)
    if not token or target.scheme != "http" or target.hostname != "127.0.0.1" or target.path != "/dispatch":
        raise PermissionError("统筹中心 tools need a HarkTabs version that has them. Start 电脑 MCP from HarkTabs.")
    access = ACCESS.get() or {}
    key = access.get("id", "")
    try:
        grant = load_config()["keys"].get(key)
        label = grant.get("name", key) if isinstance(grant, dict) else key
    except (OSError, ValueError):
        label = key
    body = json.dumps({"action": action, "key": label, "key_id": key, "service": os.environ.get("HARKMCP_SERVICE_ID", ""),
                       "args": args}, ensure_ascii=False).encode()
    if len(body) > 90000:
        raise ValueError("Request too large for the 统筹中心 tools.")
    request = urllib.request.Request(url, data=body, method="POST",
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            answer = json.loads(response.read() or b"{}")
    except (OSError, ValueError, urllib.error.URLError):
        raise PermissionError("Could not reach HarkTabs for the 统筹中心 tools; nothing was done.")
    if answer.get("ok") is not True:
        raise PermissionError(str(answer.get("error") or "HarkTabs refused this 统筹中心 action."))
    return clip(str(answer.get("text") or ""))


def hub_tool(function):
    """Registered like the other tools, hidden from tools/list for non-hub keys (see list_tools_for_key) and refused
    when called anyway."""
    @functools.wraps(function)
    def checked(*args, **kwargs):
        try:
            require_permission("read")
            require_hub()
            return function(*args, **kwargs)
        except (OSError, ValueError) as error:
            raise ToolError(str(error) or error.__class__.__name__) from error
    return mcp.tool()(checked)


@pc_tool("read")
def hub_board() -> str:
    """本地统筹中心只读看板：各状态任务数、任务列表（编号、标题、状态、执行者、分支、worktree、会话）和当前持有的锁。
    任何本地连接都能看；只有「统筹中心」角色的连接能操作（其他 hub_* 工具）。"""
    return dispatch_call("board", timeout=30)


@hub_tool
def hub_task_list(state: str = "") -> str:
    """列出统筹中心的任务记录（完整字段）。state 可选，例如 RUNNING、QUOTA_INTERRUPTED（限额中断）。"""
    return dispatch_call("task_list", state=state.strip().upper() if isinstance(state, str) else "")


@hub_tool
def hub_task_get(id: str) -> str:
    """读一个任务的完整记录（含 rev 版本号，hub_task_update 用 expectRev 防止覆盖别人的修改）。"""
    return dispatch_call("task_get", id=hub_task_id(id))


@hub_tool
def hub_task_create(title: str, slug: str, executor: str, stage: str = "", owner: str = "", note: str = "",
                    size: str = "", kind: str = "", route: dict | None = None) -> str:
    """新建任务（需要先持有协调者锁 hub_lock op=acquire name=coordinator）。slug 是任务短名（小写字母、数字、连字符），
    分支按执行者命名：<executor>/<slug>，例如 claude/balance-v1；worktree 建在 worktrees\\<slug>。executor：claude / codex / agy / zcode。
    size（S/M/L/XL）与 kind（任务类别）用于额度估算。派工来源（哪把统筹密钥）自动记在任务里。"""
    if not isinstance(slug, str) or not HUB_SLUG.match(slug.strip()):
        raise ValueError("slug: lowercase letters, digits and single hyphens, e.g. balance-v1-opening-gaps.")
    if executor not in EXECUTOR_NAMES:
        raise ValueError("executor must be one of " + ", ".join(EXECUTOR_NAMES) + ".")
    args = {"title": title, "slug": slug.strip(), "executor": executor, "stage": stage, "owner": owner, "note": note,
            "estimate": {"size": size, "kind": kind}}
    if route:
        args["route"] = route
    return dispatch_call("task_create", **args)


@hub_tool
def hub_task_update(id: str, changes: dict, expect_rev: int = 0) -> str:
    """修改任务（需要协调者锁）。changes 可含 title、stage、owner、note、executor（换执行者，分支不改名）、route、baseSha、headSha、
    session {kind, id, model, lastTurn {id, endedAt}}、risk、estimate {size, kind}、receipt {mainMerge, acceptanceList, build, install,
    gameAesthetic, review {reviewer, model, sha, verdict}, mainSha}、state（按状态机检查）。expect_rev>0 时版本不符就拒绝。
    「限额中断」用 hub_quota action=interrupt。"""
    if not isinstance(changes, dict) or not changes:
        raise ValueError("changes must be a non-empty object.")
    if expect_rev:
        changes = {**changes, "expectRev": int(expect_rev)}
    return dispatch_call("task_update", id=hub_task_id(id), changes=changes)


@hub_tool
def hub_lock(op: str = "status", name: str = "coordinator", ttl_min: int = 30) -> str:
    """租约锁。name=coordinator：协调者锁，同一时刻只有一个统筹连接能改库（绑定这把密钥，密钥轮换 / 吊销后作废）；
    name=worktree:<slug>：这个 worktree 的写入方锁（要先持有协调者锁）。op：acquire（续租同样用 acquire）/ release / status。
    ttl_min 1–240 分钟。"""
    if op not in ("acquire", "release", "status"):
        raise ValueError("op must be acquire, release or status.")
    return dispatch_call("lock", op=op, name=name, ttlMin=max(1, min(int(ttl_min), 240)))


@hub_tool
def hub_worktree_create(id: str) -> str:
    """为任务新建分支和 worktree（git fetch 后从 origin/main 新建 <executor>/<slug>，放在 worktrees\\<slug>），记下 baseSha。
    需要协调者锁。电脑上会弹确认卡片；这把统筹密钥绑定的账号在信任期内时自动允许。不推送、不改 main。"""
    return dispatch_call("worktree_create", timeout=420, id=hub_task_id(id))


@hub_tool
def hub_worktree_remove(id: str) -> str:
    """删除任务的 worktree（git worktree remove，不加 --force，分支保留）。需要协调者锁。
    只有「干净且已合入 main」的在信任期内可以免确认，其余每次在电脑上确认。"""
    return dispatch_call("worktree_remove", timeout=420, id=hub_task_id(id))


@hub_tool
def hub_pump() -> str:
    """立即处理一次 VM 交换区邮箱（调用 config.pump.script：handoff\\requests → results）。
    HarkTabs 平时也会定时处理。"""
    return dispatch_call("pump", timeout=150)


@hub_tool
def hub_commit(id: str, message: str) -> str:
    """验收后在宿主机本地经已配置的网关脚本提交这个任务的 worktree（-Cmd commit），只提交不推送。需要协调者锁，
    电脑上会弹确认卡片（信任期内自动允许）。"""
    if not isinstance(message, str) or not message.strip() or len(message) > 4000:
        raise ValueError("message: the commit message, 1–4000 characters.")
    return dispatch_call("commit", timeout=420, id=hub_task_id(id), message=message)


@hub_tool
def hub_quota(action: str, agent: str = "", id: str = "", size: str = "", kind: str = "", remaining_pct: float = -1,
              used_pct: float = -1, tokens: int = 0, session_id: str = "", reset_at: int = 0, reason: str = "", model: str = "") -> str:
    """额度派工。action=check：估算任务消耗并判定能否派给 agent（预计 + 安全余量 ≤ 5 小时窗口剩余；估不准时剩余 ≥ 20%）；
    Codex / Antigravity 的剩余额度由 HarkTabs 自动读取（Antigravity 可用 model 指定模型，否则取剩余最少的模型）；
    自动读不到时才用 remaining_pct（手动传入），都没有就标「未知」。Claude Pro 没有读数，只看撞限额记录。action=record：记一条实际用量（id 任务、agent、kind、size、used_pct、tokens；需要协调者锁）。
    action=interrupt：任务中途撞限额 → 标「限额中断」，记下会话 ID、worktree、最后回合，worktree 不清理（需要协调者锁；reset_at 毫秒时间戳）。
    action=resume_plan：限额恢复后怎么续跑（续原会话或新会话 + 交接摘要）。
    Codex / Antigravity 由 HarkTabs 自动续跑的回合，HarkTabs 会监听回合结束：完成 → 「回合结束」；中途撞限额（Codex 的 usageLimitExceeded 等）→ 自动标「限额中断」并记重置时间。"""
    if action == "check":
        if agent not in EXECUTOR_NAMES:
            raise ValueError("agent must be one of " + ", ".join(EXECUTOR_NAMES) + ".")
        args = {"agent": agent, "size": size, "kind": kind, "model": model if isinstance(model, str) else ""}
        if 0 <= remaining_pct <= 100:
            args["remainingPct"] = float(remaining_pct)
        return dispatch_call("quota_check", **args)
    if action == "record":
        if not 0 <= used_pct <= 100:
            raise ValueError("used_pct: the share of the 5-hour window this task used, 0–100.")
        return dispatch_call("usage_record", agent=agent, taskId=hub_task_id(id) if id else "", kind=kind, size=size,
                             usedPct=float(used_pct), tokens=int(tokens) if tokens else None)
    if action == "interrupt":
        return dispatch_call("quota_interrupt", id=hub_task_id(id), sessionId=session_id, resetAt=int(reset_at or 0), reason=reason)
    if action == "resume_plan":
        return dispatch_call("resume_plan", id=hub_task_id(id))
    raise ValueError("action must be check, record, interrupt or resume_plan.")


@hub_tool
def hub_run(id: str, action: str = "poll", prompt: str = "", resume: bool = False) -> str:
    """Claude Code 执行器（只对执行者为 claude 的任务）：HarkTabs 经 SSH 在 Hyper-V VM 里用计划任务运行
    claude -p --output-format stream-json（绝不在宿主机本地运行），cwd 是 VM 的 W:\\<slug>。需要协调者锁。
    action=start：发提示开始一个回合（prompt 必填，≤20000 字；resume=true 续这个任务记录的会话）。运行前检查 VM 的代理设置，并经代理查 VM 的出口 IP：
    不在 config.json 的 executors.claude.expectedEgressIps 里、或代理不通就拒绝（不回落直连）；列表为空时电脑上弹卡片显示观测到的 IP，
    用户可以「确认并记住此 IP」，这一回合不运行，记住后再 start 一次；
    提示里出现禁止路径或像密钥的文字会被拒绝。start 前电脑上会弹确认卡片（执行者、任务、worktree、是否续跑、提示开头约 300 字；
    这把统筹密钥绑定的账号在信任期内自动允许）；被拒绝时这一回合标「已拒绝」、不运行、worktree 保留。
    统筹 Hark 账号额度低于门槛时不接新回合（读不到额度不阻塞）。
    Claude 不 commit / push，回合结束后任务变「回合结束」，再按回执与 hub_commit 流程处理。
    action=poll：立即读一次增量输出（HarkTabs 平时也会定时读）。action=cancel：停止运行中的回合。
    撞限额会自动标「限额中断」；恢复后自动续跑（同样先确认：信任期内自动放行，信任期外看板显示「待确认」等批准）。"""
    if action not in ("start", "poll", "cancel"):
        raise ValueError("action must be start, poll or cancel.")
    if action == "start":
        if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 20000:
            raise ValueError("prompt: what Claude Code should do, 1–20000 characters.")
        return dispatch_call("run_start", timeout=300, id=hub_task_id(id), prompt=prompt, resume=bool(resume))
    return dispatch_call("run_" + action, timeout=120, id=hub_task_id(id))


@hub_tool
def hub_audit(limit: int = 50) -> str:
    """这把统筹密钥自己的操作审计（每把密钥单独记录）。"""
    return dispatch_call("audit", limit=max(1, min(int(limit), 500)))


_list_all_tools = mcp.list_tools


async def list_tools_for_key():
    """tools/list per key: hub_* tools (except hub_board) are only listed for keys with the hub role."""
    tools = await _list_all_tools()
    try:
        hub = key_role(access_config()[1]) == "hub"
    except (PermissionError, OSError, ValueError):
        hub = False
    return [t for t in tools if hub or t.name not in HUB_TOOLS]


mcp.list_tools = list_tools_for_key


# ---------------- auth wrapper ----------------
class BearerAuth:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = dict(scope.get("headers") or [])
        auth = headers.get(b"authorization", b"").decode("latin-1")
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        try:
            cfg = load_config()
        except (OSError, ValueError):
            return await self.reply(send, 503, b'{"error":"configuration unavailable"}')
        digest = hashlib.sha256(token.encode()).hexdigest()
        found = next(((name, value) for name, value in cfg["keys"].items()
                      if token and (not isinstance(value, dict) or value.get("enabled") is not False)
                      and hmac.compare_digest(digest, credential_hash(value))), None)
        if found is None:
            return await self.reply(send, 401, b'{"error":"unauthorized"}')
        name, grant = found
        handle = ACCESS.set({"id": name, "hash": digest})
        try:
            if scope["path"] == "/collaboration/mcp":
                await self.relay(scope, receive, send, cfg, grant, headers)
            elif cfg.get("computer_enabled", True) is False:
                await self.reply(send, 403, b'{"error":"local computer access is paused in HarkTabs"}')
            else:
                await self.app(scope, receive, send)
        finally:
            ACCESS.reset(handle)

    @staticmethod
    async def reply(send, status, body):
        await send({"type": "http.response.start", "status": status,
                    "headers": [(b"content-type", b"application/json"),
                                (b"cache-control", b"no-store"),
                                (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})

    async def relay(self, scope, receive, send, cfg, grant, headers):
        """One existing tunnel serves PC tools and the local collaboration endpoint."""
        hosts = {f"127.0.0.1:{cfg['port']}", f"localhost:{cfg['port']}", cfg["public_hostname"]}
        host = headers.get(b"host", b"").decode("latin-1")
        if host not in hosts or headers.get(b"origin"):
            return await self.reply(send, 403, b'{"error":"origin rejected"}')
        if scope["method"] != "POST":
            return await self.reply(send, 405, b'{"error":"POST required"}')
        link = grant.get("collaboration") if isinstance(grant, dict) else None
        if not link:
            return await self.reply(send, 403, b'{"error":"collaboration not connected for this key"}')
        url = urllib.parse.urlparse(link.get("url", ""))
        if url.scheme != "http" or url.hostname != "127.0.0.1" or url.path != "/mcp":
            return await self.reply(send, 503, b'{"error":"invalid local collaboration endpoint"}')
        body = bytearray()
        while True:
            event = await receive()
            if event["type"] == "http.disconnect":
                return
            body.extend(event.get("body", b""))
            if len(body) > 70000:
                return await self.reply(send, 413, b'{"error":"request too large"}')
            if not event.get("more_body"):
                break

        def forward():
            outgoing = {"Authorization": "Bearer " + link["token"], "Content-Type": "application/json",
                        "Accept": "application/json, text/event-stream"}
            version = headers.get(b"mcp-protocol-version")
            if version:
                outgoing["Mcp-Protocol-Version"] = version.decode("latin-1")
            request = urllib.request.Request(link["url"], data=bytes(body), headers=outgoing, method="POST")
            # Never follow a redirect carrying the internal collaboration credential.
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, req, fp, code, msg, response_headers, newurl):
                    return None
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
            try:
                with opener.open(request, timeout=30) as response:
                    return response.status, response.read()
            except urllib.error.HTTPError as error:
                return error.code, error.read()
            except (OSError, urllib.error.URLError):
                return 503, b'{"error":"HarkTabs collaboration service unavailable"}'

        status, result = await asyncio.to_thread(forward)
        await self.reply(send, status, result)


def serve():
    import uvicorn
    from mcp.server.transport_security import TransportSecuritySettings

    if not CONFIG_PATH.exists():
        save_config(CFG)
    if not CFG["keys"]:
        print("No keys yet. Create one from HarkTabs MCP service settings.")
    port = int(CFG["port"])
    security = TransportSecuritySettings(
        enable_dns_rebinding_protection=True,
        allowed_hosts=[f"127.0.0.1:{port}", f"localhost:{port}", CFG["public_hostname"]],
        allowed_origins=[],
    )
    app = mcp.streamable_http_app(stateless_http=True, json_response=True, transport_security=security)
    print(f"Hark MCP running on http://127.0.0.1:{port}/mcp   roots: {CFG['roots']}")
    print("Close this window to disconnect.")
    uvicorn.run(BearerAuth(app), host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    if not sys.argv[1:]:
        serve()
    else:
        print(__doc__)
