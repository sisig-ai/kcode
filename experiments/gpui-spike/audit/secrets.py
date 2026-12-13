#!/usr/bin/env python3
"""Offline credential audit for KCode artifacts. Standard library only.

Scans regular files and folders recursively, plus the uncompressed members
of zip archives (nested archives up to a small depth). Symlinks are skipped
at every level. Output is counts only: no file names, no matched text, and
no snippets ever reach stdout or stderr, so a report is safe to share.

Credential shapes are taken from the contracts and server auth code:
permanent pairing codes in grouped and compact form, one-time approval
codes, static MCP API tokens, bearer credentials in authorization headers,
credential URL parameters, and long values held by secret named fields.
Bare protocol names, template and variable references, placeholders, and
values split across separate fields are not treated as credentials.

Exit codes: 0 clean, 1 findings or unreadable units, 2 invalid input.
"""

import io
import os
import re
import sys
import tempfile
import zipfile
from collections import Counter

MAX_UNIT_BYTES = 64 * 1024 * 1024
MAX_ZIP_DEPTH = 3

# Pairing alphabet from the contracts: digits and letters with 0, 1, I, O removed.
ALPH = rb"[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]"
PAIRING12_RE = re.compile(rb"\b" + ALPH + rb"{12}\b", re.I)
TOKEN_RE = re.compile(rb"[A-Za-z0-9_\-\.+/=]+")

GROUPED_CODE_RE = re.compile(rb"\bKCP(?:(?:-\s*|\s+)" + ALPH + rb"{4}){8}\b", re.I)
COMPACT_CODE_RE = re.compile(rb"\bKCP" + ALPH + rb"{32}\b", re.I)
APPROVAL_CODE_RE = re.compile(
    rb"\b(?:SUPERVISED|READ|EDITS|AUTO|FULL)-" + ALPH + rb"{12}\b", re.I
)
KCP_LITERAL_RE = re.compile(rb"KCP-", re.I)
MCP_TOKEN_RE = re.compile(rb"\bkcode_mcp_([A-Za-z0-9_\-]{32,})\b")
BEARER_PREFIX_RE = re.compile(rb"\bBearer\b", re.I)
BEARER_TOKEN_RE = re.compile(rb"\bBearer[ \t]+([A-Za-z0-9_\-\.+/=]{8,})", re.I)
JWT_RE = re.compile(rb"\beyJ[A-Za-z0-9_\-]+\.([A-Za-z0-9_\-]+)\.([A-Za-z0-9_\-]+)\b")
HEADER_COLON_RE = re.compile(
    rb"""(?<![A-Za-z0-9_])Authorization["']?\s*[:=]\s*["']?\s*([^\r\n"']{0,1024})""",
    re.I,
)
HEADER_COMMA_RE = re.compile(
    rb"""(?<![A-Za-z0-9_])Authorization["']\s*,\s*(?:format!\s*\(\s*)?["']?\s*([^\r\n"']{0,1024})""",
    re.I,
)
URL_PARAM_RE = re.compile(rb"[?&#]([A-Za-z_][A-Za-z0-9_]*)=([A-Za-z0-9_\-\.+/=]{8,})")
LABELED_CODE_RE = re.compile(
    rb"(?:pairing(?:\s+(?:code|token|credential))?|one-time\s+code|approval\s+code|"
    rb"permanent\s+pairing\s+code)\s*[:=]\s*[\"']?([A-Za-z0-9][A-Za-z0-9_\-\.]{7,})",
    re.I,
)
PEM_RE = re.compile(
    rb"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(.*?)-----END [A-Z0-9 ]*PRIVATE KEY-----",
    re.S,
)
REFERENCE_RE = re.compile(rb"[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)+")

