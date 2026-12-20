"""Local HTTP API used by the in-browser WYSIWYG editor.

The server binds to 127.0.0.1 only and every API request must carry the
per-process random token that is embedded in the pages rendered by
``mkdocs serve``.  It is started once per process and survives MkDocs
rebuilds (hook modules are re-imported on every rebuild, this module is not).
"""

from __future__ import annotations

import base64
import copy
import hashlib
import json
import logging
import os
import posixpath
import re
import secrets
import subprocess
import threading
import time
import unicodedata
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

log = logging.getLogger("mkdocs.hooks.wysiwyg_editor")

STATIC_DIR = Path(__file__).resolve().parent / "static"
STATIC_TYPES = {".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8"}
UPLOAD_TOKEN_RE = re.compile(r"mde-upload:([A-Za-z0-9_-]+)")
ALLOWED_IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp"}
MAX_BODY = 50 * 1024 * 1024
LOCAL_ORIGIN_RE = re.compile(r"^https?://(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$")


class EditorState:
    """Process-wide state shared between hook invocations and the HTTP server."""

    def __init__(self) -> None:
        self.command: str | None = None
        self.token = secrets.token_urlsafe(24)
        self.config: Any = None
        self.options: dict[str, Any] = {}
        self.server: ThreadingHTTPServer | None = None
        self.port: int | None = None
        self.lock = threading.Lock()

    # ------------------------------------------------------------------ config
    @property
    def docs_dir(self) -> Path:
        return Path(self.config["docs_dir"]).resolve()

    @property
    def config_dir(self) -> Path:
        return Path(self.config["config_file_path"]).resolve().parent

    @property
    def image_dir(self) -> str:
        return str(self.options.get("image_dir", "images")).strip("/") or "images"

    # ------------------------------------------------------------------ server
    def ensure_server(self) -> int:
        with self.lock:
            if self.server is not None:
                return self.port  # type: ignore[return-value]
            host = "127.0.0.1"
            port = int(self.options.get("port", 0) or 0)
            try:
                server = ThreadingHTTPServer((host, port), _make_handler(self))
            except OSError:
                log.warning("WYSIWYG editor: port %s is busy, using a random port", port)
                server = ThreadingHTTPServer((host, 0), _make_handler(self))
            server.daemon_threads = True
            self.server = server
            self.port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, name="mde-api", daemon=True)
            thread.start()
            log.info("WYSIWYG editor API listening on http://%s:%s", host, self.port)
            return self.port

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"


STATE = EditorState()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# ---------------------------------------------------------------------- helpers
def resolve_doc(state: EditorState, src_uri: str) -> Path:
    rel = unicodedata.normalize("NFC", str(src_uri).replace("\\", "/")).lstrip("/")
    path = (state.docs_dir / rel).resolve()
    if state.docs_dir not in path.parents or path.suffix.lower() not in {".md", ".markdown"}:
        raise ApiError(400, f"不正なパスです: {src_uri}")
    if not path.is_file():
        raise ApiError(404, f"ファイルが見つかりません: {src_uri}")
    return path


def _safe_filename(name: str) -> str:
    name = unicodedata.normalize("NFC", Path(str(name)).name)
    stem, ext = os.path.splitext(name)
    ext = ext.lower()
    if ext not in ALLOWED_IMAGE_EXTS:
        raise ApiError(400, f"対応していない画像形式です: {name}")
    stem = re.sub(r"[\\/:*?\"<>|\s]+", "-", stem).strip("-.") or "image"
    return stem[:80] + ext


def _store_upload(state: EditorState, name: str, data: bytes) -> Path:
    target_dir = (state.docs_dir / state.image_dir).resolve()
    if state.docs_dir not in target_dir.parents and target_dir != state.docs_dir:
        raise ApiError(400, "image_dir は docs_dir 内である必要があります")
    target_dir.mkdir(parents=True, exist_ok=True)
    filename = _safe_filename(name)
    stem, ext = os.path.splitext(filename)
    candidate = target_dir / filename
    n = 1
    while candidate.exists():
        if candidate.read_bytes() == data:
            return candidate
        candidate = target_dir / f"{stem}-{n}{ext}"
        n += 1
    candidate.write_bytes(data)
    return candidate


