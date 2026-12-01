"""MkDocs build hook: extract Git/Gitea version history, pre-rendered HTML, and historical image assets."""

from __future__ import annotations

import copy
import hashlib
import json
import logging
import os
import posixpath
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import markdown

log = logging.getLogger("mkdocs.hooks.version_history")

HEADING_RE = re.compile(r"^\s*#\s+(.+?)\s*$", re.MULTILINE)
LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
IMG_SRC_RE = re.compile(r'(<img\b[^>]*?\bsrc=")([^"]+)(")', re.IGNORECASE)
IMAGE_EXTS = {".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp"}
MAX_ASSET_BYTES = 1024 * 1024  # 1 MiB per image asset


def _run_git(args: list[str], cwd: Path) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["LC_ALL"] = "C.UTF-8"
    return subprocess.run(
        ["git", "-c", "core.quotepath=false", *args],
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        check=False,
    )


def _run_git_bytes(args: list[str], cwd: Path) -> subprocess.CompletedProcess[bytes]:
    env = dict(os.environ)
    env["LC_ALL"] = "C.UTF-8"
    return subprocess.run(
        ["git", "-c", "core.quotepath=false", *args],
        cwd=str(cwd),
        capture_output=True,
        env=env,
        check=False,
    )


def _find_repo_root(start_dir: Path) -> Path | None:
    res = _run_git(["rev-parse", "--show-toplevel"], start_dir)
    if res.returncode != 0:
        return None
    root = res.stdout.strip()
    return Path(root) if root else None


def _get_tags_by_commit(repo_root: Path) -> dict[str, list[str]]:
    """Map commit SHA -> list of tag names (supporting both lightweight and annotated tags)."""
    res = _run_git(["show-ref", "--tags", "-d"], repo_root)
    if res.returncode != 0 or not res.stdout.strip():
        return {}

    tag_to_sha: dict[str, str] = {}
    for line in res.stdout.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2:
            continue
        sha, ref = parts
        if not ref.startswith("refs/tags/"):
            continue
        tag_name = ref[len("refs/tags/") :]
        if tag_name.endswith("^{}"):
            tag_to_sha[tag_name[:-3]] = sha
        else:
            tag_to_sha.setdefault(tag_name, sha)

    commit_tags: dict[str, list[str]] = {}
    for tag_name, sha in tag_to_sha.items():
        commit_tags.setdefault(sha, []).append(tag_name)

    for tags in commit_tags.values():
        tags.sort(reverse=True)
    return commit_tags


def _get_commits(
    repo_root: Path,
    docs_rel: str,
    max_commits: int,
    tags_by_commit: dict[str, list[str]],
) -> list[dict[str, Any]]:
    """Collect commits touching docs/ plus any tagged commits."""
    fmt = "%H%x1f%h%x1f%aI%x1f%an%x1f%s"

    res_docs = _run_git(["log", f"-n{max_commits}", f"--format={fmt}", "--", docs_rel], repo_root)
    seen: set[str] = set()
    commits: list[dict[str, Any]] = []

    def _parse_lines(stdout: str) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        for line in stdout.splitlines():
            parts = line.split("\x1f")
            if len(parts) != 5:
                continue
            sha, short_sha, date_iso, author, subject = parts
            items.append(
                {
                    "sha": sha,
                    "short_sha": short_sha,
                    "date": date_iso,
                    "author": author,
                    "subject": subject,
                    "tags": tags_by_commit.get(sha, []),
                }
            )
        return items

    if res_docs.returncode == 0:
        for c in _parse_lines(res_docs.stdout):
            if c["sha"] not in seen:
                seen.add(c["sha"])
                commits.append(c)

    for tag_sha in tags_by_commit:
        if tag_sha in seen:
            continue
        res_one = _run_git(["show", "-s", f"--format={fmt}", tag_sha], repo_root)
        if res_one.returncode == 0:
            for c in _parse_lines(res_one.stdout):
                if c["sha"] not in seen:
                    seen.add(c["sha"])
                    commits.append(c)

    commits.sort(key=lambda item: item["date"], reverse=True)
    return commits[:max_commits]