FIELD_NAMES = (
    b"access_token", b"accesstoken",
    b"refresh_token", b"refreshtoken",
    b"id_token", b"idtoken",
    b"bearer_token", b"bearertoken",
    b"auth_token", b"authtoken",
    b"session_token", b"sessiontoken",
    b"csrf_token", b"csrftoken",
    b"api_token", b"apitoken",
    b"api_key", b"apikey",
    b"client_secret", b"clientsecret",
    b"secret_key", b"secretkey",
    b"dev_auth_token", b"devauthtoken",
    b"kcode_dev_auth_token", b"kcodedevauth" b"token",
    b"bootstrap_token", b"bootstraptoken",
    b"desktop_bootstrap_token", b"desktopbootstraptoken",
    b"desktop_bootstrap_secret", b"desktopbootstrapsecret",
    b"pairing_token", b"pairingtoken",
    b"pairing_code", b"pairingcode",
    b"pairing_credential", b"pairingcredential",
    b"websocket_ticket", b"websocketticket",
    b"ws_ticket", b"wsticket",
    b"private_key", b"privatekey",
    b"token", b"ticket", b"secret", b"credential", b"credentials",
    b"password", b"passwd",
)
FIELD_RE = re.compile(
    rb'(?<![A-Za-z0-9_])["\']?(?P<name>' + b"|".join(FIELD_NAMES) +
    rb""")["']?(?![A-Za-z0-9_])\s*[:=]\s*(?:(["'])(?P<qv>[^\r\n]{0,2048}?)\2|(?P<uv>[A-Za-z0-9_\-\.+/=]{8,}))""",
    re.I,
)

STRONG_FIELDS = {
    b"accesstoken", b"refreshtoken", b"idtoken", b"bearertoken", b"authtoken",
    b"sessiontoken", b"csrftoken", b"apitoken", b"apikey", b"clientsecret",
    b"secretkey", b"devauthtoken", b"kcodedevauth" b"token",
    b"bootstraptoken", b"desktopbootstraptoken", b"desktopbootstrapsecret",
    b"pairingtoken", b"pairingcode", b"pairingcredential",
    b"websocketticket", b"wsticket", b"privatekey",
    b"token", b"ticket", b"secret", b"credential", b"credentials",
    b"password", b"passwd",
}
URL_CRED_NAMES = {
    b"token", b"ticket", b"wsticket", b"ws_ticket", b"access_token",
    b"code", b"secret", b"credential", b"credentials",
    b"pairingcode", b"pairing_code", b"pairingtoken", b"pairing_token",
    b"apikey", b"api_key", b"sessiontoken", b"session_token",
}
HEADER_SCHEMES = {
    b"bearer", b"basic", b"digest", b"dpop", b"token", b"apikey",
    b"api-key", b"negotiate", b"ntlm", b"aws4-hmac-sha256",
}
PLACEHOLDER_WORDS = {
    b"example", b"placeholder", b"redacted", b"authentication", b"password",
    b"secret", b"token", b"tokens", b"string", b"value", b"credential",
    b"credentials", b"undefined", b"null", b"none", b"true", b"false",
}
PLACEHOLDER_MARKS = (
    b"redact", b"example", b"placeholder", b"xxxx", b"...",
    b"your-", b"your_", b"<", b">", b"${", b"env:",
)
TEMPLATE_MARKS = (b"$", b"{", b"}", b"`", b"<", b">")

CLASS_PRIORITY = {
    "permanent_pairing_code": 0,
    "compact_permanent_pairing_code": 0,
    "mcp_approval_code": 1,
    "kcode_mcp_token": 2,
    "private_key": 2,
    "jwt_token": 3,
    "authorization_header": 4,
    "bearer_token": 5,
    "credential_url_parameter": 6,
    "secret_assignment": 7,
    "labeled_pairing_code": 8,
}
FINDING_CLASSES = (
    "permanent_pairing_code",
    "compact_permanent_pairing_code",
    "mcp_approval_code",
    "kcode_mcp_token",
    "private_key",
    "jwt_token",
    "authorization_header",
    "bearer_token",
    "credential_url_parameter",
    "secret_assignment",
    "labeled_pairing_code",
)
FILE_CLASSES = ("json", "log", "text", "config", "binary", "archive")
TEXT_SUFFIXES = {
    "txt", "text", "md", "rst", "py", "rs", "ts", "tsx", "js", "jsx",
    "mjs", "cjs", "c", "h", "cpp", "hpp", "java", "go", "rb", "php",
    "sh", "zsh", "fish", "ps1", "html", "htm", "css", "scss", "xml",
    "csv", "lock", "swift", "kt", "scala", "pl", "lua", "r", "jl",
}
CONFIG_SUFFIXES = {"toml", "yaml", "yml", "ini", "cfg", "conf", "env", "properties"}