def _rel_from_doc(doc: Path, target: Path) -> str:
    return posixpath.relpath(target.as_posix(), doc.parent.as_posix())


def _write_text_preserving(path: Path, text_lf: str, original: bytes) -> bytes:
    bom = original.startswith(b"\xef\xbb\xbf")
    crlf = b"\r\n" in original
    text = text_lf.replace("\r\n", "\n")
    if crlf:
        text = text.replace("\n", "\r\n")
    data = (b"\xef\xbb\xbf" if bom else b"") + text.encode("utf-8")
    tmp = path.with_name(f".{path.name}.mde-tmp")
    tmp.write_bytes(data)
    last_exc: PermissionError | None = None
    for attempt in range(3):
        try:
            os.replace(tmp, path)
            return data
        except PermissionError as exc:
            last_exc = exc
            if attempt < 2:
                time.sleep(0.05)
    try:
        tmp.unlink(missing_ok=True)
    except OSError:
        pass
    raise last_exc  # type: ignore[misc]


def _git(state: EditorState, args: list[str]) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ, LC_ALL="C.UTF-8", GIT_TERMINAL_PROMPT="0")
    return subprocess.run(
        ["git", "-c", "core.quotepath=false", *args],
        cwd=state.config_dir,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=60,
        check=False,
    )


def _repo_root(state: EditorState) -> Path:
    res = _git(state, ["rev-parse", "--show-toplevel"])
    if res.returncode != 0:
        raise ApiError(400, "Git リポジトリではありません")
    return Path(res.stdout.strip()).resolve()


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


# ---------------------------------------------------------------------- API ops
def _build_markdown_renderer(cfg: dict[str, Any]) -> Any:
    """Create a Python-Markdown instance mirroring mkdocs.yml without mutating MkDocs config."""
    import markdown

    raw_extensions = list(cfg.get("markdown_extensions") or [])
    raw_configs = cfg.get("mdx_configs") or {}

    extensions: list[Any] = []
    ext_configs: dict[str, Any] = {}

    for ext in raw_extensions:
        if isinstance(ext, str) and ext.startswith("mkdocs."):
            continue
        extensions.append(ext)

    ext_names = {e for e in extensions if isinstance(e, str)}
    if "tables" not in ext_names and "markdown.extensions.tables" not in ext_names:
        extensions.append("tables")
    if not ({"fenced_code", "markdown.extensions.fenced_code", "pymdownx.superfences"} & ext_names):
        extensions.append("fenced_code")

    for key, val in raw_configs.items():
        if isinstance(val, dict):
            try:
                ext_configs[key] = copy.deepcopy(val)
            except Exception:
                ext_configs[key] = dict(val)
        else:
            ext_configs[key] = val

    for toc_key in ("toc", "markdown.extensions.toc"):
        if toc_key in ext_configs or toc_key == "toc":
            toc_cfg = dict(ext_configs.get(toc_key) or {})
            toc_cfg["permalink"] = False
            ext_configs[toc_key] = toc_cfg

    try:
        return markdown.Markdown(extensions=extensions, extension_configs=ext_configs)
    except Exception as exc:  # pragma: no cover - defensive fallback
        log.warning("WYSIWYG editor: full Markdown init failed (%s); probing extensions", exc)
        working_exts: list[Any] = []
        for ext in extensions:
            try:
                single_cfg = {ext: ext_configs[ext]} if isinstance(ext, str) and ext in ext_configs else {}
                markdown.Markdown(extensions=[ext], extension_configs=single_cfg)
                working_exts.append(ext)
            except Exception as ext_exc:
                log.warning("WYSIWYG editor: skipping extension %r (%s)", ext, ext_exc)
        if working_exts:
            working_cfgs = {k: v for k, v in ext_configs.items() if k in working_exts}
            try:
                return markdown.Markdown(extensions=working_exts, extension_configs=working_cfgs)
            except Exception:
                pass
        return markdown.Markdown(extensions=["admonition", "tables", "fenced_code", "footnotes"])


