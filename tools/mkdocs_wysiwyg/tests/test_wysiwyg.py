"""Unit tests for tools/mkdocs_wysiwyg backend modules (blocks, server, hook_impl)."""

from __future__ import annotations

import base64
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from types import SimpleNamespace

REPO_ROOT = Path(__file__).resolve().parents[3]
TOOLS_DIR = REPO_ROOT / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

from mkdocs_wysiwyg import blocks, hook_impl, server  # noqa: E402


class TestBlocks(unittest.TestCase):
    def test_split_and_markers_preserve_structure(self) -> None:
        md = (
            "# Title\n\n"
            "Paragraph line 1.\n\n"
            "- item 1\n\n"
            "- item 2\n\n"
            "```python\n"
            "# not a heading\n"
            "\n"
            "x = 1\n"
            "```\n\n"
            "!!! note \"Hint\"\n"
            "    Body\n\n"
            "=== \"A\"\n\n"
            "    a\n\n"
            "=== \"B\"\n\n"
            "    b\n\n"
            "| H1 | H2 |\n"
            "| --- | --- |\n"
            "| 1 | 2 |\n\n"
            "[^1]: Footnote text\n"
        )
        lines = md.split("\n")
        first, blks = blocks.split_blocks(lines)
        self.assertEqual(first, 0)
        kinds = [b.kind for b in blks]
        self.assertEqual(kinds, ["heading", "paragraph", "list", "fence", "admonition", "tabs", "table", "footnote"])
        marked = blocks.insert_markers(lines, blks)
        self.assertIn("<!--mde:1-->", marked)
        self.assertIn("<!--mde:7-->", marked)
        # Ensure marker is NOT injected inside code fence
        self.assertNotIn("```python\n# not a heading\n\n<!--mde:", marked)

    def test_mid_doc_footnote_and_html_block(self) -> None:
        md = (
            "# Title\n\n"
            "Text[^1].\n\n"
            "[^1]: Mid footnote.\n\n"
            "<div class=\"grid cards\" markdown>\n\n"
            "- card 1\n\n"
            "</div>\n\n"
            "After.\n"
        )
        _, blks = blocks.split_blocks(md.split("\n"))
        self.assertEqual([b.kind for b in blks], ["heading", "paragraph", "footnote", "html", "paragraph"])

    def test_indented_only_doc(self) -> None:
        md = "    indented line 1\n    indented line 2\n"
        first, blks = blocks.split_blocks(md.split("\n"))
        self.assertEqual(first, 0)
        self.assertEqual(len(blks), 1)
        self.assertEqual(blks[0].kind, "paragraph")

    def test_empty_doc(self) -> None:
        first, blks = blocks.split_blocks(["", "   "])
        self.assertEqual(blks, [])
        self.assertEqual(first, 2)


