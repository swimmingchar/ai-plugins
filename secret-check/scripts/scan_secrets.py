#!/usr/bin/env python3
"""
Scan a directory (working files, nested archives, and full git history) for leaked
API keys, tokens, passwords, private keys, and personal traces.

Security rule: real secret values are NEVER printed. Output only shows masked
previews such as `sk-*** (len=48)`.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import urllib.request
import zipfile
from collections import Counter, defaultdict

DEFAULT_SKIP_DIRS = {"node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache"}
ARCHIVE_EXTS = (".tgz", ".tar.gz", ".tar", ".zip", ".whl", ".jar")
PLACEHOLDER_HINTS = (
    "${",
    "{{",
    "process.env",
    "import.meta.env",
    "os.getenv",
    "os.environ",
    "env:",
)
PLACEHOLDER_WORD_RE = re.compile(
    r"^(?:your[-_ ].*|example(?:[-_ ].*)?|placeholder|changeme|change[-_]me|redacted|xxx+|<[^>]+>|none|null)$",
    re.IGNORECASE,
)


def mask_secret(value: str) -> str:
    v = value.strip()
    for prefix in ("github_pat_", "sk-proj-", "sk-ant-", "sk-kimi-", "sk-", "ghp_", "gho_", "ghs_", "glpat-", "AKIA", "ASIA", "eyJ", "xoxb-", "xoxp-"):
        if v.startswith(prefix):
            return f"{prefix}*** (len={len(v)})"
    if len(v) >= 4:
        return f"{v[:2]}*** (len={len(v)})"
    return f"*** (len={len(v)})"


def is_placeholder(value: str) -> bool:
    v = value.strip()
    if not v or len(set(v)) <= 2:
        return True
    low = v.lower()
    if any(h in low for h in PLACEHOLDER_HINTS):
        return True
    if low.startswith("env:") or low.startswith("bearer ${"):
        return True
    return bool(PLACEHOLDER_WORD_RE.match(v))


def xdg_dir(env_name: str, fallback: str) -> str:
    val = os.environ.get(env_name)
    return val if val else os.path.expanduser(fallback)


def collect_real_secrets(include_opencode: bool = True) -> tuple[set[str], list[str]]:
    secrets: set[str] = set()
    sources: list[str] = []

    def add(val: object) -> None:
        if isinstance(val, str):
            s = val.strip()
            if len(s) >= 8 and s.lower() not in ("true", "false", "null", "undefined", "development"):
                secrets.add(s)

    env_count = 0
    for k, v in os.environ.items():
        if re.search(r"(?i)(api[_-]?key|secret|token|password|passwd|private[_-]?key)", k):
            before = len(secrets)
            add(v)
            if len(secrets) > before:
                env_count += 1
    if env_count:
        sources.append(f"{env_count} environment variable secrets")

    if include_opencode:
        # Legacy V1 auth.json
        auth_path = os.path.join(xdg_dir("XDG_DATA_HOME", "~/.local/share"), "opencode", "auth.json")
        if os.path.isfile(auth_path):
            try:
                d = json.load(open(auth_path, encoding="utf-8"))
                n0 = len(secrets)
                for item in d.values():
                    if isinstance(item, dict):
                        for key in ("key", "access", "refresh", "token"):
                            add(item.get(key))
                if len(secrets) > n0:
                    sources.append("OpenCode auth.json credentials")
            except Exception:
                pass

        # OpenCode service passwords
        svc_paths = [
            os.path.join(xdg_dir("XDG_CONFIG_HOME", "~/.config"), "opencode", "service.json"),
            os.path.join(xdg_dir("XDG_STATE_HOME", "~/.local/state"), "opencode", "service.json"),
        ]
        for sp in svc_paths:
            if os.path.isfile(sp):
                try:
                    n0 = len(secrets)
                    add(json.load(open(sp, encoding="utf-8")).get("password"))
                    if len(secrets) > n0:
                        sources.append(f"service password ({os.path.basename(os.path.dirname(sp))}/service.json)")
                except Exception:
                    pass

        # Active credentials in running OpenCode server (credential store in v2 DB)
        opencode_bin = shutil.which("opencode")
        if opencode_bin:
            try:
                r = subprocess.run(
                    [opencode_bin, "api", "get", "/api/credential"],
                    capture_output=True, text=True, timeout=10,
                )
                if r.returncode == 0 and r.stdout.strip():
                    cd = json.loads(r.stdout)
                    items = cd if isinstance(cd, list) else cd.get("data", [])
                    n0 = len(secrets)
                    for c in items:
                        v = c.get("value", {}) if isinstance(c, dict) else {}
                        if isinstance(v, dict):
                            for key in ("key", "access", "refresh", "token"):
                                add(v.get(key))
                    if len(secrets) > n0:
                        sources.append("OpenCode active server credentials")
            except Exception:
                pass

    return secrets, sources


# Regex rules: (rule_id, severity, compiled_pattern)
RULES = [
    ("private-key-block", "CRITICAL", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("sk-api-key", "HIGH", re.compile(r"(?<![A-Za-z0-9])sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9])")),
    ("jwt-token", "HIGH", re.compile(r"(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9])")),
    ("github-token", "HIGH", re.compile(r"(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})(?![A-Za-z0-9])")),
    ("aws-access-key-id", "HIGH", re.compile(r"(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z0-9])")),
    ("gitlab-pat", "HIGH", re.compile(r"(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20}(?![A-Za-z0-9])")),
    ("slack-token", "HIGH", re.compile(r"(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{10,}(?![A-Za-z0-9])")),
    ("npmrc-authtoken", "HIGH", re.compile(r"_authToken\s*=\s*([A-Za-z0-9._-]{12,})")),
    (
        "hardcoded-credential",
        "MEDIUM",
        re.compile(
            r"(?i)\b(api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?token|auth[_-]?token|"
            r"refresh[_-]?token|client[_-]?secret|password|passwd)\b\s*[:=]\s*[\"']([^\"'\n]{8,})[\"']"
        ),
    ),
    (
        "bearer-token-literal",
        "MEDIUM",
        re.compile(r"\bBearer\s+([A-Za-z0-9._-]{24,})"),
    ),
]

HOME_PATH_RE = re.compile(r"(?:/home/|/Users/)[A-Za-z0-9._-]+")
# Full absolute path token under /home/<user>/... or /Users/<user>/...
# Username segment must be valid chars (prevents matching regex literals like '/Users/)' inside source code).
PATH_TOKEN_RE = re.compile(r"(?:/home/|/Users/)[A-Za-z0-9._-]+(?:/[^\s\"'`\\|<>\[\]()，。；、]*)?")
CURRENCY_AMOUNT_RE = re.compile(r"[¥￥]\s*\d+(?:,\d{3})*(?:\.\d+)?|\b\d+(?:\.\d+)?\s*元\b")
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
SESSION_ID_RE = re.compile(r"\b(?:ses|msg)_[A-Za-z0-9]{15,}\b")


def get_plugin_name(root: str) -> str:
    pj = os.path.join(root, "package.json")
    if os.path.isfile(pj):
        try:
            name = json.load(open(pj, encoding="utf-8")).get("name")
            if isinstance(name, str) and name.strip():
                # Strip npm scope "@scope/pkg" -> "pkg" for safe path segment usage
                return name.strip().split("/")[-1]
        except Exception:
            pass
    return os.path.basename(root.rstrip(os.sep)) or "plugin"


def collect_real_amounts(include_opencode: bool = True) -> tuple[set[str], str | None]:
    """
    Fetch the user's real DeepSeek balance (read-only, 5s timeout) so exact balance numbers
    in docs/READMEs can be recognized. Only non-zero amounts are returned (never '0.00').
    Silent on any error or offline environment.
    """
    if not include_opencode:
        return set(), "disabled"

    token: str | None = None
    # 1. Env var first (zero subprocess cost)
    env_key = os.environ.get("DEEPSEEK_API_KEY")
    if env_key:
        token = env_key.strip()

    # 2. Active OpenCode server credential
    if not token:
        opencode_bin = shutil.which("opencode")
        if opencode_bin:
            try:
                r = subprocess.run(
                    [opencode_bin, "api", "get", "/api/credential"],
                    capture_output=True, text=True, timeout=8,
                )
                if r.returncode == 0 and r.stdout.strip():
                    cd = json.loads(r.stdout)
                    items = cd if isinstance(cd, list) else cd.get("data", [])
                    for c in items:
                        if c.get("integrationID") == "deepseek" and c.get("active", True):
                            v = c.get("value", {})
                            if isinstance(v, dict):
                                val = v.get("key") or v.get("access")
                                if isinstance(val, str) and val:
                                    token = val
                                    break
            except Exception:
                pass

    # 3. Legacy auth.json fallback
    if not token:
        auth_path = os.path.join(xdg_dir("XDG_DATA_HOME", "~/.local/share"), "opencode", "auth.json")
        if os.path.isfile(auth_path):
            try:
                v = json.load(open(auth_path, encoding="utf-8")).get("deepseek", {})
                if isinstance(v, dict) and v.get("key"):
                    token = str(v["key"])
            except Exception:
                pass

    if not token:
        return set(), None

    try:
        req = urllib.request.Request(
            "https://api.deepseek.com/user/balance",
            headers={"Authorization": f"Bearer {token}", "Accept": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        amounts: set[str] = set()
        for info in data.get("balance_infos", []) or []:
            if not isinstance(info, dict):
                continue
            for field in ("total_balance", "topped_up_balance", "granted_balance"):
                raw = info.get(field)
                if raw is None:
                    continue
                try:
                    fval = float(str(raw))
                except ValueError:
                    continue
                # CRITICAL guard: never track 0 / 0.00, it would match everywhere!
                if fval > 0:
                    s = str(raw).strip()
                    if re.match(r"^\d+\.\d+$", s):
                        amounts.add(s)
        return amounts, "DeepSeek /user/balance 真实余额精确匹配"
    except Exception:
        return set(), None


def iter_local_paths(line: str):
    """Yield (start, end, full_path) for real local user paths; skip '/home/...' ellipsis or regex literals."""
    for pm in PATH_TOKEN_RE.finditer(line):
        raw = pm.group(0).rstrip(".,;:!?，。；、")
        m = re.match(r"^(/home/|/Users/)([^/]+)", raw)
        if not m:
            continue
        user_seg = m.group(2)
        if len(user_seg) < 2 or not re.search(r"[A-Za-z0-9]", user_seg):
            continue
        yield pm.start(), pm.start() + len(raw), raw


def classify_local_path(p: str, root_abs: str, root_real: str, plugin_target: str) -> tuple[str, str | None]:
    """
    Condition rule for local absolute paths:
    - kind == 'plugin-self'  : p equals root (or lives under root/) -> replace with plugin absolute path template (preserving subpath).
    - kind == 'other-local'  : any other local machine path -> do NOT use plugin template; replace with other_target.
    """
    norm = p.rstrip("/") or p
    ptarget = plugin_target.rstrip("/") if plugin_target else plugin_target
    for base in (root_abs.rstrip("/"), root_real.rstrip("/")):
        if base and (norm == base or norm.startswith(base + "/")):
            suffix = norm[len(base):]
            return "plugin-self", f"{ptarget}{suffix}" if suffix else ptarget
    return "other-local", None


def clean_template(template: str, plugin_name: str) -> str:
    return template.replace("{name}", plugin_name).replace("{plugin_name}", plugin_name)


class Scanner:
    def __init__(
        self,
        real_secrets: set[str],
        root: str = "",
        real_amounts: set[str] | None = None,
        plugin_path_template: str = "~/.config/opencode/plugins/{name}",
        other_path_target: str = "<本地路径>",
        amount_target: str = "100.00",
        max_file_mb: int = 50,
        max_line_print: int = 40,
    ):
        self.real_secret_bytes = sorted((s.encode("utf-8") for s in real_secrets if len(s) >= 8), key=len, reverse=True)
        self.real_secret_set = set(s for s in real_secrets)
        self.root_abs = os.path.abspath(root) if root else ""
        self.root_real = os.path.realpath(root) if root else ""
        plugin_name = get_plugin_name(root) if root else "plugin"
        self.plugin_target = clean_template(plugin_path_template, plugin_name)
        self.other_target = other_path_target
        self.amount_target = amount_target
        self.amount_patterns: list[tuple[str, re.Pattern]] = []
        for amt in sorted(real_amounts or set(), key=len, reverse=True):
            if amt and amt not in self.real_secret_set:
                # Boundary guard: never match inside larger numbers or version-like 1.364.63
                self.amount_patterns.append((amt, re.compile(r"(?<![0-9.])" + re.escape(amt) + r"(?![0-9.])")))

        self.max_bytes = max_file_mb * 1024 * 1024
        self.max_per_key = max_line_print
        self.findings: list[dict] = []
        self.home_paths: Counter = Counter()
        self.home_examples: dict[str, list[str]] = defaultdict(list)
        self.path_hits: list[dict] = []
        self._path_hit_keys: set[tuple] = set()
        self.amount_hits: list[dict] = []
        self._amount_hit_keys: set[tuple] = set()
        self.currency_amounts: Counter = Counter()
        self.currency_examples: dict[str, list[str]] = defaultdict(list)
        self.emails: Counter = Counter()
        self.session_ids: list[str] = []
        self.stats = Counter()
        self._seen_exact: set[tuple[str, str]] = set()

    def classify(self, p: str) -> tuple[str, str]:
        kind, repl = classify_local_path(p, self.root_abs, self.root_real, self.plugin_target)
        return kind, (repl if repl is not None else self.other_target)

    def add_finding(self, severity: str, rule: str, label: str, line: int | None, preview: str) -> None:
        dedup_key = (rule, label, line or 0, preview)
        self._dedup = getattr(self, "_dedup", set())
        if dedup_key in self._dedup:
            return
        self._dedup.add(dedup_key)
        # Cap identical (rule, label, line=0) noise while preserving distinct lines
        same_rule_label = sum(1 for f in self.findings if f["rule"] == rule and f["location"] == label)
        if same_rule_label >= self.max_per_key:
            return
        self.findings.append({
            "severity": severity,
            "rule": rule,
            "location": label,
            "line": line,
            "preview": preview,
        })

    def scan_text_lines(self, label: str, text: str) -> None:
        for lineno, line in enumerate(text.splitlines(), 1):
            for rule_id, severity, pat in RULES:
                for m in pat.finditer(line):
                    if rule_id == "hardcoded-credential":
                        val = m.group(2)
                        if is_placeholder(val):
                            continue
                        self.add_finding(severity, rule_id, label, lineno, f"{m.group(1)} = {mask_secret(val)}")
                    elif rule_id == "npmrc-authtoken":
                        # Char class already excludes ${...} template expressions; never drop real-looking tokens.
                        self.add_finding(severity, rule_id, label, lineno, mask_secret(m.group(1)))
                    elif rule_id == "bearer-token-literal":
                        val = m.group(1)
                        if any(h in val.lower() for h in ("process.env", "import.meta", "os.environ", "getenv")):
                            continue
                        self.add_finding(severity, rule_id, label, lineno, mask_secret(val))
                    else:
                        self.add_finding(severity, rule_id, label, lineno, mask_secret(m.group(0)))

            # Local absolute paths with conditional classification (plugin-self vs other-local)
            for _, _, full_path in iter_local_paths(line):
                prefix_m = HOME_PATH_RE.match(full_path)
                if prefix_m:
                    prefix = prefix_m.group(0)
                    self.home_paths[prefix] += 1
                    ex = f"{label}:{lineno}"
                    if ex not in self.home_examples[prefix] and len(self.home_examples[prefix]) < 6:
                        self.home_examples[prefix].append(ex)
                kind, repl = self.classify(full_path)
                key = (label, lineno, full_path)
                if key not in self._path_hit_keys:
                    self._path_hit_keys.add(key)
                    self.path_hits.append({
                        "location": label,
                        "line": lineno,
                        "path": full_path,
                        "kind": kind,
                        "suggested_replacement": repl,
                    })

            # Real account balance amounts (MEDIUM: exact non-zero balance matched) + generic currency amounts (INFO)
            if not label.startswith("git-history:"):
                for amt, are in self.amount_patterns:
                    for am in are.finditer(line):
                        akey = (label, lineno, amt)
                        if akey not in self._amount_hit_keys:
                            self._amount_hit_keys.add(akey)
                            self.amount_hits.append({"location": label, "line": lineno, "amount": amt})
                            self.add_finding("MEDIUM", "real-account-balance-amount", label, lineno, f"本机真实余额金额数字: {amt}")
                for cm in CURRENCY_AMOUNT_RE.finditer(line):
                    token = cm.group(0).strip()
                    self.currency_amounts[token] += 1
                    ex = f"{label}:{lineno}"
                    if ex not in self.currency_examples[token] and len(self.currency_examples[token]) < 5:
                        self.currency_examples[token].append(ex)

            for em in set(EMAIL_RE.findall(line)):
                local, _, domain = em.partition("@")
                if domain.lower() == "localhost" or local.lower().startswith("your-email"):
                    continue
                # Mask local part at collection time: URLs like https://token:secret@host could match EMAIL_RE,
                # so the raw local-part must never be stored or printed in INFO output.
                masked = f"{local[:1]}***@{domain}"
                self.emails[masked] += 1
            if len(self.session_ids) < 20:
                for sm in SESSION_ID_RE.finditer(line):
                    self.session_ids.append(f"{label}:{lineno} ({sm.group(0)[:8]}…)")

    def scan_blob(self, label: str, data: bytes, depth: int = 0) -> None:
        self.stats["blobs_scanned"] += 1
        # 1. Exact secret byte search (works on any bytes, catches non-sk formats too)
        if len(data) <= 256 * 1024 * 1024:
            matched_prefixes: list[str] = []
            for sb in self.real_secret_bytes:
                if sb in data:
                    val = sb.decode("utf-8", errors="ignore")
                    dedup = (label, val)
                    if dedup not in self._seen_exact:
                        self._seen_exact.add(dedup)
                        matched_prefixes.append(val)
            for v in matched_prefixes:
                self.add_finding("CRITICAL", "exact-real-secret-match", label, None, f"机器真实凭据精确命中: {mask_secret(v)}")

        # 2. Archive member scanning (zip / tar family, up to depth 2)
        is_zip = data[:4] in (b"PK\x03\x04", b"PK\x05\x06")
        is_gzip = data[:2] == b"\x1f\x8b"
        low_label = label.lower().split("!")[-1]
        if depth < 2 and (is_zip or is_gzip or data[257:262] == b"ustar" or low_label.endswith(ARCHIVE_EXTS)):
            try:
                if is_zip:
                    with zipfile.ZipFile(io.BytesIO(data)) as zf:
                        for name in zf.namelist()[:2000]:
                            info = zf.getinfo(name)
                            if info.is_dir() or info.file_size > 64 * 1024 * 1024:
                                continue
                            try:
                                self.scan_blob(f"{label}!{name}", zf.read(name), depth + 1)
                            except Exception:
                                self.stats["archive_member_errors"] += 1
                    return
                else:
                    with tarfile.open(fileobj=io.BytesIO(data), mode="r:*") as tf:
                        count = 0
                        for member in tf:
                            if count > 2000:
                                break
                            if not member.isfile() or member.size > 64 * 1024 * 1024:
                                continue
                            count += 1
                            try:
                                f = tf.extractfile(member)
                                if f is not None:
                                    self.scan_blob(f"{label}!{member.name}", f.read(), depth + 1)
                            except Exception:
                                self.stats["archive_member_errors"] += 1
                    return
            except Exception:
                # Not a valid archive (e.g. random bytes starting with gzip magic); fall through to text scan
                pass

        # 3. Text line scan (skip regex on huge files > max_bytes, exact secret check already done above)
        if len(data) > self.max_bytes:
            self.stats["large_files_text_skipped"] += 1
            return
        text = data.decode("utf-8", errors="ignore")
        self.scan_text_lines(label, text)

    def scan_filesystem(self, root: str, skip_deps: bool) -> list[str]:
        skipped_dirs: list[str] = []
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            rel_dir = os.path.relpath(dirpath, root)
            inside_git = rel_dir == ".git" or rel_dir.startswith(".git" + os.sep)
            keep_dirs = []
            for d in dirnames:
                if d == ".git":
                    keep_dirs.append(d)  # handle .git specially below
                    continue
                if skip_deps and d in DEFAULT_SKIP_DIRS:
                    skipped_dirs.append(os.path.join(rel_dir, d))
                    continue
                keep_dirs.append(d)
            dirnames[:] = keep_dirs

            for fn in filenames:
                fp = os.path.join(dirpath, fn)
                rel = os.path.relpath(fp, root)
                if os.path.islink(fp):
                    self.stats["symlinks_skipped"] += 1
                    continue
                if inside_git:
                    # Git objects are scanned accurately via `git cat-file` in scan_git_history();
                    # only scan .git text/config files here (config may contain embedded remote tokens!).
                    norm = rel.replace(os.sep, "/")
                    if norm.startswith(".git/objects/") or norm.endswith(".pack") or norm.endswith(".idx"):
                        continue
                try:
                    with open(fp, "rb") as f:
                        data = f.read()
                except Exception:
                    self.stats["unreadable_files"] += 1
                    continue
                self.scan_blob(rel, data)
        return skipped_dirs

    def scan_git_history(self, root: str) -> None:
        if not os.path.exists(os.path.join(root, ".git")):
            return
        r = subprocess.run(
            ["git", "-C", root, "rev-list", "--objects", "--all"],
            capture_output=True, text=True, timeout=60,
        )
        if r.returncode != 0:
            self.stats["git_rev_list_failed"] += 1
            return
        entries: list[tuple[str, str]] = []
        for line in r.stdout.splitlines():
            if not line:
                continue
            parts = line.split(" ", 1)
            entries.append((parts[0], parts[1] if len(parts) > 1 else ""))

        # Batch cat-file in chunks of 200 blobs via subprocess.run (no pipe deadlock, bounded memory)
        CHUNK = 200
        for start in range(0, len(entries), CHUNK):
            chunk = entries[start : start + CHUNK]
            inp = "".join(sha + "\n" for sha, _ in chunk).encode()
            proc = subprocess.run(
                ["git", "-C", root, "cat-file", "--batch"],
                input=inp, capture_output=True, timeout=120,
            )
            buf = proc.stdout
            pos = 0
            path_by_sha = dict(chunk)
            while pos < len(buf):
                nl = buf.find(b"\n", pos)
                if nl < 0:
                    break
                header = buf[pos:nl].decode("utf-8", errors="replace")
                pos = nl + 1
                parts = header.split(" ")
                if len(parts) < 3:
                    # e.g. "<sha> missing"
                    continue
                sha, obj_type, size_str = parts[0], parts[1], parts[2]
                try:
                    size = int(size_str)
                except ValueError:
                    break
                content = buf[pos : pos + size]
                pos += size + 1  # trailing newline after blob content
                if obj_type != "blob":
                    continue
                path = path_by_sha.get(sha, sha[:10])
                # Avoid re-reporting identical content of known files many times is handled by dedup,
                # but label with path from tree so user knows which historical file held the secret.
                self.scan_blob(f"git-history:{path}", content)

        # Commit author identities (INFO for public push hygiene)
        la = subprocess.run(
            ["git", "-C", root, "log", "--all", "--format=%an <%ae>"],
            capture_output=True, text=True, timeout=30,
        )
        if la.returncode == 0:
            authors = sorted(set(l for l in la.stdout.splitlines() if l.strip()))
            self.git_authors = authors[:20]


def build_fix_plan(scanner: Scanner, write: bool) -> dict:
    """
    Condition-based desensitization plan and optional writer.
    - auto=True replacements are applied only when write=True.
    - auto=False items are reported for manual review and NEVER written.
    - Never touches .git/ history, archives/binaries, node_modules, or symlinks.
    """
    root = scanner.root_abs
    doc_exts = (".md", ".mdc", ".markdown")
    other_doc_exts = (".md", ".mdc", ".markdown", ".txt")
    config_exts = (".json", ".jsonc")

    changes: list[dict] = []
    files_to_write: dict[str, str] = {}
    skipped_archives: list[str] = []

    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        rel_dir = os.path.relpath(dirpath, root)
        dirnames[:] = [d for d in dirnames if d != ".git" and d not in DEFAULT_SKIP_DIRS]
        for fn in filenames:
            fp = os.path.join(dirpath, fn)
            rel = os.path.relpath(fp, root)
            if os.path.islink(fp):
                continue
            low = fn.lower()
            if low.endswith(ARCHIVE_EXTS):
                # Only note archive if it had path/amount hits; scanning members is read-only.
                if any(h["location"].startswith(rel + "!") for h in scanner.path_hits) or any(
                    h["location"].startswith(rel + "!") for h in scanner.amount_hits
                ):
                    skipped_archives.append(rel)
                continue

            try:
                with open(fp, "r", encoding="utf-8", newline="") as f:
                    text = f.read()
            except Exception:
                continue

            is_doc_amount = low.endswith(doc_exts)
            is_doc_other = low.endswith(other_doc_exts)
            is_config = low.endswith(config_exts)

            lines = text.splitlines(keepends=True)
            file_changed = False
            new_lines: list[str] = []
            for idx, line in enumerate(lines, 1):
                spans: list[tuple[int, int, str, str, str, bool]] = []  # (start, end, new, kind, old, auto)

                for s_pos, end_pos, p in iter_local_paths(line):
                    kind, repl = scanner.classify(p)
                    # Condition table:
                    # - plugin-self -> replace with plugin absolute path template (all text files).
                    # - other-local -> replace with other_target only in docs/txt/config examples; code files are manual review.
                    if kind == "plugin-self":
                        auto = True
                    else:
                        auto = is_doc_other or is_config
                    if repl != p:
                        spans.append((s_pos, end_pos, repl, kind, p, auto))

                for amt, are in scanner.amount_patterns:
                    if amt in scanner.real_secret_set:
                        continue
                    for am in are.finditer(line):
                        # Condition: exact real balance amount -> auto replace ONLY in Markdown docs;
                        # in source code it may be a rate/constant, so mark auto=False (manual review only).
                        auto = is_doc_amount
                        new_val = scanner.amount_target if auto else scanner.amount_target
                        spans.append((am.start(), am.end(), new_val, "real-account-amount", amt, auto))

                if not spans:
                    new_lines.append(line)
                    continue

                spans.sort(key=lambda s: (s[0], -(s[1] - s[0])))
                out: list[str] = []
                cursor = 0
                line_changes: list[dict] = []
                for s, e, new_s, kind, old_s, auto in spans:
                    if s < cursor or e > len(line):
                        continue
                    out.append(line[cursor:s])
                    line_changes.append({"kind": kind, "from": old_s, "to": new_s, "auto": auto})
                    if auto:
                        out.append(new_s)
                        cursor = e
                    else:
                        # Keep original text for non-auto spans; still advance cursor past span to avoid re-insert
                        out.append(line[s:e])
                        cursor = e
                out.append(line[cursor:])
                new_line = "".join(out)
                if line_changes:
                    changes.append({
                        "file": rel,
                        "line": idx,
                        "changes": line_changes,
                    })
                if new_line != line:
                    file_changed = True
                new_lines.append(new_line)

            if file_changed:
                new_text = "".join(new_lines)
                files_to_write[fp] = new_text
                if write:
                    with open(fp, "w", encoding="utf-8", newline="") as f:
                        f.write(new_text)

    return {
        "write_applied": write,
        "files_written": len(files_to_write) if write else 0,
        "files_with_auto_changes": len(files_to_write),
        "changes": changes,
        "archives_need_repack": sorted(set(skipped_archives)),
    }


def render_human(result: dict) -> str:
    lines: list[str] = []
    s = result["summary"]
    lines.append("=" * 72)
    lines.append(f"密钥 / 隐私安全扫描报告  目标: {result['target']}")
    lines.append("=" * 72)
    lines.append(f"真实凭据内存比对来源: {', '.join(result['secret_sources']) or '无（仅规则扫描）'}")
    st = result["stats"]
    lines.append(
        f"扫描统计: blob/文件 {st.get('blobs_scanned', 0)} 个；"
        + (f"跳过依赖目录 {len(result.get('skipped_dirs', []))} 个（可加 --include-deps 包含）；" if result.get("skipped_dirs") else "")
        + (f"符号链接跳过 {st.get('symlinks_skipped', 0)} 个；" if st.get("symlinks_skipped") else "")
        + (f"超限大文件仅做精确密钥比对 {st.get('large_files_text_skipped', 0)} 个" if st.get("large_files_text_skipped") else "")
    )
    lines.append("")

    findings = result["findings"]
    by_sev: dict[str, list[dict]] = defaultdict(list)
    for f in findings:
        by_sev[f["severity"]].append(f)

    for sev, title in (
        ("CRITICAL", "严重（CRITICAL）— 确认泄露，必须立即处理"),
        ("HIGH", "高危（HIGH）— 疑似密钥/令牌，分享前必须确认清除"),
        ("MEDIUM", "待确认（MEDIUM）— 硬编码赋值样式或本机真实金额数字，请按条件处理"),
    ):
        items = by_sev.get(sev, [])
        lines.append(f"【{title}】共 {len(items)} 条")
        for f in items[:80]:
            loc = f"{f['location']}:{f['line']}" if f.get("line") else f["location"]
            lines.append(f"  [{f['rule']}] {loc}\n      -> {f['preview']}")
        if len(items) > 80:
            lines.append(f"  … 其余 {len(items) - 80} 条省略（可用 --json 获取完整列表）")
        lines.append("")

    p = result["personal_info"]
    lines.append("【个人信息 / 发布卫生（INFO，非密钥）】")
    # Aggregate path_hits by (path, kind, replacement) for clear conditional suggestions
    grouped_paths: dict[tuple, list[str]] = defaultdict(list)
    kinds_by_path: dict[str, set] = defaultdict(set)
    for h in p.get("path_hits", []):
        key = (h["path"], h["kind"], h["suggested_replacement"])
        if len(grouped_paths[key]) < 5:
            grouped_paths[key].append(f"{h['location']}:{h['line']}")
        kinds_by_path[h["path"]].add(h["kind"])
    # Also count total occurrences per group from full hit list
    from collections import Counter as _C
    full_counts = _C((h["path"], h["kind"], h["suggested_replacement"]) for h in p.get("path_hits", []))
    if grouped_paths:
        for (path, kind, repl), exs in list(grouped_paths.items())[:20]:
            lines.append(f"  本机路径 [{kind}] {path}（{full_counts[(path, kind, repl)]} 处）→ 条件建议替换为: {repl}\n      示例: {', '.join(exs)}")
    if p.get("currency_amounts"):
        lines.append("  通用货币金额样式（INFO）: " + ", ".join(p["currency_amounts"][:12]))
    if p.get("git_authors"):
        lines.append(f"  Git 提交作者信息: {', '.join(p['git_authors'])}")
    if p.get("emails"):
        lines.append(f"  文件中的邮箱样式字符串（已打码本地部分）: {', '.join(p['emails'][:12])}")
    if p.get("session_id_locations"):
        lines.append(f"  疑似会话/消息 ID: {', '.join(p['session_id_locations'][:10])}")
    if not grouped_paths and not p.get("git_authors") and not p.get("emails") and not p.get("session_id_locations") and not p.get("currency_amounts"):
        lines.append("  未发现明显个人路径/邮箱/会话 ID。")
    lines.append("")

    fx = result.get("fix_plan")
    if fx is not None:
        lines.append("【条件脱敏计划（--fix）】")
        mode_str = f"已写入 {fx['files_written']} 个文件（仅 auto=True 项）" if fx["write_applied"] else "预览模式（未修改任何文件）；确认后加 --write 执行写入"
        lines.append(f"  模式: {mode_str}；涉及 {fx['files_with_auto_changes']} 个文件的自动替换。")
        for item in fx["changes"][:50]:
            for c in item["changes"]:
                tag = "自动" if c["auto"] else "人工确认(不自动写)"
                lines.append(f"  [{tag}:{c['kind']}] {item['file']}:{item['line']}  {c['from']}  ->  {c['to']}")
        if len(fx["changes"]) > 50:
            lines.append(f"  … 其余 {len(fx['changes']) - 50} 行省略（--json 查看完整）")
        if fx["archives_need_repack"]:
            lines.append(f"  注意: 以下压缩包内部含路径/金额痕迹，脚本不改压缩包，清理源文件后请重新打包: {', '.join(fx['archives_need_repack'])}")
        lines.append("")

    if s["critical"] + s["high"] > 0:
        lines.append(f"结论: ❌ 发现 {s['critical']} 个严重、{s['high']} 个高危疑似泄露项！分享/提交前请先清理。")
    elif s["medium"] > 0:
        lines.append(f"结论: ⚠️ 未发现明确的密钥模式或本机真实凭据，但有 {s['medium']} 处待确认项（硬编码赋值/真实金额痕迹）需处理。")
    else:
        lines.append("结论: ✅ 未发现密钥/密码泄露（请顺带检查上方 INFO 个人痕迹是否需要脱敏）。")
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser(description="Scan a directory for leaked secrets and private traces without printing raw secrets.")
    ap.add_argument("target", nargs="?", default=".", help="Target directory to scan (default: current directory)")
    ap.add_argument("--json", action="store_true", help="Output JSON report")
    ap.add_argument("--include-deps", action="store_true", help="Also scan node_modules/.venv etc. (slower, more third-party false positives)")
    ap.add_argument("--no-opencode-secrets", action="store_true", help="Do not read OpenCode local credential stores for exact comparison")
    ap.add_argument("--no-real-amounts", action="store_true", help="Disable online lookup of real DeepSeek balance for exact amount matching (offline mode)")
    ap.add_argument("--fix", action="store_true", help="Compute conditional desensitization plan (dry-run preview; does NOT write files)")
    ap.add_argument("--write", action="store_true", help="When used with --fix, write auto=True replacements to text files on disk")
    ap.add_argument("--plugin-path-template", default="~/.config/opencode/plugins/{name}", help="Replacement template for paths pointing to the plugin itself ({name} = plugin/package name). Default: ~/.config/opencode/plugins/{name}")
    ap.add_argument("--other-path-target", default="<本地路径>", help="Replacement for local machine paths NOT under the plugin directory (docs/configs only). Default: <本地路径>")
    ap.add_argument("--amount-target", default="100.00", help="Fake amount used when replacing real balance numbers in Markdown docs. Default: 100.00")
    ap.add_argument("--max-file-mb", type=int, default=50, help="Max file size in MB for full text regex scan (default 50)")
    args = ap.parse_args()

    root = os.path.abspath(os.path.expanduser(args.target))
    if not os.path.isdir(root):
        print(f"Error: target directory not found: {root}", file=sys.stderr)
        return 2

    real_secrets, sources = collect_real_secrets(include_opencode=not args.no_opencode_secrets)
    real_amounts, amount_source = collect_real_amounts(include_opencode=not args.no_real_amounts)
    if amount_source and real_amounts:
        sources.append(f"{amount_source}（{len(real_amounts)} 个非零余额数值）")
    scanner = Scanner(
        real_secrets,
        root=root,
        real_amounts=real_amounts,
        plugin_path_template=args.plugin_path_template,
        other_path_target=args.other_path_target,
        amount_target=args.amount_target,
        max_file_mb=args.max_file_mb,
    )
    skipped_dirs = scanner.scan_filesystem(root, skip_deps=not args.include_deps)
    scanner.scan_git_history(root)
    fix_plan = build_fix_plan(scanner, write=(args.fix and args.write)) if args.fix else None

    sev_counts = Counter(f["severity"] for f in scanner.findings)
    crit_high = sev_counts.get("CRITICAL", 0) + sev_counts.get("HIGH", 0)
    result = {
        "target": root,
        "ok": crit_high == 0,
        "summary": {
            "critical": sev_counts.get("CRITICAL", 0),
            "high": sev_counts.get("HIGH", 0),
            "medium": sev_counts.get("MEDIUM", 0),
            "total_findings": len(scanner.findings),
        },
        "rules_config": {
            "plugin_path_template": scanner.plugin_target,
            "other_path_target": scanner.other_target,
            "amount_target": scanner.amount_target,
        },
        "secret_sources": sources,
        "stats": dict(scanner.stats),
        "skipped_dirs": skipped_dirs,
        "findings": sorted(scanner.findings, key=lambda f: ({"CRITICAL": 0, "HIGH": 1, "MEDIUM": 2}.get(f["severity"], 3), f["location"], f.get("line") or 0)),
        "fix_plan": fix_plan,
        "personal_info": {
            "path_hits": scanner.path_hits[:200],
            "real_amount_hits": scanner.amount_hits[:100],
            "currency_amounts": [a for a, _ in scanner.currency_amounts.most_common(20)],
            "home_paths": [
                {"path": p, "count": c, "examples": scanner.home_examples[p]}
                for p, c in scanner.home_paths.most_common(10)
            ],
            "git_authors": getattr(scanner, "git_authors", []),
            "emails": sorted(scanner.emails.keys()),
            "session_id_locations": scanner.session_ids,
        },
    }

    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(render_human(result))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