def api_render(state: EditorState, body: dict) -> dict:
    md = _build_markdown_renderer(state.config)
    return {"html": md.convert(str(body.get("markdown", "")))}


def api_images(state: EditorState, body: dict) -> dict:
    doc: Path | None = None
    page_path = str(body.get("pagePath", "") or "").strip()
    if page_path:
        doc = resolve_doc(state, page_path)
    images: list[dict[str, Any]] = []
    docs_dir = state.docs_dir
    for root, dirs, files in os.walk(docs_dir):
        dirs[:] = sorted(d for d in dirs if not d.startswith("."))
        for name in sorted(files):
            if name.startswith("."):
                continue
            ext = os.path.splitext(name)[1].lower()
            if ext not in ALLOWED_IMAGE_EXTS:
                continue
            full = (Path(root) / name).resolve()
            if docs_dir not in full.parents:
                continue
            try:
                size = full.stat().st_size
            except OSError:
                continue
            doc_path = full.relative_to(docs_dir).as_posix()
            rel_path = _rel_from_doc(doc, full) if doc is not None else doc_path
            images.append(
                {
                    "docPath": doc_path,
                    "relPath": rel_path,
                    "name": name,
                    "size": size,
                }
            )
    images.sort(key=lambda item: item["docPath"])
    return {"imageDir": state.image_dir, "images": images}


def api_save(state: EditorState, body: dict) -> dict:
    path = resolve_doc(state, body.get("path", ""))
    original = path.read_bytes()
    if body.get("hash") and body["hash"] != sha256(original):
        raise ApiError(
            409,
            "ファイルが編集開始後に外部で変更されています。ページを再読み込みしてから編集し直してください。",
        )
    content = str(body.get("content", ""))
    written: list[str] = []
    uploads = {u["id"]: u for u in body.get("uploads", []) if isinstance(u, dict) and "id" in u}

    def replace_upload(m: re.Match[str]) -> str:
        up = uploads.get(m.group(1))
        if not up:
            return m.group(0)
        if "stored" not in up:
            raw = base64.b64decode(str(up.get("data", "")).split(",", 1)[-1])
            stored = _store_upload(state, up.get("name") or "image.png", raw)
            up["stored"] = stored
            written.append(stored.relative_to(state.docs_dir).as_posix())
        return _rel_from_doc(path, up["stored"])

    content = UPLOAD_TOKEN_RE.sub(replace_upload, content)
    data = _write_text_preserving(path, content, original)
    log.info("WYSIWYG editor: saved %s", path.relative_to(state.docs_dir).as_posix())
    return {
        "ok": True,
        "hash": sha256(data),
        "path": path.relative_to(state.docs_dir).as_posix(),
        "images": written,
    }


