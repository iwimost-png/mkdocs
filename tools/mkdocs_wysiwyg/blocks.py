"""Split a Markdown document into top-level blocks.

Each block is a contiguous range of source lines that renders to zero or more
top-level HTML elements.  Blocks are only split at positions where inserting
an HTML comment marker (``<!--mde:N-->``) cannot change the rendering:

* the line starts at column 0 and is preceded by a blank line,
* it is not inside a fenced code block or a raw HTML block,
* it does not continue a construct that would be broken by a marker
  (consecutive list items, consecutive ``===`` tabs, definition lists).
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass

FENCE_OPEN_RE = re.compile(r"^\s*(`{3,}|~{3,})")
LIST_RE = re.compile(r"^(?:[-*+]|\d{1,9}[.)])(?:\s+|$)")
TAB_RE = re.compile(r"^===\+?\s+[\"']")
ADMONITION_RE = re.compile(r"^(?:!!!|\?\?\?\+?)\s")
HEADING_RE = re.compile(r"^#{1,6}(?:\s|$)")
HR_RE = re.compile(r"^(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$")
TABLE_RE = re.compile(r"^\|")
FOOTNOTE_RE = re.compile(r"^\[\^[^\]]+\]:")
LINKREF_RE = re.compile(r"^\[[^\]^][^\]]*\]:\s*\S")
ABBR_RE = re.compile(r"^\*\[[^\]]+\]:")
HTML_OPEN_RE = re.compile(r"^<([A-Za-z][\w-]*)\b")
BLOCK_HTML_TAGS = {
    "address", "article", "aside", "audio", "blockquote", "canvas", "center", "details",
    "dialog", "div", "dl", "fieldset", "figure", "footer", "form", "h1", "h2", "h3", "h4",
    "h5", "h6", "header", "iframe", "main", "nav", "noscript", "ol", "p", "pre", "script",
    "section", "style", "table", "ul", "video",
}


@dataclass
class Block:
    start: int  # first line (0-based, inclusive)
    end: int  # last line (exclusive); includes trailing blank lines
    kind: str

    def to_dict(self) -> dict:
        return asdict(self)


def _classify(line: str) -> str:
    if FENCE_OPEN_RE.match(line):
        return "fence"
    if HEADING_RE.match(line):
        return "heading"
    if HR_RE.match(line.strip()):
        return "hr"
    if LIST_RE.match(line):
        return "list"
    if TAB_RE.match(line):
        return "tabs"
    if ADMONITION_RE.match(line):
        return "admonition"
    if TABLE_RE.match(line):
        return "table"
    if FOOTNOTE_RE.match(line):
        return "footnote"
    if ABBR_RE.match(line):
        return "abbr"
    if LINKREF_RE.match(line):
        return "linkref"
    if line.startswith(">"):
        return "quote"
    if line.startswith("<!--"):
        return "comment"
    m = HTML_OPEN_RE.match(line)
    if m and m.group(1).lower() in BLOCK_HTML_TAGS:
        return "html"
    if line.startswith(":"):
        return "deflist"
    return "paragraph"


def _html_depth_delta(line: str, tag: str) -> int:
    opens = len(re.findall(rf"<{tag}\b(?![^>]*/>)", line, re.IGNORECASE))
    closes = len(re.findall(rf"</{tag}\s*>", line, re.IGNORECASE))
    return opens - closes


def split_blocks(lines: list[str]) -> tuple[int, list[Block]]:
    """Return ``(first_block_line, blocks)`` for the given Markdown lines."""
    starts: list[tuple[int, str]] = []
    fence: tuple[str, int] | None = None
    html: tuple[str, int] | None = None  # (tag, depth)
    in_comment = False
    prev_blank = True

    for i, line in enumerate(lines):
        stripped = line.strip()
        blank = stripped == ""

        if fence is not None:
            ch, n = fence
            if re.match(rf"^\s*{re.escape(ch)}{{{n},}}\s*$", line):
                fence = None
            prev_blank = False
            continue
        if in_comment:
            if "-->" in line:
                in_comment = False
            prev_blank = False
            continue
        if html is not None:
            tag, depth = html
            depth += _html_depth_delta(line, tag)
            html = (tag, depth) if depth > 0 else None
            prev_blank = blank
            continue

        if not blank and prev_blank and not line[:1].isspace():
            kind = _classify(line)
            prev_kind = starts[-1][1] if starts else None
            merge = (
                (kind == "list" and prev_kind == "list")
                or (kind == "tabs" and prev_kind == "tabs")
                or kind == "deflist"
            ) and starts
            if not merge:
                starts.append((i, kind))
            if kind == "html":
                tag = HTML_OPEN_RE.match(line).group(1)
                depth = _html_depth_delta(line, tag)
                if depth > 0:
                    html = (tag, depth)
            elif kind == "comment" and "-->" not in line:
                in_comment = True

        m = FENCE_OPEN_RE.match(line)
        if m and fence is None and html is None:
            fence = (m.group(1)[0], len(m.group(1)))
        prev_blank = blank

    if not starts and any(l.strip() for l in lines):
        return 0, [Block(0, len(lines), "paragraph")]
    blocks: list[Block] = []
    for idx, (start, kind) in enumerate(starts):
        end = starts[idx + 1][0] if idx + 1 < len(starts) else len(lines)
        blocks.append(Block(start, end, kind))
    first = starts[0][0] if starts else len(lines)
    return first, blocks


def insert_markers(lines: list[str], blocks: list[Block]) -> str:
    """Return Markdown with ``<!--mde:N-->`` comments before every block except the first."""
    out: list[str] = []
    if blocks:
        out.extend(lines[: blocks[0].start])
    for k, b in enumerate(blocks):
        if k > 0:
            out.append(f"<!--mde:{k}-->")
            out.append("")
        out.extend(lines[b.start : b.end])
    if not blocks:
        out = list(lines)
    return "\n".join(out)