def _list_commit_docs_entries(
    repo_root: Path,
    sha: str,
    docs_rel: str,
    exclude_pages: set[str],
) -> tuple[dict[str, str], dict[str, str]]:
    """Return ({md_rel_path: blob_sha}, {img_rel_path: blob_sha}) under docs_rel at commit sha."""
    res = _run_git(["ls-tree", "-r", sha, "--", docs_rel], repo_root)
    if res.returncode != 0:
        return {}, {}

    prefix = docs_rel.rstrip("/") + "/" if docs_rel and docs_rel != "." else ""
    md_files: dict[str, str] = {}
    img_files: dict[str, str] = {}

    for line in res.stdout.splitlines():
        if "\t" not in line:
            continue
        meta, full_path = line.split("\t", 1)
        meta_parts = meta.split()
        if len(meta_parts) < 3 or meta_parts[1] != "blob":
            continue
        blob_sha = meta_parts[2]
        rel_path = full_path[len(prefix) :] if prefix and full_path.startswith(prefix) else full_path
        ext = Path(rel_path).suffix.lower()
        if ext == ".md":
            if rel_path not in exclude_pages:
                md_files[rel_path] = blob_sha
        elif ext in IMAGE_EXTS:
            img_files[rel_path] = blob_sha

    return md_files, img_files


def _read_git_blob_text(repo_root: Path, blob_sha: str) -> str:
    res = _run_git(["cat-file", "-p", blob_sha], repo_root)
    if res.returncode != 0:
        return ""
    return res.stdout


def _read_git_blob_bytes(repo_root: Path, blob_sha: str) -> bytes:
    res = _run_git_bytes(["cat-file", "blob", blob_sha], repo_root)
    if res.returncode != 0:
        return b""
    return res.stdout


def _extract_title(md_text: str, fallback_path: str) -> str:
    match = HEADING_RE.search(md_text)
    if match:
        title = match.group(1).strip()
        title = LINK_RE.sub(r"\1", title)
        title = title.replace("`", "").replace("**", "").replace("*", "")
        return title.strip()
    return Path(fallback_path).stem


def _doc_path_to_url_path(doc_path: str) -> str:
    if doc_path == "index.md":
        return ""
    if doc_path.endswith("/index.md"):
        return doc_path[: -len("index.md")]
    if doc_path.endswith(".md"):
        return doc_path[:-3] + "/"
    return doc_path


def _build_markdown_renderer(config: dict[str, Any]) -> markdown.Markdown:
    """Create a Python-Markdown instance mirroring mkdocs.yml without mutating MkDocs config."""
    raw_extensions = list(config.get("markdown_extensions") or [])
    raw_configs = config.get("mdx_configs") or {}

    extensions: list[Any] = []
    ext_configs: dict[str, Any] = {}

    for ext in raw_extensions:
        if isinstance(ext, str) and ext.startswith("mkdocs."):
            continue
        extensions.append(ext)

    for key, val in raw_configs.items():
        if isinstance(val, dict):
            ext_configs[key] = copy.deepcopy(val)
        else:
            ext_configs[key] = val

    toc_cfg = dict(ext_configs.get("toc") or {})
    toc_cfg["permalink"] = False
    ext_configs["toc"] = toc_cfg

    if "pymdownx.highlight" in ext_configs and isinstance(ext_configs["pymdownx.highlight"], dict):
        ext_configs["pymdownx.highlight"]["anchor_linenums"] = False

    try:
        return markdown.Markdown(extensions=extensions, extension_configs=ext_configs)
    except Exception as exc:  # pragma: no cover - defensive fallback
        log.warning("version_history: fallback Markdown renderer (%s)", exc)
        return markdown.Markdown(extensions=["admonition", "tables", "fenced_code", "footnotes"])


def _render_md(renderer: markdown.Markdown, md_text: str) -> str:
    renderer.reset()
    try:
        return renderer.convert(md_text)
    except Exception as exc:  # pragma: no cover - defensive fallback
        log.warning("version_history: failed to render markdown (%s)", exc)
        escaped = md_text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        return f"<pre>{escaped}</pre>"


def _rewrite_html_images(
    html: str,
    page_rel_path: str,
    commit_assets: dict[str, str],
) -> tuple[str, list[str]]:
    """Rewrite local <img src> references to versioned asset blob names and return referenced asset IDs."""
    page_dir = posixpath.dirname(page_rel_path)
    referenced: list[str] = []

    def _replace(match: re.Match[str]) -> str:
        prefix, src, suffix = match.group(1), match.group(2), match.group(3)
        if src.startswith(("http://", "https://", "data:", "//", "/")):
            return match.group(0)
        clean_src = src.split("#", 1)[0].split("?", 1)[0]
        resolved = posixpath.normpath(posixpath.join(page_dir, clean_src)) if page_dir else posixpath.normpath(clean_src)
        asset_file = commit_assets.get(resolved)
        if not asset_file:
            return match.group(0)
        referenced.append(asset_file)
        return f'{prefix}{src}{suffix} data-vdiff-asset="{asset_file}"'

    rewritten = IMG_SRC_RE.sub(_replace, html)
    return rewritten, referenced