class TestServerApi(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.docs = self.root / "docs"
        self.docs.mkdir()
        (self.docs / "images").mkdir()
        (self.docs / "guide").mkdir()

        self.page = self.docs / "guide" / "sample.md"
        self.page.write_bytes("# Sample\n\nHello\n".encode("utf-8"))
        self.img = self.docs / "images" / "logo.png"
        self.img_bytes = b"\x89PNG\r\n\x1a\nlogo-data"
        self.img.write_bytes(self.img_bytes)

        self.mdx_configs = {
            "toc": {"permalink": True},
            "pymdownx.tilde": {"subscript": False},
        }
        self.cfg = {
            "docs_dir": str(self.docs),
            "config_file_path": str(self.root / "mkdocs.yml"),
            "markdown_extensions": [
                "toc",
                "tables",
                "admonition",
                "attr_list",
                "fenced_code",
                "footnotes",
                "pymdownx.tilde",
            ],
            "mdx_configs": self.mdx_configs,
        }
        self.state = server.EditorState()
        self.state.config = self.cfg
        self.state.options = {"image_dir": "images", "git_commit": True}
        self.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server._make_handler(self.state))
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.tmp.cleanup()

    def _post(self, path: str, body: dict, token: str | None = None) -> tuple[int, dict]:
        headers = {"Content-Type": "application/json"}
        if token is not None:
            headers["X-MDE-Token"] = token
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(body).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_token_enforced(self) -> None:
        status, _ = self._post("/api/render", {"markdown": "# Hi"}, token="wrong")
        self.assertEqual(status, 403)
        status2, _ = self._post("/api/save", {"path": "guide/sample.md", "content": "x"})
        self.assertEqual(status2, 403)

    def test_render_does_not_mutate_config(self) -> None:
        status, payload = self._post(
            "/api/render",
            {"markdown": "# Heading\n\n~~del~~ and 1~2"},
            token=self.state.token,
        )
        self.assertEqual(status, 200)
        self.assertIn("<h1", payload["html"])
        self.assertNotIn("headerlink", payload["html"])
        self.assertIn("<del>del</del>", payload["html"])
        self.assertIn("1~2", payload["html"])
        # Original config MUST remain untouched
        self.assertTrue(self.mdx_configs["toc"]["permalink"])

    def test_images_endpoint(self) -> None:
        status, payload = self._post(
            "/api/images",
            {"pagePath": "guide/sample.md"},
            token=self.state.token,
        )
        self.assertEqual(status, 200)
        self.assertEqual(payload["imageDir"], "images")
        self.assertEqual(len(payload["images"]), 1)
        self.assertEqual(payload["images"][0]["docPath"], "images/logo.png")
        self.assertEqual(payload["images"][0]["relPath"], "../images/logo.png")

    def test_save_conflict_traversal_and_upload_dedup(self) -> None:
        # Path traversal blocked
        st, _ = self._post(
            "/api/save",
            {"path": "../secret.md", "content": "bad"},
            token=self.state.token,
        )
        self.assertEqual(st, 400)

        # Conflict check
        st, _ = self._post(
            "/api/save",
            {"path": "guide/sample.md", "hash": "0" * 64, "content": "new"},
            token=self.state.token,
        )
        self.assertEqual(st, 409)

        # Upload deduplicates against existing images/logo.png & saves new image
        existing_b64 = base64.b64encode(self.img_bytes).decode("ascii")
        new_bytes = b"\x89PNG\r\n\x1a\nnew-image-bytes"
        new_b64 = base64.b64encode(new_bytes).decode("ascii")
        cur_hash = server.sha256(self.page.read_bytes())
        st, payload = self._post(
            "/api/save",
            {
                "path": "guide/sample.md",
                "hash": cur_hash,
                "content": "![a](mde-upload:u1)\n![b](mde-upload:u2)\n![c](mde-upload:u1)\n",
                "uploads": [
                    {"id": "u1", "name": "logo.png", "data": f"data:image/png;base64,{existing_b64}"},
                    {"id": "u2", "name": "shot 1.png", "data": f"data:image/png;base64,{new_b64}"},
                ],
            },
            token=self.state.token,
        )
        self.assertEqual(st, 200)
        self.assertTrue(payload["ok"])
        saved_text = self.page.read_text(encoding="utf-8")
        self.assertEqual(saved_text, "![a](../images/logo.png)\n![b](../images/shot-1.png)\n![c](../images/logo.png)\n")
        self.assertEqual((self.docs / "images" / "shot-1.png").read_bytes(), new_bytes)

    def test_save_preserves_bom_and_crlf(self) -> None:
        win_page = self.docs / "win.md"
        original = b"\xef\xbb\xbf# Win\r\n\r\nLine\r\n"
        win_page.write_bytes(original)
        st, _ = self._post(
            "/api/save",
            {
                "path": "win.md",
                "hash": server.sha256(original),
                "content": "# Win 2\n\nLine\n",
            },
            token=self.state.token,
        )
        self.assertEqual(st, 200)
        self.assertEqual(win_page.read_bytes(), b"\xef\xbb\xbf# Win 2\r\n\r\nLine\r\n")

    def test_git_status_and_commit(self) -> None:
        env = dict(os.environ, GIT_AUTHOR_NAME="Test", GIT_AUTHOR_EMAIL="t@e.st", GIT_COMMITTER_NAME="Test", GIT_COMMITTER_EMAIL="t@e.st")
        subprocess.run(["git", "init", "-b", "main"], cwd=self.root, check=True, capture_output=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=self.root, check=True)
        subprocess.run(["git", "config", "user.email", "t@e.st"], cwd=self.root, check=True)
        subprocess.run(["git", "add", "."], cwd=self.root, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=self.root, check=True, env=env, capture_output=True)

        self.page.write_text("# Changed\n\nHello\n", encoding="utf-8")
        st, status_data = self._post("/api/git/status", {"pagePath": "guide/sample.md"}, token=self.state.token)
        self.assertEqual(st, 200)
        self.assertEqual(status_data["branch"], "main")
        self.assertEqual(status_data["currentRepoPath"], "docs/guide/sample.md")
        self.assertEqual([f["path"] for f in status_data["files"]], ["docs/guide/sample.md"])

        st, commit_data = self._post(
            "/api/git/commit",
            {"message": "docs: update sample", "paths": ["docs/guide/sample.md"]},
            token=self.state.token,
        )
        self.assertEqual(st, 200)
        self.assertTrue(commit_data["ok"])
        log = subprocess.run(["git", "log", "-n", "1", "--pretty=%s"], cwd=self.root, capture_output=True, text=True, check=True)
        self.assertEqual(log.stdout.strip(), "docs: update sample")