class Aggregator:
    def __init__(self):
        self.files = 0
        self.archives = 0
        self.errors = 0
        self.skipped_symlinks = 0
        self.skipped_other = 0
        self.bytes_scanned = 0
        self.files_by_class = Counter()
        self.findings = Counter()
        self.findings_by_class = Counter()
        self.literal_kcp_prefix = 0
        self.bearer_prefix = 0

    def total_findings(self):
        return sum(self.findings.values())


def is_placeholder(value):
    if not value:
        return True
    lower = value.lower()
    if lower in PLACEHOLDER_WORDS:
        return True
    if any(mark in lower for mark in PLACEHOLDER_MARKS):
        return True
    if any(mark in value for mark in TEMPLATE_MARKS):
        return True
    if value[0:1] in (b"$", b"<", b"[", b"{", b"(", b'"', b"'", b"`", b"\\"):
        return True
    core = value.rstrip(b"=")
    if core and len(set(core)) == 1:
        return True
    return False


def is_reference(value):
    if value.startswith(b"eyJ"):
        return False
    return REFERENCE_RE.fullmatch(value) is not None


def has_digit(value):
    return re.search(rb"\d", value) is not None


def has_symbol(value):
    return re.search(rb"[_@\-\.+/=]", value) is not None


def has_mixed_case(value):
    return re.search(rb"[a-z]", value) is not None and re.search(rb"[A-Z]", value) is not None


def token_like(value):
    if len(value) >= 32:
        return True
    if len(value) >= 20 and (has_digit(value) or has_symbol(value) or has_mixed_case(value)):
        return True
    if len(value) >= 16 and has_digit(value) and (has_symbol(value) or has_mixed_case(value)):
        return True
    if len(value) >= 12 and has_digit(value) and has_symbol(value):
        return True
    return False


def degenerate(body):
    return len(set(body)) == 1


def bearer_qualifies(value):
    value = value.rstrip(b".")
    if is_placeholder(value) or is_reference(value):
        return False
    if value.startswith(b"eyJ") and value.count(b".") >= 2:
        return True
    return token_like(value)


def header_qualifies(raw):
    parts = raw.split()
    if not parts:
        return False
    first = parts[0].strip(b'"\'`,;:()[]{}<>').lower()
    scheme_present = first in HEADER_SCHEMES
    if scheme_present:
        if len(parts) < 2:
            return False
        cred = parts[1]
    else:
        cred = parts[0]
    if any(mark in cred for mark in TEMPLATE_MARKS):
        return False
    cred = cred.strip(b'"\'`,;:)]}').rstrip(b".")
    if is_placeholder(cred) or is_reference(cred):
        return False
    if TOKEN_RE.fullmatch(cred) is None:
        return False
    if scheme_present:
        return len(cred) >= 8
    return token_like(cred)


def url_qualifies(name, value):
    value = value.rstrip(b".")
    if is_placeholder(value) or is_reference(value):
        return False
    if PAIRING12_RE.fullmatch(value):
        return True
    if len(value) >= 32:
        return True
    if len(value) >= 12 and (has_digit(value) or has_symbol(value)):
        return True
    if len(value) >= 12 and name in (b"token", b"ticket", b"wsticket", b"ws_ticket", b"access_token"):
        return True
    return False