def api_git_status(state: EditorState, body: dict) -> dict:
    root = _repo_root(state)
    branch = _git(state, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
    res = _git(state, ["status", "--porcelain=v1", "-uall", "--", str(state.docs_dir)])
    if res.returncode != 0:
        raise ApiError(500, res.stderr.strip() or "git status に失敗しました")
    files = []
    for line in res.stdout.splitlines():
        if len(line) < 4:
            continue
        rel = line[3:].strip().strip('"')
        if " -> " in rel:
            rel = rel.split(" -> ", 1)[1]
        files.append({"status": line[:2], "path": rel})
    docs_rel = state.docs_dir.relative_to(root).as_posix() if root in state.docs_dir.parents else ""
    current_repo_path = ""
    page_path = str(body.get("pagePath", "") or "").strip() if isinstance(body, dict) else ""
    if page_path:
        try:
            doc = resolve_doc(state, page_path)
            if root in doc.parents:
                current_repo_path = doc.relative_to(root).as_posix()
        except ApiError:
            pass
    return {"branch": branch, "files": files, "docsRel": docs_rel, "currentRepoPath": current_repo_path}


def api_git_commit(state: EditorState, body: dict) -> dict:
    root = _repo_root(state)
    message = str(body.get("message", "")).strip()
    if not message:
        raise ApiError(400, "コミットメッセージを入力してください")
    paths = []
    for p in body.get("paths", []):
        full = (root / str(p)).resolve()
        if root not in full.parents:
            raise ApiError(400, f"不正なパスです: {p}")
        paths.append(full.relative_to(root).as_posix())
    if not paths:
        raise ApiError(400, "コミットするファイルを選択してください")
    add = _git(state, ["add", "--", *paths])
    if add.returncode != 0:
        raise ApiError(500, add.stderr.strip())
    res = _git(state, ["commit", "-m", message, "--", *paths])
    if res.returncode != 0:
        raise ApiError(500, (res.stderr or res.stdout).strip())
    return {"ok": True, "output": res.stdout.strip()}


def api_check_urls(state: EditorState, body: dict) -> dict:
    results = {}
    for url in list(body.get("urls", []))[:100]:
        parsed = urlparse(str(url))
        if parsed.scheme not in {"http", "https"}:
            continue
        status: int | str
        try:
            req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "mkdocs-wysiwyg"})
            with urllib.request.urlopen(req, timeout=6) as resp:  # noqa: S310
                status = resp.status
        except urllib.error.HTTPError as exc:
            if exc.code in (403, 405):
                try:
                    req = urllib.request.Request(url, headers={"User-Agent": "mkdocs-wysiwyg"})
                    with urllib.request.urlopen(req, timeout=6) as resp:  # noqa: S310
                        status = resp.status
                except urllib.error.HTTPError as exc2:
                    status = exc2.code
                except Exception as exc2:  # pragma: no cover - network dependent
                    status = str(exc2)
            else:
                status = exc.code
        except Exception as exc:  # pragma: no cover - network dependent
            status = str(getattr(exc, "reason", exc))
        results[url] = status
    return {"results": results}


ROUTES = {
    "/api/render": api_render,
    "/api/images": api_images,
    "/api/save": api_save,
    "/api/git/status": api_git_status,
    "/api/git/commit": api_git_commit,
    "/api/check-urls": api_check_urls,
}


def _make_handler(state: EditorState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "mkdocs-wysiwyg/1.0"

        def log_message(self, fmt: str, *args: Any) -> None:  # silence default stderr logging
            log.debug("mde-api: " + fmt, *args)

        def _cors(self) -> None:
            origin = self.headers.get("Origin", "")
            if LOCAL_ORIGIN_RE.match(origin):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, X-MDE-Token")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

        def _json(self, status: int, payload: dict) -> None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._cors()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self) -> None:  # noqa: N802
            self.send_response(204)
            self._cors()
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            if path.startswith("/static/"):
                name = path[len("/static/") :]
                file = (STATIC_DIR / name).resolve()
                if STATIC_DIR in file.parents and file.is_file() and file.suffix in STATIC_TYPES:
                    data = file.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", STATIC_TYPES[file.suffix])
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Cache-Control", "no-cache")
                    self.end_headers()
                    self.wfile.write(data)
                    return
                self._json(404, {"error": "not found"})
                return
            if path == "/api/ping":
                self._json(200, {"ok": True})
                return
            self._json(404, {"error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            handler = ROUTES.get(path)
            if handler is None:
                self._json(404, {"error": "not found"})
                return
            if not secrets.compare_digest(self.headers.get("X-MDE-Token", ""), state.token):
                self._json(403, {"error": "トークンが一致しません。ページを再読み込みしてください。"})
                return
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY:
                self._json(413, {"error": "リクエストが大きすぎます"})
                return
            try:
                body = json.loads(self.rfile.read(length) or b"{}")
                if state.config is None:
                    raise ApiError(503, "MkDocs の設定が読み込まれていません")
                self._json(200, handler(state, body))
            except ApiError as exc:
                self._json(exc.status, {"error": exc.message})
            except Exception as exc:  # pragma: no cover - defensive
                log.exception("WYSIWYG editor API error")
                self._json(500, {"error": f"{type(exc).__name__}: {exc}"})

    return Handler
