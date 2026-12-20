"""MkDocs hook: browser-based WYSIWYG editing of pages during ``mkdocs serve``.

Edits made on the rendered page are converted back to Markdown and written to
the source ``.md`` file.  The implementation lives in ``tools/mkdocs_wysiwyg``
so that its HTTP server survives the hook re-import done on every rebuild.
Nothing is injected by ``mkdocs build``.
"""

from __future__ import annotations

import sys
from pathlib import Path

_TOOLS_DIR = str(Path(__file__).resolve().parents[1] / "tools")
if _TOOLS_DIR not in sys.path:
    sys.path.insert(0, _TOOLS_DIR)

from mkdocs_wysiwyg.hook_impl import (  # noqa: E402,F401
    on_config,
    on_page_content,
    on_page_markdown,
    on_startup,
)