def _git_blob_sha(raw_bytes: bytes) -> str:
    header = f"blob {len(raw_bytes)}\0".encode("ascii")
    return hashlib.sha1(header + raw_bytes).hexdigest()


def _collect_working_tree(
    docs_dir: Path,
    exclude_pages: set[str],
) -> tuple[dict[str, str], dict[str, str], dict[str, tuple[str, bytes]]]:
    """Read current docs/*.md and image files from working tree."""
    md_files: dict[str, str] = {}
    md_contents: dict[str, str] = {}
    img_files: dict[str, tuple[str, bytes]] = {}

    for f in sorted(docs_dir.rglob("*")):
        if not f.is_file():
            continue
        rel_path = f.relative_to(docs_dir).as_posix()
        ext = f.suffix.lower()
        if ext == ".md":
            if rel_path in exclude_pages:
                continue
            text = f.read_text(encoding="utf-8", errors="replace")
            blob_sha = _git_blob_sha(text.encode("utf-8"))
            md_files[rel_path] = blob_sha
            md_contents[blob_sha] = text
        elif ext in IMAGE_EXTS:
            raw = f.read_bytes()
            if len(raw) <= MAX_ASSET_BYTES:
                img_files[rel_path] = (_git_blob_sha(raw), raw)

    return md_files, md_contents, img_files


def _detect_gitea_repo_url(config: dict[str, Any], repo_root: Path | None) -> str:
    extra_cfg = (config.get("extra") or {}).get("version_diff") or {}
    explicit = (extra_cfg.get("gitea_repo_url") or "").strip().rstrip("/")
    if explicit:
        return explicit

    repo_url = (config.get("repo_url") or "").strip().rstrip("/")
    if repo_url:
        return repo_url

    if repo_root is not None:
        res = _run_git(["remote", "get-url", "origin"], repo_root)
        if res.returncode == 0:
            remote = res.stdout.strip()
            if remote.startswith("http://") or remote.startswith("https://"):
                if remote.endswith(".git"):
                    remote = remote[:-4]
                return remote.rstrip("/")
    return ""