def normalized_name(name):
    return name.lower().replace(b"_", b"")


def field_qualifies(name, value):
    value = value.strip()
    if b"://" in value:
        return False
    if value.startswith((b"/", b"~/", b"./", b"../")):
        return False
    if is_placeholder(value) or is_reference(value):
        return False
    if TOKEN_RE.fullmatch(value) is None:
        return False
    if len(value) >= 32:
        return True
    norm = normalized_name(name)
    if PAIRING12_RE.fullmatch(value) and (
        norm in STRONG_FIELDS
        or norm.endswith((b"token", b"code", b"credential", b"ticket", b"secret"))
    ):
        return True
    if len(value) >= 24 and (has_digit(value) or has_symbol(value) or has_mixed_case(value)):
        return True
    if len(value) >= 16 and norm in STRONG_FIELDS and (has_digit(value) or has_symbol(value)):
        return True
    return False


def labeled_qualifies(value):
    value = value.rstrip(b".")
    if is_placeholder(value) or is_reference(value):
        return False
    if PAIRING12_RE.fullmatch(value):
        return True
    return token_like(value)


def collect_matches(data):
    matches = []

    def add(start, end, cls):
        matches.append((start, end, CLASS_PRIORITY[cls], cls))

    for m in GROUPED_CODE_RE.finditer(data):
        body = re.sub(rb"[-\s]", b"", m.group(0)).upper()[3:]
        if not degenerate(body):
            add(m.start(), m.end(), "permanent_pairing_code")
    for m in COMPACT_CODE_RE.finditer(data):
        if not degenerate(m.group(0).upper()[3:]):
            add(m.start(), m.end(), "compact_permanent_pairing_code")
    for m in APPROVAL_CODE_RE.finditer(data):
        suffix = m.group(0).split(b"-", 1)[1]
        if not degenerate(suffix.upper()):
            add(m.start(), m.end(), "mcp_approval_code")
    for m in MCP_TOKEN_RE.finditer(data):
        if not is_placeholder(m.group(1)):
            add(m.start(), m.end(), "kcode_mcp_token")
    for m in PEM_RE.finditer(data):
        body = re.sub(rb"\s", b"", m.group(1))
        if len(body) >= 64 and len(set(body)) > 4 and not degenerate(body):
            add(m.start(), m.end(), "private_key")
    for m in JWT_RE.finditer(data):
        if len(m.group(0).split(b".")[0]) >= 8 and len(m.group(1)) >= 8 and len(m.group(2)) >= 8:
            if not is_placeholder(m.group(0)):
                add(m.start(), m.end(), "jwt_token")
    for m in HEADER_COLON_RE.finditer(data):
        if header_qualifies(m.group(1)):
            add(m.start(), m.end(), "authorization_header")
    for m in HEADER_COMMA_RE.finditer(data):
        if header_qualifies(m.group(1)):
            add(m.start(), m.end(), "authorization_header")
    for m in BEARER_TOKEN_RE.finditer(data):
        if bearer_qualifies(m.group(1)):
            add(m.start(), m.end(), "bearer_token")
    for m in URL_PARAM_RE.finditer(data):
        name = m.group(1).lower()
        if name in URL_CRED_NAMES and url_qualifies(name, m.group(2)):
            add(m.start(), m.end(), "credential_url_parameter")
    for m in FIELD_RE.finditer(data):
        value = m.group("qv") if m.group("qv") is not None else m.group("uv")
        if value is not None and field_qualifies(m.group("name"), value):
            add(m.start(), m.end(), "secret_assignment")
    for m in LABELED_CODE_RE.finditer(data):
        if labeled_qualifies(m.group(1)):
            add(m.start(), m.end(), "labeled_pairing_code")
    return matches


