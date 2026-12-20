"""MkDocs hook events for the WYSIWYG editor (active only during ``mkdocs serve``)."""

from __future__ import annotations

import html as html_lib
import json
import logging
import os
from pathlib import Path
from typing import Any

from .blocks import insert_markers, split_blocks
from .server import STATE, sha256

log = logging.getLogger("mkdocs.hooks.wysiwyg_editor")

DEFAULT_OPTIONS = {
    "enabled": True,
    "port": 0,
    "image_dir": "images",
    "git_commit": True,
    "external_link_check": True,
}


def _active() -> bool:
    if os.environ.get("MKDOCS_WYSIWYG", "").lower() in {"0", "false", "off", "no"}:
        return False
    if os.environ.get("MKDOCS_WYSIWYG", "").lower() in {"1", "true", "on", "yes"}:
        return True
    return STATE.command == "serve" and bool(STATE.options.get("enabled", True))


def on_startup(command: str, dirty: bool = False, **_: Any) -> None:
    STATE.command = command


def on_config(config: Any, **_: Any) -> Any:
    extra = config.get("extra") or {}
    STATE.options = {**DEFAULT_OPTIONS, **(extra.get("wysiwyg_editor") or {})}
    STATE.config = config
    if _active():
        STATE.ensure_server()
    return config


def on_page_markdown(markdown: str, page: Any, config: Any, files: Any, **_: Any) -> str:
    if not _active() or STATE.port is None:
        return markdown
    try:
        raw = Path(page.file.abs_src_path).read_bytes()
    except (OSError, TypeError):
        return markdown
    text = raw.decode("utf-8-sig", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    if not text.endswith(markdown):
        page._mde = {"error": "他のプラグインが Markdown を変更しているため、このページは編集できません。"}
        return markdown
    prefix = text[: len(text) - len(markdown)]
    lines = markdown.split("\n")
    first, blocks = split_blocks(lines)
    page._mde = {
        "path": page.file.src_uri,
        "absPath": Path(page.file.abs_src_path).resolve().as_posix(),
        "hash": sha256(raw),
        "prefix": prefix,
        "body": markdown,
        "lineOffset": prefix.count("\n"),
        "blocks": [b.to_dict() for b in blocks],
    }
    return insert_markers(lines, blocks)


def on_page_content(html: str, page: Any, config: Any, files: Any, **_: Any) -> str:
    data = getattr(page, "_mde", None)
    if not _active() or data is None:
        return html
    site_pages = {}
    for f in files.documentation_pages():
        site_pages[f.url] = f.src_uri
    payload = {
        **data,
        "token": STATE.token,
        "api": STATE.base_url,
        "pageUrl": page.url,
        "pages": site_pages,
        "useDirectoryUrls": bool(config["use_directory_urls"]),
        "imageDir": STATE.image_dir,
        "extensions": [e if isinstance(e, str) else type(e).__name__ for e in config["markdown_extensions"]],
        "options": {
            "gitCommit": bool(STATE.options.get("git_commit", True)),
            "externalLinkCheck": bool(STATE.options.get("external_link_check", True)),
        },
    }
    blob = json.dumps(payload, ensure_ascii=False).replace("<", "\\u003c")
    base = html_lib.escape(STATE.base_url)
    return (
        f'<link rel="stylesheet" href="{base}/static/editor.css">'
        f'<script type="application/json" id="mde-data">{blob}</script>'
        f'<div id="mde-root">{html}</div>'
        f'<script src="{base}/static/md-convert.js" defer></script>'
        f'<script src="{base}/static/diff.js" defer></script>'
        f'<script src="{base}/static/editor.js" defer></script>'
    )