class TestHookImpl(unittest.TestCase):
    def test_inactive_during_build_and_active_during_serve(self) -> None:
        old_cmd = hook_impl.STATE.command
        old_env = os.environ.pop("MKDOCS_WYSIWYG", None)
        old_port = hook_impl.STATE.port
        try:
            hook_impl.STATE.command = "build"
            self.assertFalse(hook_impl._active())
            md_in = "# Hello\n\nWorld\n"
            self.assertEqual(hook_impl.on_page_markdown(md_in, SimpleNamespace(), {}, SimpleNamespace()), md_in)

            hook_impl.STATE.command = "serve"
            hook_impl.STATE.options = dict(hook_impl.DEFAULT_OPTIONS)
            hook_impl.STATE.port = 12345
            self.assertTrue(hook_impl._active())

            with tempfile.TemporaryDirectory() as td:
                p = Path(td) / "index.md"
                p.write_text(md_in, encoding="utf-8")
                page = SimpleNamespace(file=SimpleNamespace(abs_src_path=str(p), src_uri="index.md"), url="")
                files = SimpleNamespace(documentation_pages=lambda: [SimpleNamespace(url="", src_uri="index.md")])
                cfg = {"use_directory_urls": True, "markdown_extensions": ["tables", "attr_list", "pymdownx.tilde"]}
                marked = hook_impl.on_page_markdown(md_in, page, cfg, files)
                self.assertIn("<!--mde:1-->", marked)
                html = hook_impl.on_page_content("<h1>Hello</h1><p>World</p>", page, cfg, files)
                self.assertIn("/static/editor.css", html)
                self.assertIn("/static/md-convert.js", html)
                self.assertIn("/static/diff.js", html)
                self.assertIn("/static/editor.js", html)
                self.assertIn('id="mde-data"', html)
                self.assertIn('id="mde-root"', html)
        finally:
            hook_impl.STATE.command = old_cmd
            hook_impl.STATE.port = old_port
            if old_env is not None:
                os.environ["MKDOCS_WYSIWYG"] = old_env


if __name__ == "__main__":
    unittest.main()