def scan_bytes(data, agg, file_class):
    agg.literal_kcp_prefix += sum(1 for _ in KCP_LITERAL_RE.finditer(data))
    agg.bearer_prefix += sum(1 for _ in BEARER_PREFIX_RE.finditer(data))
    matches = collect_matches(data)
    matches.sort(key=lambda item: (item[2], item[0], item[1]))
    accepted = []
    for start, end, _priority, cls in matches:
        if any(start < a_end and end > a_start for a_start, a_end in accepted):
            continue
        accepted.append((start, end))
        agg.findings[cls] += 1
        agg.findings_by_class[file_class] += 1


def classify_name(name, data=None):
    base = name.replace("\\", "/").rsplit("/", 1)[-1].lower()
    suffix = base.rsplit(".", 1)[-1] if "." in base else ""
    if suffix in ("log", "ndjson", "jsonl"):
        return "log"
    if suffix == "json":
        return "json"
    if suffix == "zip":
        return "archive"
    if suffix in CONFIG_SUFFIXES or base.startswith(".env"):
        return "config"
    if suffix in TEXT_SUFFIXES:
        return "text"
    if data is not None and b"\x00" in data[:8192]:
        return "binary"
    if data is not None:
        return "text"
    return "binary"


def scan_zip_data(data, agg, depth):
    agg.archives += 1
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except Exception:
        agg.errors += 1
        return
    with archive:
        for info in archive.infolist():
            if info.is_dir():
                continue
            mode = (info.external_attr >> 16) & 0xFFFF
            if mode and (mode & 0o170000) == 0o120000:
                agg.skipped_symlinks += 1
                continue
            if info.flag_bits & 0x1:
                agg.errors += 1
                continue
            if info.file_size > MAX_UNIT_BYTES:
                agg.errors += 1
                continue
            try:
                member = archive.read(info)
            except Exception:
                agg.errors += 1
                continue
            if zipfile.is_zipfile(io.BytesIO(member)):
                if depth >= MAX_ZIP_DEPTH:
                    agg.errors += 1
                    continue
                scan_zip_data(member, agg, depth + 1)
                continue
            if info.filename.lower().endswith(".zip"):
                agg.errors += 1
            file_class = classify_name(info.filename, member)
            agg.files += 1
            agg.files_by_class[file_class] += 1
            agg.bytes_scanned += len(member)
            scan_bytes(member, agg, file_class)


def process_file(path, agg):
    try:
        size = os.path.getsize(path)
    except OSError:
        agg.errors += 1
        return
    if size > MAX_UNIT_BYTES:
        agg.errors += 1
        return
    try:
        with open(path, "rb") as handle:
            data = handle.read()
    except OSError:
        agg.errors += 1
        return
    if zipfile.is_zipfile(io.BytesIO(data)):
        scan_zip_data(data, agg, 1)
        return
    if os.path.basename(path).lower().endswith(".zip"):
        agg.errors += 1
    file_class = classify_name(os.path.basename(path), data)
    agg.files += 1
    agg.files_by_class[file_class] += 1
    agg.bytes_scanned += len(data)
    scan_bytes(data, agg, file_class)


def collect_paths(paths):
    agg = Aggregator()
    stack = [os.path.expanduser(p) for p in reversed(paths)]
    while stack:
        path = stack.pop()
        if os.path.islink(path):
            agg.skipped_symlinks += 1
            continue
        if os.path.isdir(path):
            try:
                entries = list(os.scandir(path))
            except OSError:
                agg.errors += 1
                continue
            for entry in entries:
                stack.append(entry.path)
            continue
        if not os.path.isfile(path):
            agg.skipped_other += 1
            continue
        process_file(path, agg)
    return agg


