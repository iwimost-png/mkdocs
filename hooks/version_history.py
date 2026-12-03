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
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import markdown

try:
    from mkdocs.utils import meta as mkdocs_meta
except Exception:  # pragma: no cover - optional fallback outside MkDocs
    mkdocs_meta = None

log = logging.getLogger("mkdocs.hooks.version_history")

HEADING_RE = re.compile(r"^\s*#\s+(.+?)\s*$", re.MULTILINE)
LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
IMG_SRC_RE = re.compile(r"""(<img\b[^>]*?\bsrc=(["']))([^"']+)(\2)""", re.IGNORECASE)
FRONTMATTER_RE = re.compile(r"\A---[ \t]*\r?\n.*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|\Z)", re.DOTALL)
IMAGE_EXTS = {".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp"}
MAX_ASSET_BYTES = 1024 * 1024  # 1 MiB per image asset


def _tag_sort_key(tag: str) -> list[tuple[int, int | str]]:
    """Sort key ordering semantic versions naturally (e.g. v1.10.0 > v1.2.0)."""
    parts = re.split(r"(\d+)", tag)
    return [(0, int(p)) if p.isdigit() else (1, p) for p in parts if p]


def _norm_rel_path(path: str) -> str:
    norm = unicodedata.normalize("NFC", path.replace("\\", "/"))
    while norm.startswith("./"):
        norm = norm[2:]
    return norm.lstrip("/")