def on_post_build(config: dict[str, Any], **kwargs: Any) -> None:
    """Generate site/assets/version-history.json and historical image blobs after MkDocs builds."""
    docs_dir = Path(config["docs_dir"]).resolve()
    site_dir = Path(config["site_dir"]).resolve()
    extra_cfg = (config.get("extra") or {}).get("version_diff") or {}

    max_commits = int(extra_cfg.get("max_commits", 50))
    include_working_tree = bool(extra_cfg.get("include_working_tree", True))
    exclude_pages = set(extra_cfg.get("exclude_pages") or ["version-diff.md"])

    repo_root = _find_repo_root(docs_dir)
    renderer = _build_markdown_renderer(config)

    asset_out_dir = site_dir / "assets" / "version-blobs"
    written_assets: set[str] = set()

    def _ensure_asset_written(blob_sha: str, ext: str, raw_bytes_fn) -> str | None:
        filename = f"{blob_sha[:16]}{ext}"
        if filename in written_assets:
            return filename
        raw = raw_bytes_fn()
        if not raw or len(raw) > MAX_ASSET_BYTES:
            return None
        asset_out_dir.mkdir(parents=True, exist_ok=True)
        (asset_out_dir / filename).write_bytes(raw)
        written_assets.add(filename)
        return filename

    versions: list[dict[str, Any]] = []
    blobs: dict[str, dict[str, str]] = {}
    md_text_cache: dict[str, str] = {}
    md_html_raw_cache: dict[str, str] = {}
    page_titles: dict[str, str] = {}

    def _build_page_blob(md_key: str, md_text: str, rel_path: str, commit_assets: dict[str, str]) -> str:
        if md_key not in md_html_raw_cache:
            md_html_raw_cache[md_key] = _render_md(renderer, md_text)
        raw_html = md_html_raw_cache[md_key]
        rewritten_html, ref_assets = _rewrite_html_images(raw_html, rel_path, commit_assets)

        if ref_assets:
            asset_sig = hashlib.sha1(",".join(ref_assets).encode("ascii")).hexdigest()[:10]
            blob_key = f"{md_key[:16]}-a{asset_sig}"
        else:
            blob_key = md_key

        if blob_key not in blobs:
            blobs[blob_key] = {
                "markdown": md_text,
                "html": rewritten_html,
            }
        return blob_key

    if repo_root is not None:
        try:
            docs_rel = docs_dir.relative_to(repo_root).as_posix()
        except ValueError:
            docs_rel = "docs"

        tags_by_commit = _get_tags_by_commit(repo_root)
        commits = _get_commits(repo_root, docs_rel, max_commits, tags_by_commit)

        for commit in commits:
            commit_mds, commit_imgs = _list_commit_docs_entries(repo_root, commit["sha"], docs_rel, exclude_pages)
            if not commit_mds and not commit["tags"]:
                continue

            commit_assets: dict[str, str] = {}
            for img_rel, img_sha in commit_imgs.items():
                ext = Path(img_rel).suffix.lower()
                fname = _ensure_asset_written(
                    img_sha,
                    ext,
                    lambda s=img_sha: _read_git_blob_bytes(repo_root, s),
                )
                if fname:
                    commit_assets[img_rel] = fname

            resolved_files: dict[str, str] = {}
            for rel_path, md_sha in commit_mds.items():
                if md_sha not in md_text_cache:
                    md_text_cache[md_sha] = _read_git_blob_text(repo_root, md_sha)
                md_text = md_text_cache[md_sha]
                blob_key = _build_page_blob(md_sha, md_text, rel_path, commit_assets)
                resolved_files[rel_path] = blob_key
                if rel_path not in page_titles:
                    page_titles[rel_path] = _extract_title(md_text, rel_path)

            versions.append(
                {
                    "sha": commit["sha"],
                    "short_sha": commit["short_sha"],
                    "date": commit["date"],
                    "author": commit["author"],
                    "subject": commit["subject"],
                    "tags": commit["tags"],
                    "is_working_tree": False,
                    "files": resolved_files,
                    "assets": commit_assets,
                }
            )

    if include_working_tree and docs_dir.exists():
        wt_mds, wt_md_contents, wt_imgs = _collect_working_tree(docs_dir, exclude_pages)
        head_ver = versions[0] if versions else None
        head_files = head_ver["files"] if head_ver else {}
        head_assets = head_ver.get("assets", {}) if head_ver else {}

        wt_assets: dict[str, str] = {}
        for img_rel, (img_sha, raw_bytes) in wt_imgs.items():
            ext = Path(img_rel).suffix.lower()
            fname = _ensure_asset_written(img_sha, ext, lambda b=raw_bytes: b)
            if fname:
                wt_assets[img_rel] = fname

        def _norm(s: str) -> str:
            return s.replace("\r\n", "\n")

        has_diff = set(wt_mds.keys()) != set(head_files.keys()) or wt_assets != head_assets
        if not has_diff:
            for path, wt_sha in wt_mds.items():
                head_key = head_files.get(path)
                if not head_key or head_key not in blobs:
                    has_diff = True
                    break
                if _norm(wt_md_contents[wt_sha]) != _norm(blobs[head_key]["markdown"]):
                    has_diff = True
                    break

        if has_diff or not versions:
            wt_resolved_files: dict[str, str] = {}
            for rel_path, wt_sha in wt_mds.items():
                wt_md = wt_md_contents[wt_sha]
                blob_key = _build_page_blob(f"wt-{wt_sha[:16]}", wt_md, rel_path, wt_assets)
                head_key = head_files.get(rel_path)
                if (
                    head_key
                    and head_key in blobs
                    and _norm(blobs[blob_key]["markdown"]) == _norm(blobs[head_key]["markdown"])
                    and blobs[blob_key]["html"] == blobs[head_key]["html"]
                ):
                    wt_resolved_files[rel_path] = head_key
                else:
                    wt_resolved_files[rel_path] = blob_key
                page_titles[rel_path] = _extract_title(wt_md, rel_path)

            versions.insert(
                0,
                {
                    "sha": "WORKING_TREE",
                    "short_sha": "WORKING",
                    "date": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
                    "author": "ローカル作業中",
                    "subject": "未コミットの変更（作業ツリー）",
                    "tags": ["作業中"],
                    "is_working_tree": True,
                    "files": wt_resolved_files,
                    "assets": wt_assets,
                },
            )

    pages = [
        {
            "path": path,
            "title": page_titles.get(path, Path(path).stem),
            "url_path": _doc_path_to_url_path(path),
        }
        for path in sorted(page_titles.keys(), key=lambda p: (p != "index.md", p))
    ]

    url_to_doc = {p["url_path"]: p["path"] for p in pages}

    payload = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "gitea_repo_url": _detect_gitea_repo_url(config, repo_root),
        "gitea_configured": bool(((config.get("extra") or {}).get("version_diff") or {}).get("gitea_repo_url")),
        "versions": versions,
        "pages": pages,
        "url_to_doc": url_to_doc,
        "blobs": blobs,
    }

    out_path = site_dir / "assets" / "version-history.json"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    log.info(
        "version_history: generated %s (%d versions, %d pages, %d blobs, %d assets)",
        out_path.name,
        len(versions),
        len(pages),
        len(blobs),
        len(written_assets),
    )