def print_report(agg):
    files_line = " ".join("%s=%d" % (c, agg.files_by_class.get(c, 0)) for c in FILE_CLASSES)
    findings_line = " ".join(
        "%s=%d" % (c, agg.findings_by_class.get(c, 0)) for c in FILE_CLASSES
    )
    print("files_scanned=%d" % agg.files)
    print("archives=%d" % agg.archives)
    print("errors=%d" % agg.errors)
    print("skipped_symlinks=%d" % agg.skipped_symlinks)
    print("skipped_other=%d" % agg.skipped_other)
    print("bytes_scanned=%d" % agg.bytes_scanned)
    print("files_by_class %s" % files_line)
    print("literal_kcp_prefix=%d" % agg.literal_kcp_prefix)
    print("bearer_prefix=%d" % agg.bearer_prefix)
    print("findings_total=%d" % agg.total_findings())
    for cls in FINDING_CLASSES:
        print("finding_%s=%d" % (cls, agg.findings.get(cls, 0)))
    print("findings_by_file_class %s" % findings_line)
    verdict = "FAIL" if (agg.total_findings() > 0 or agg.errors > 0) else "PASS"
    print("verdict=%s" % verdict)


def scan_one(data):
    agg = Aggregator()
    agg.files = 1
    agg.files_by_class["text"] += 1
    scan_bytes(data, agg, "text")
    return agg


def self_test():
    def check(condition, index):
        if not condition:
            raise AssertionError("self-test failed case %d" % index)

    groups = ["2345", "6789", "ABCD", "EFGH", "JKLM", "NPQR", "STUV", "WXYZ"]
    token_text = "Ab3_" + "xK9pQ2" + "mZ8wR5" + "tY7nB4" + "vC6sD3" + "fG1hJ2"
    grouped = ("KCP-" + "-".join(groups)).encode()
    positives = [
        (grouped, "permanent_pairing_code"),
        (("KCP" + "".join(groups)).encode(), "compact_permanent_pairing_code"),
        (grouped.lower(), "permanent_pairing_code"),
        (("KCP " + " ".join(groups)).encode(), "permanent_pairing_code"),
        (("AUTO-" + "23456789ABCD").encode(), "mcp_approval_code"),
        (("Bearer " + token_text).encode(), "bearer_token"),
        (('"Authorization": "Bearer ' + token_text + '"').encode(), "authorization_header"),
        (("Authorization: Basic " + token_text).encode(), "authorization_header"),
        (("kcode_mcp_" + "Ab3xK9pQ2mZ8wR5tY7nB4vC6sD3fG8hJ2kL5pQ7r").encode(), "kcode_mcp_token"),
        (
            ".".join([
                "eyJhbGciOiJIUzI1NiJ9",
                "eyJzdWIiOiIxMjM0NTY3ODkwIn0",
                "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c",
            ]).encode(),
            "jwt_token",
        ),
        (('{"access_token": "' + token_text + '"}').encode(), "secret_assignment"),
        (('{"token_type": "Bearer", "access_token": "' + token_text + '"}').encode(), "secret_assignment"),
        (("KCODE_DEV_AUTH_TOKEN=" + token_text).encode(), "secret_assignment"),
        (("/pair#token=" + "23456789ABCD").encode(), "credential_url_parameter"),
        (("pairing code: " + "23456789ABCD").encode(), "labeled_pairing_code"),
    ]
    for index, (data, cls) in enumerate(positives, 1):
        agg = scan_one(data)
        check(agg.findings.get(cls, 0) == 1, index)
        check(agg.total_findings() == 1, 100 + index)

    agg = scan_one(grouped)
    check(agg.literal_kcp_prefix == 1, 201)
    agg = scan_one(("KCP" + "".join(groups)).encode())
    check(agg.literal_kcp_prefix == 0, 202)
    agg = scan_one(b'"token_type": "Bearer"')
    check(agg.bearer_prefix == 1 and agg.total_findings() == 0, 203)

    benign = [
        b'"token_type": "Bearer"',
        (("Bearer " + "$" + "{token" + "}").encode()),
        (('"Authorization": "Bearer ' + "${NAME}" + '"').encode()),
        (("KCP-" + "XXXX-" * 7 + "XXXX").encode()),
        b"KCP-1234-5678",
        b"Bearer authentication is used for tokens",
        b"token: string",
        b"authorization: bearerToken",
        b"token: accessToken",
        (("format!(Bearer " + "{token" + "})").encode()),
        (('{"prefix": "KCP", "body": "' + "".join(groups) + '"}').encode()),
        (("KCODE_DEV_AUTH_TOKEN=" + "$" + "{NAME" + "}").encode()),
        b"KCODE_DEV_AUTH_TOKEN=",
        b"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
        (("Bearer " + "[redacted]").encode()),
        (("/pair#token=" + "<token" + ">").encode()),
        b'{"token_type": "Bearer", "access_token": "short1"}',
        b'{"_tag": "Bearer", "token": "short"}',
        b"Authorization: Bearer",
        b"The bearer instrument clause applies",
    ]
    for offset, data in enumerate(benign):
        agg = scan_one(data)
        check(agg.total_findings() == 0, 300 + offset)

    inner_buffer = io.BytesIO()
    with zipfile.ZipFile(inner_buffer, "w") as inner:
        inner.writestr("inner.txt", grouped)
    outer_buffer = io.BytesIO()
    with zipfile.ZipFile(outer_buffer, "w") as outer:
        outer.writestr("inner.zip", inner_buffer.getvalue())
        outer.writestr("note.txt", b"plain note\n")
        link_info = zipfile.ZipInfo("link.txt")
        link_info.external_attr = 0o120777 << 16
        outer.writestr(link_info, grouped)
    agg = Aggregator()
    scan_zip_data(outer_buffer.getvalue(), agg, 1)
    check(agg.archives == 2, 401)
    check(agg.files == 2, 402)
    check(agg.skipped_symlinks == 1, 403)
    check(agg.findings.get("permanent_pairing_code", 0) == 1, 404)
    check(agg.total_findings() == 1, 405)

    with tempfile.TemporaryDirectory() as tmp:
        with open(os.path.join(tmp, "a.txt"), "wb") as handle:
            handle.write(grouped)
        with open(os.path.join(tmp, "b.log"), "wb") as handle:
            handle.write(b"plain log line\n")
        subdir = os.path.join(tmp, "sub")
        os.mkdir(subdir)
        with open(os.path.join(subdir, "c.json"), "wb") as handle:
            handle.write(b'{"ok": true}\n')
        try:
            os.symlink(os.path.join(tmp, "a.txt"), os.path.join(tmp, "link.txt"))
            linked = True
        except OSError:
            linked = False
        agg = collect_paths([tmp])
        check(agg.files == 3, 501)
        check(agg.findings.get("permanent_pairing_code", 0) == 1, 502)
        if linked:
            check(agg.skipped_symlinks == 1, 503)