def _norm_text_lf(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _norm_svg_bytes(raw: bytes) -> bytes:
    return raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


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


def _run_git_bytes(
    args: list[str], cwd: Path, input_bytes: bytes | None = None
) -> subprocess.CompletedProcess[bytes]:
    env = dict(os.environ)
    env["LC_ALL"] = "C.UTF-8"
    return subprocess.run(
        ["git", "-c", "core.quotepath=false", *args],
        cwd=str(cwd),
        input=input_bytes,
        capture_output=True,
        env=env,
        check=False,
    )


def _find_repo_root(start_dir: Path) -> Path | None:
    res = _run_git(["rev-parse", "--show-toplevel"], start_dir)
    if res.returncode != 0:
        return None
    root = res.stdout.strip()
    return Path(root).resolve() if root else None


def _get_head_sha(repo_root: Path) -> str | None:
    res = _run_git(["rev-parse", "--verify", "HEAD"], repo_root)
    if res.returncode != 0:
        return None
    sha = res.stdout.strip()
    return sha or None


def _filter_gitignored(repo_root: Path, repo_rel_paths: list[str]) -> set[str]:
    """Return subset of repo-relative paths ignored by .gitignore."""
    if not repo_rel_paths:
        return set()
    payload = b"\0".join(p.encode("utf-8") for p in repo_rel_paths) + b"\0"
    res = _run_git_bytes(["check-ignore", "--stdin", "-z"], repo_root, input_bytes=payload)
    if res.returncode not in (0, 1) or not res.stdout:
        return set()
    ignored: set[str] = set()
    for raw_item in res.stdout.split(b"\0"):
        if raw_item:
            ignored.add(_norm_rel_path(raw_item.decode("utf-8", errors="replace")))
    return ignored


def _resolve_git_docs_rel(repo_root: Path, docs_dir: Path, head_sha: str | None) -> str:
    """Resolve docs_dir relative to repo_root, matching Git's exact tree casing on case-insensitive FS."""
    try:
        docs_rel = docs_dir.relative_to(repo_root).as_posix()
    except ValueError:
        docs_rel = "docs"
    if not head_sha or docs_rel in ("", "."):
        return docs_rel

    res = _run_git(["ls-tree", "-r", "--name-only", head_sha, "--", docs_rel], repo_root)
    if res.returncode == 0 and res.stdout.strip():
        return docs_rel

    # Case-insensitive fallback (e.g., Windows `Docs` vs Git tree `docs`)
    res_all = _run_git(["ls-tree", "-r", "-d", "--name-only", head_sha], repo_root)
    if res_all.returncode == 0:
        target_lower = docs_rel.rstrip("/").lower()
        for line in res_all.stdout.splitlines():
            cand = line.strip().rstrip("/")
            if cand.lower() == target_lower:
                return cand
    return docs_rel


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
        tags.sort(key=_tag_sort_key, reverse=True)
    return commit_tags


def _get_commits(
    repo_root: Path,
    docs_rel: str,
    max_commits: int,
    tags_by_commit: dict[str, list[str]],
    head_sha: str | None = None,
) -> list[dict[str, Any]]:
    """Collect commits touching docs/ plus tagged commits, ordered by UTC commit timestamp & Git log order."""
    fmt = "%H%x1f%h%x1f%aI%x1f%ct%x1f%an%x1f%s"

    res_docs = _run_git(["log", f"-n{max_commits}", f"--format={fmt}", "--", docs_rel], repo_root)
    seen: set[str] = set()
    commits: list[dict[str, Any]] = []

    def _parse_lines(stdout: str, base_rank: int) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        for idx, line in enumerate(stdout.splitlines()):
            parts = line.split("\x1f")
            if len(parts) != 6:
                continue
            sha, short_sha, date_iso, commit_ts_str, author, subject = parts
            try:
                commit_ts = int(commit_ts_str)
            except ValueError:
                commit_ts = 0
            items.append(
                {
                    "sha": sha,
                    "short_sha": short_sha,
                    "date": date_iso,
                    "author": author,
                    "subject": subject,
                    "tags": tags_by_commit.get(sha, []),
                    "_ts": commit_ts,
                    "_rank": base_rank + idx,
                }
            )
        return items

    if res_docs.returncode == 0:
        for c in _parse_lines(res_docs.stdout, 0):
            if c["sha"] not in seen:
                seen.add(c["sha"])
                commits.append(c)

    # Ensure HEAD is inspected when it was pruned by path-limited merge simplification
    if head_sha and head_sha not in seen:
        res_head = _run_git(["show", "-s", f"--format={fmt}", head_sha], repo_root)
        if res_head.returncode == 0:
            head_items = _parse_lines(res_head.stdout, -1)
            if head_items:
                head_mds, head_imgs = _list_commit_docs_entries(repo_root, head_sha, docs_rel, set())
                first_mds, first_imgs = (
                    _list_commit_docs_entries(repo_root, commits[0]["sha"], docs_rel, set())
                    if commits
                    else ({}, {})
                )
                if head_mds != first_mds or head_imgs != first_imgs or not commits:
                    seen.add(head_sha)
                    commits.insert(0, head_items[0])

    extra_tagged: list[dict[str, Any]] = []
    tag_rank = 1_000_000
    for tag_sha in tags_by_commit:
        if tag_sha in seen:
            continue
        res_one = _run_git(["show", "-s", f"--format={fmt}", tag_sha], repo_root)
        if res_one.returncode == 0:
            for c in _parse_lines(res_one.stdout, tag_rank):
                tag_rank += 1
                if c["sha"] not in seen:
                    seen.add(c["sha"])
                    extra_tagged.append(c)

    # Preserve git log ancestry order for the main backbone (immune to PC clock skew),
    # and interleave extra tagged commits chronologically by UTC committer timestamp.
    if extra_tagged:
        extra_tagged.sort(key=lambda item: (item["_ts"], -item["_rank"]), reverse=True)
        merged: list[dict[str, Any]] = []
        i = 0
        j = 0
        while i < len(commits) and j < len(extra_tagged):
            if commits[i]["_ts"] >= extra_tagged[j]["_ts"]:
                merged.append(commits[i])
                i += 1
            else:
                merged.append(extra_tagged[j])
                j += 1
        merged.extend(commits[i:])
        merged.extend(extra_tagged[j:])
        commits = merged

    # Never drop tagged releases if untagged commits already fill max_commits
    if len(commits) > max_commits:
        tagged_count = sum(1 for c in commits if c["tags"])
        untagged_budget = max(0, max_commits - tagged_count)
        kept: list[dict[str, Any]] = []
        untagged_seen = 0
        for c in commits:
            if c["tags"]:
                kept.append(c)
            elif untagged_seen < untagged_budget:
                kept.append(c)
                untagged_seen += 1
        return kept
    return commits


def _list_commit_docs_entries(
    repo_root: Path,
    sha: str,
    docs_rel: str,
    exclude_pages: set[str],
) -> tuple[dict[str, str], dict[str, str]]:
    """Return ({md_rel_path: blob_sha}, {img_rel_path: blob_sha}) under docs_rel at commit sha."""
    res = _run_git(["ls-tree", "-r", "-l", sha, "--", docs_rel], repo_root)
    if res.returncode != 0:
        return {}, {}

    prefix = _norm_rel_path(docs_rel).rstrip("/") + "/" if docs_rel and docs_rel != "." else ""
    md_files: dict[str, str] = {}
    img_files: dict[str, str] = {}

    for line in res.stdout.splitlines():
        if "\t" not in line:
            continue
        meta, full_path = line.split("\t", 1)
        meta_parts = meta.split()
        if len(meta_parts) < 4 or meta_parts[1] != "blob":
            continue
        blob_sha = meta_parts[2]
        try:
            blob_size = int(meta_parts[3])
        except ValueError:
            blob_size = -1
        norm_full = _norm_rel_path(full_path)
        rel_path = norm_full[len(prefix) :] if prefix and norm_full.startswith(prefix) else norm_full
        ext = Path(rel_path).suffix.lower()
        if ext == ".md":
            if rel_path not in exclude_pages:
                md_files[rel_path] = blob_sha
        elif ext in IMAGE_EXTS:
            if blob_size < 0 or (0 < blob_size <= MAX_ASSET_BYTES):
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


def _strip_frontmatter(md_text: str) -> tuple[str, dict[str, Any]]:
    """Strip UTF-8 BOM and YAML/MultiMarkdown frontmatter to mirror MkDocs Page.read_source."""
    cleaned = md_text.lstrip("\ufeff")
    if mkdocs_meta is not None:
        try:
            body, meta_dict = mkdocs_meta.get_data(cleaned)
            return body, meta_dict if isinstance(meta_dict, dict) else {}
        except Exception:
            pass
    return FRONTMATTER_RE.sub("", cleaned, count=1), {}


def _extract_title(md_text: str, fallback_path: str) -> str:
    body, meta_dict = _strip_frontmatter(md_text)
    match = HEADING_RE.search(body)
    if match:
        title = match.group(1).strip()
        title = LINK_RE.sub(r"\1", title)
        title = title.replace("`", "").replace("**", "").replace("*", "")
        return title.strip()
    fm_title = meta_dict.get("title")
    if isinstance(fm_title, str) and fm_title.strip():
        return fm_title.strip()
    return Path(fallback_path).stem


def _doc_path_to_url_path(doc_path: str, use_directory_urls: bool = True) -> str:
    if not use_directory_urls:
        if doc_path.endswith(".md"):
            return doc_path[:-3] + ".html"
        return doc_path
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

    if "pymdownx.highlight" in ext_configs and isinstance(ext_configs["pymdownx.highlight"], dict):
        ext_configs["pymdownx.highlight"]["anchor_linenums"] = False

    try:
        return markdown.Markdown(extensions=extensions, extension_configs=ext_configs)
    except Exception as exc:  # pragma: no cover - defensive fallback
        log.warning("version_history: full Markdown extension init failed (%s); probing extensions individually", exc)
        working_exts: list[Any] = []
        for ext in extensions:
            try:
                single_cfg = {ext: ext_configs[ext]} if isinstance(ext, str) and ext in ext_configs else {}
                markdown.Markdown(extensions=[ext], extension_configs=single_cfg)
                working_exts.append(ext)
            except Exception as ext_exc:
                log.warning("version_history: skipping incompatible extension %r (%s)", ext, ext_exc)
        if working_exts:
            working_cfgs = {k: v for k, v in ext_configs.items() if k in working_exts}
            try:
                return markdown.Markdown(extensions=working_exts, extension_configs=working_cfgs)
            except Exception as exc2:
                log.warning("version_history: fallback Markdown renderer (%s)", exc2)
        return markdown.Markdown(extensions=["admonition", "tables", "fenced_code", "footnotes"])


def _render_md(renderer: markdown.Markdown, md_text: str) -> str:
    renderer.reset()
    body, _ = _strip_frontmatter(md_text)
    try:
        return renderer.convert(body)
    except Exception as exc:  # pragma: no cover - defensive fallback
        log.warning("version_history: failed to render markdown (%s)", exc)
        escaped = body.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        return f"<pre>{escaped}</pre>"


def _rewrite_html_images(
    html: str,
    page_rel_path: str,
    commit_assets: dict[str, str],
) -> tuple[str, list[str]]:
    """Rewrite local <img src> references to versioned asset blob names and return referenced asset IDs."""
    page_dir = posixpath.dirname(page_rel_path)
    referenced: list[str] = []
    lower_assets = {k.lower(): v for k, v in commit_assets.items()}

    def _lookup_asset(rel_src: str) -> str | None:
        resolved = posixpath.normpath(posixpath.join(page_dir, rel_src)) if page_dir else posixpath.normpath(rel_src)
        norm = _norm_rel_path(resolved)
        return commit_assets.get(norm) or lower_assets.get(norm.lower())

    def _replace(match: re.Match[str]) -> str:
        prefix, src, suffix = match.group(1), match.group(3), match.group(4)
        if src.startswith(("http://", "https://", "data:", "//", "/")):
            return match.group(0)
        clean_src = src.split("#", 1)[0].split("?", 1)[0]
        asset_file = _lookup_asset(clean_src) or _lookup_asset(unquote(clean_src))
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
    repo_root: Path | None = None,
    head_paths: set[str] | None = None,
    docs_rel: str | None = None,
) -> tuple[dict[str, str], dict[str, str], dict[str, tuple[str, bytes]]]:
    """Read current docs/*.md and image files from working tree (skipping gitignored files)."""
    md_files: dict[str, str] = {}
    md_contents: dict[str, str] = {}
    img_files: dict[str, tuple[str, bytes]] = {}

    head_lower_map: dict[str, list[str]] = {}
    if head_paths:
        for hp in head_paths:
            head_lower_map.setdefault(hp.lower(), []).append(hp)

    docs_prefix = (
        _norm_rel_path(docs_rel).rstrip("/")
        if docs_rel and docs_rel not in ("", ".")
        else None
    )

    candidates: list[tuple[Path, str, str | None]] = []
    repo_rel_list: list[str] = []
    for f in sorted(docs_dir.rglob("*")):
        if not f.is_file():
            continue
        ext = f.suffix.lower()
        if ext != ".md" and ext not in IMAGE_EXTS:
            continue
        rel_path = _norm_rel_path(f.relative_to(docs_dir).as_posix())
        if head_paths and rel_path not in head_paths:
            for cand in head_lower_map.get(rel_path.lower(), ()):
                try:
                    if os.path.samefile(f, docs_dir / cand):
                        rel_path = cand
                        break
                except OSError:
                    continue
        if ext == ".md" and rel_path in exclude_pages:
            continue
        repo_rel: str | None = None
        if repo_root is not None:
            if docs_prefix:
                repo_rel = f"{docs_prefix}/{rel_path}"
                repo_rel_list.append(repo_rel)
            else:
                try:
                    repo_rel = _norm_rel_path(f.relative_to(repo_root).as_posix())
                    repo_rel_list.append(repo_rel)
                except ValueError:
                    repo_rel = None
        candidates.append((f, rel_path, repo_rel))

    ignored_paths = _filter_gitignored(repo_root, repo_rel_list) if repo_root is not None else set()

    for f, rel_path, repo_rel in candidates:
        if repo_rel is not None and repo_rel in ignored_paths:
            continue
        ext = f.suffix.lower()
        if ext == ".md":
            text = f.read_text(encoding="utf-8", errors="replace")
            blob_sha = _git_blob_sha(text.encode("utf-8"))
            md_files[rel_path] = blob_sha
            md_contents[blob_sha] = text
        elif ext in IMAGE_EXTS:
            raw = f.read_bytes()
            if 0 < len(raw) <= MAX_ASSET_BYTES:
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
    exclude_pages = {_norm_rel_path(p) for p in (extra_cfg.get("exclude_pages") or ["version-diff.md"])}
    use_directory_urls = bool(config.get("use_directory_urls", True))

    repo_root = _find_repo_root(docs_dir)
    head_sha = _get_head_sha(repo_root) if repo_root is not None else None
    docs_rel = _resolve_git_docs_rel(repo_root, docs_dir, head_sha) if repo_root is not None else "docs"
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

    def _build_page_blob(
        md_key: str,
        md_text: str,
        rel_path: str,
        commit_assets: dict[str, str],
        store: bool = True,
    ) -> tuple[str, str]:
        if md_key not in md_html_raw_cache:
            md_html_raw_cache[md_key] = _render_md(renderer, md_text)
        raw_html = md_html_raw_cache[md_key]
        rewritten_html, ref_assets = _rewrite_html_images(raw_html, rel_path, commit_assets)

        if ref_assets:
            asset_sig = hashlib.sha1(",".join(ref_assets).encode("ascii")).hexdigest()[:10]
            blob_key = f"{md_key[:16]}-a{asset_sig}"
        else:
            blob_key = md_key

        if store and blob_key not in blobs:
            blobs[blob_key] = {
                "markdown": md_text,
                "html": rewritten_html,
            }
        return blob_key, rewritten_html

    if repo_root is not None:
        tags_by_commit = _get_tags_by_commit(repo_root)
        commits = _get_commits(repo_root, docs_rel, max_commits, tags_by_commit, head_sha=head_sha)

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
                blob_key, _ = _build_page_blob(md_sha, md_text, rel_path, commit_assets)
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
        # Always compare working tree against actual HEAD (not versions[0], which may be another branch/tag)
        head_ver = next((v for v in versions if head_sha and v["sha"] == head_sha), None)
        if head_ver is None and versions:
            head_ver = versions[0]

        if repo_root is not None and head_sha:
            head_git_mds, head_git_imgs = _list_commit_docs_entries(repo_root, head_sha, docs_rel, exclude_pages)
        else:
            head_git_mds, head_git_imgs = {}, {}

        head_known_paths = set(head_git_mds.keys()) | set(head_git_imgs.keys())
        wt_mds, wt_md_contents, wt_imgs = _collect_working_tree(
            docs_dir,
            exclude_pages,
            repo_root=repo_root,
            head_paths=head_known_paths or None,
            docs_rel=docs_rel,
        )

        head_files = head_ver["files"] if head_ver else {}
        head_assets = head_ver.get("assets", {}) if head_ver else {}

        # Compare working tree images against HEAD (normalizing CRLF for text-based .svg files on Windows)
        wt_assets_plan: dict[str, tuple[str, bytes | None]] = {}
        img_changed = set(wt_imgs.keys()) != set(head_git_imgs.keys()) if head_sha else set(wt_imgs.keys()) != set(head_assets.keys())
        for img_rel, (wt_img_sha, raw_bytes) in wt_imgs.items():
            ext = Path(img_rel).suffix.lower()
            head_img_sha = head_git_imgs.get(img_rel)
            if head_img_sha:
                if wt_img_sha == head_img_sha:
                    wt_assets_plan[img_rel] = (head_img_sha, None)
                    continue
                if ext == ".svg" and repo_root is not None:
                    head_raw = _read_git_blob_bytes(repo_root, head_img_sha)
                    if _norm_svg_bytes(raw_bytes) == _norm_svg_bytes(head_raw):
                        wt_assets_plan[img_rel] = (head_img_sha, None)
                        continue
            elif img_rel in head_assets and head_assets[img_rel] == f"{wt_img_sha[:16]}{ext}":
                wt_assets_plan[img_rel] = (wt_img_sha, None)
                continue
            img_changed = True
            wt_assets_plan[img_rel] = (wt_img_sha, raw_bytes)

        # Compare working tree markdown files against HEAD
        if head_sha and repo_root is not None:
            md_changed = set(wt_mds.keys()) != set(head_git_mds.keys())
            if not md_changed:
                for path, wt_sha in wt_mds.items():
                    head_md_sha = head_git_mds.get(path)
                    if not head_md_sha:
                        md_changed = True
                        break
                    if wt_sha == head_md_sha:
                        continue
                    if head_md_sha not in md_text_cache:
                        md_text_cache[head_md_sha] = _read_git_blob_text(repo_root, head_md_sha)
                    if _norm_text_lf(wt_md_contents[wt_sha]) != _norm_text_lf(md_text_cache[head_md_sha]):
                        md_changed = True
                        break
        else:
            md_changed = set(wt_mds.keys()) != set(head_files.keys())
            if not md_changed:
                for path, wt_sha in wt_mds.items():
                    head_key = head_files.get(path)
                    if not head_key or head_key not in blobs:
                        md_changed = True
                        break
                    if _norm_text_lf(wt_md_contents[wt_sha]) != _norm_text_lf(blobs[head_key]["markdown"]):
                        md_changed = True
                        break

        has_diff = md_changed or img_changed

        if has_diff or not versions:
            wt_assets: dict[str, str] = {}
            for img_rel, (asset_sha, maybe_raw) in wt_assets_plan.items():
                ext = Path(img_rel).suffix.lower()
                if maybe_raw is None and repo_root is not None:
                    fname = _ensure_asset_written(
                        asset_sha, ext, lambda s=asset_sha: _read_git_blob_bytes(repo_root, s)
                    )
                else:
                    raw_to_write = maybe_raw if maybe_raw is not None else wt_imgs[img_rel][1]
                    fname = _ensure_asset_written(asset_sha, ext, lambda b=raw_to_write: b)
                if fname:
                    wt_assets[img_rel] = fname

            wt_resolved_files: dict[str, str] = {}
            for rel_path, wt_sha in wt_mds.items():
                wt_md = wt_md_contents[wt_sha]
                blob_key, rewritten_html = _build_page_blob(
                    f"wt-{wt_sha[:16]}", wt_md, rel_path, wt_assets, store=False
                )
                head_key = head_files.get(rel_path)
                if (
                    head_key
                    and head_key in blobs
                    and _norm_text_lf(wt_md) == _norm_text_lf(blobs[head_key]["markdown"])
                    and rewritten_html == blobs[head_key]["html"]
                ):
                    wt_resolved_files[rel_path] = head_key
                else:
                    if blob_key not in blobs:
                        blobs[blob_key] = {
                            "markdown": wt_md,
                            "html": rewritten_html,
                        }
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
            "url_path": _doc_path_to_url_path(path, use_directory_urls=use_directory_urls),
        }
        for path in sorted(page_titles.keys(), key=lambda p: (p != "index.md", p))
    ]

    url_to_doc = {p["url_path"]: p["path"] for p in pages}

    payload = {
        "generated_at": datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds"),
        "gitea_repo_url": _detect_gitea_repo_url(config, repo_root),
        "gitea_configured": bool(((config.get("extra") or {}).get("version_diff") or {}).get("gitea_repo_url")),
        "docs_rel": docs_rel,
        "use_directory_urls": use_directory_urls,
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