USAGE = (
    "usage: python3 audit/secrets.py <path> [path ...]",
    "       python3 audit/secrets.py --self-test",
    "exit codes: 0 clean, 1 findings or unreadable units, 2 invalid input",
)


def main(argv):
    selftest = False
    help_requested = False
    paths = []
    for arg in argv:
        if arg == "--self-test":
            selftest = True
        elif arg in ("-h", "--help"):
            help_requested = True
        elif arg.startswith("-") and arg != "-":
            print("error=unknown_option", file=sys.stderr)
            return 2
        else:
            paths.append(arg)
    if help_requested and not paths and not selftest:
        for line in USAGE:
            print(line)
        return 0
    if selftest:
        if paths:
            print("error=invalid_input", file=sys.stderr)
            return 2
        self_test()
        print("self-test OK")
        return 0
    if not paths:
        for line in USAGE:
            print(line, file=sys.stderr)
        return 2
    missing = 0
    for path in paths:
        expanded = os.path.expanduser(path)
        if os.path.islink(expanded):
            continue
        if not os.path.lexists(expanded):
            missing += 1
    if missing:
        print("errors=%d" % missing, file=sys.stderr)
        print("verdict=FAIL", file=sys.stderr)
        return 2
    agg = collect_paths(paths)
    print_report(agg)
    return 1 if (agg.total_findings() > 0 or agg.errors > 0) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
