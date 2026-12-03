/* ============================================================================
   MkDocs Git / Gitea Version Diff Viewer
   - Rendered HTML visual diff (Japanese word-aware via Intl.Segmenter)
   - Mermaid Flowchart & Sequence Diagram visual color-coded diff
   - Image / SVG diagram visual diff (Side-by-Side / Slider / Overlay)
   - Markdown source diff (Unified & Side-by-Side with intra-line word highlight)
   - Gitea compare / commit / file deep-links
   ============================================================================ */
(function () {
  "use strict";

  const MERMAID_CDN_URL = "https://unpkg.com/mermaid@11/dist/mermaid.min.js";
  let mermaidLoadPromise = null;
  let mermaidRenderSeq = 0;

  const segmenter =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter("ja", { granularity: "word" })
      : null;

  const SCRIPT_REL_BASE = (() => {
    try {
      const s = document.currentScript;
      const srcAttr = s && s.getAttribute("src");
      if (srcAttr) {
        const cleaned = srcAttr.split(/[?#]/)[0].replace(/\/?javascripts\/[^/]+$/, "");
        return cleaned ? cleaned.replace(/\/$/, "") : ".";
      }
    } catch (_) {}
    return "";
  })();

  function getSiteBase() {
    try {
      const el = document.getElementById("__config");
      if (el) {
        const cfg = JSON.parse(el.textContent || "{}");
        if (typeof cfg.base === "string") {
          return cfg.base.replace(/\/$/, "");
        }
      }
    } catch (_) {}
    if (typeof window.base_url === "string" && window.base_url) {
      return window.base_url.replace(/\/$/, "");
    }
    return SCRIPT_REL_BASE || ".";
  }

  function isDarkMode() {
    return document.body && document.body.getAttribute("data-md-color-scheme") === "slate";
  }

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function tokenizeInline(text) {
    if (!text) return [];
    if (segmenter) {
      const tokens = [];
      for (const part of segmenter.segment(text)) {
        tokens.push(part.segment);
      }
      return tokens;
    }
    return text.match(/([A-Za-z0-9_.-]+|\s+|[^\sA-Za-z0-9_.-])/g) || [text];
  }

  function resolveAssetUrl(imgEl) {
    if (!imgEl) return "";
    const asset = imgEl.getAttribute("data-vdiff-asset");
    if (asset) {
      return `${getSiteBase()}/assets/version-blobs/${asset}`;
    }
    return imgEl.getAttribute("src") || "";
  }

  function hydrateVersionedImages(root) {
    if (!root) return;
    root.querySelectorAll("img[data-vdiff-asset]").forEach((img) => {
      img.setAttribute("src", resolveAssetUrl(img));
    });
  }

  /* --------------------------------------------------------------------------
     Generic LCS Diff (prefix/suffix trimmed + large-sequence safe)
     -------------------------------------------------------------------------- */
  function diffSequence(a, b, eqFn, keyFn) {
    const eq = eqFn || ((x, y) => x === y);
    let start = 0;
    let endA = a.length;
    let endB = b.length;

    while (start < endA && start < endB && eq(a[start], b[start])) {
      start++;
    }
    while (endA > start && endB > start && eq(a[endA - 1], b[endB - 1])) {
      endA--;
      endB--;
    }

    const prefix = [];
    for (let i = 0; i < start; i++) {
      prefix.push({ type: "equal", value: a[i], oldIndex: i, newIndex: i });
    }

    const midA = a.slice(start, endA);
    const midB = b.slice(start, endB);
    const middle = computeMiddleDiff(midA, midB, eq, start, start, keyFn);

    const suffix = [];
    const sufLen = a.length - endA;
    for (let k = 0; k < sufLen; k++) {
      suffix.push({
        type: "equal",
        value: a[endA + k],
        oldIndex: endA + k,
        newIndex: endB + k,
      });
    }

    return prefix.concat(middle, suffix);
  }

  function computeMiddleDiff(a, b, eq, offsetA, offsetB, keyFn) {
    const m = a.length;
    const n = b.length;
    if (m === 0 && n === 0) return [];
    if (m === 0) {
      return b.map((v, j) => ({ type: "ins", value: v, oldIndex: -1, newIndex: offsetB + j }));
    }
    if (n === 0) {
      return a.map((v, i) => ({ type: "del", value: v, oldIndex: offsetA + i, newIndex: -1 }));
    }

    if (m * n > 450000) {
      return fallbackDiff(a, b, eq, offsetA, offsetB, keyFn);
    }

    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);

    for (let i = m - 1; i >= 0; i--) {
      const row = i * cols;
      const nextRow = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (eq(a[i], b[j])) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }

    const ops = [];
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (eq(a[i], b[j])) {
        ops.push({ type: "equal", value: a[i], oldIndex: offsetA + i, newIndex: offsetB + j });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ type: "del", value: a[i], oldIndex: offsetA + i, newIndex: -1 });
        i++;
      } else {
        ops.push({ type: "ins", value: b[j], oldIndex: -1, newIndex: offsetB + j });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: "del", value: a[i], oldIndex: offsetA + i, newIndex: -1 });
      i++;
    }
    while (j < n) {
      ops.push({ type: "ins", value: b[j], oldIndex: -1, newIndex: offsetB + j });
      j++;
    }
    return ops;
  }

  function fallbackDiff(a, b, eq, offsetA, offsetB, keyFn) {
    const getKey =
      keyFn ||
      ((v) => {
        if (typeof v === "string") return v;
        if (v && typeof v.key === "string") return v.key;
        return null;
      });
    const mapB = new Map();
    for (let j = 0; j < b.length; j++) {
      const key = getKey(b[j]);
      if (key === null || key === undefined) continue;
      if (!mapB.has(key)) mapB.set(key, j);
      else mapB.set(key, -1);
    }

    const ops = [];
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (eq(a[i], b[j])) {
        ops.push({ type: "equal", value: a[i], oldIndex: offsetA + i, newIndex: offsetB + j });
        i++;
        j++;
        continue;
      }
      const key = getKey(a[i]);
      const matchJ = key !== null && key !== undefined ? mapB.get(key) : undefined;
      if (matchJ !== undefined && matchJ > j && matchJ - j < 80) {
        while (j < matchJ) {
          ops.push({ type: "ins", value: b[j], oldIndex: -1, newIndex: offsetB + j });
          j++;
        }
      } else {
        ops.push({ type: "del", value: a[i], oldIndex: offsetA + i, newIndex: -1 });
        i++;
      }
    }
    while (i < a.length) {
      ops.push({ type: "del", value: a[i], oldIndex: offsetA + i, newIndex: -1 });
      i++;
    }
    while (j < b.length) {
      ops.push({ type: "ins", value: b[j], oldIndex: -1, newIndex: offsetB + j });
      j++;
    }
    return ops;
  }

  /* --------------------------------------------------------------------------
     Markdown Line Diff + Intra-line Word Highlight
     -------------------------------------------------------------------------- */
  function splitLines(text) {
    if (!text) return [];
    const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const lines = normalized.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }
    return lines;
  }

  function computeLineStats(oldMd, newMd) {
    if (oldMd === newMd) return { ins: 0, del: 0 };
    const ops = diffSequence(splitLines(oldMd), splitLines(newMd));
    let ins = 0;
    let del = 0;
    for (const op of ops) {
      if (op.type === "ins") ins++;
      else if (op.type === "del") del++;
    }
    return { ins, del };
  }

  function highlightInlineLinePair(oldLine, newLine) {
    if (oldLine.trim() && newLine.trim() && textSimilarity(oldLine, newLine) < 0.25) {
      return { oldHtml: escapeHtml(oldLine), newHtml: escapeHtml(newLine) };
    }
    const ops = diffSequence(tokenizeInline(oldLine), tokenizeInline(newLine));
    let oldHtml = "";
    let newHtml = "";
    for (const op of ops) {
      const esc = escapeHtml(op.value);
      if (op.type === "equal") {
        oldHtml += esc;
        newHtml += esc;
      } else if (op.type === "del") {
        oldHtml += `<span class="vdiff-word-del">${esc}</span>`;
      } else {
        newHtml += `<span class="vdiff-word-ins">${esc}</span>`;
      }
    }
    return { oldHtml, newHtml };
  }

  function buildPairedSourceRows(oldMd, newMd) {
    const ops = diffSequence(splitLines(oldMd), splitLines(newMd));
    const rows = [];
    let idx = 0;
    let oldLn = 1;
    let newLn = 1;

    while (idx < ops.length) {
      if (ops[idx].type === "equal") {
        rows.push({
          type: "equal",
          oldLn: oldLn++,
          newLn: newLn++,
          oldText: ops[idx].value,
          newText: ops[idx].value,
          oldHtml: escapeHtml(ops[idx].value),
          newHtml: escapeHtml(ops[idx].value),
        });
        idx++;
        continue;
      }

      const dels = [];
      const ins = [];
      while (idx < ops.length && ops[idx].type === "del") {
        dels.push({ ln: oldLn++, text: ops[idx].value });
        idx++;
      }
      while (idx < ops.length && ops[idx].type === "ins") {
        ins.push({ ln: newLn++, text: ops[idx].value });
        idx++;
      }

      const maxLen = Math.max(dels.length, ins.length);
      for (let k = 0; k < maxLen; k++) {
        const d = dels[k] || null;
        const n = ins[k] || null;
        if (d && n) {
          const hl = highlightInlineLinePair(d.text, n.text);
          rows.push({
            type: "replace",
            oldLn: d.ln,
            newLn: n.ln,
            oldText: d.text,
            newText: n.text,
            oldHtml: hl.oldHtml,
            newHtml: hl.newHtml,
          });
        } else if (d) {
          rows.push({
            type: "del",
            oldLn: d.ln,
            newLn: null,
            oldText: d.text,
            newText: null,
            oldHtml: escapeHtml(d.text),
            newHtml: "",
          });
        } else if (n) {
          rows.push({
            type: "ins",
            oldLn: null,
            newLn: n.ln,
            oldText: null,
            newText: n.text,
            oldHtml: "",
            newHtml: escapeHtml(n.text),
          });
        }
      }
    }
    return rows;
  }

  function computeVisibleRowMask(rows, contextOnly, contextLines) {
    if (!contextOnly) return rows.map(() => true);
    const visible = new Array(rows.length).fill(false);
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].type !== "equal") {
        const lo = Math.max(0, i - contextLines);
        const hi = Math.min(rows.length - 1, i + contextLines);
        for (let k = lo; k <= hi; k++) visible[k] = true;
      }
    }
    return visible;
  }

  function renderUnifiedDiff(oldMd, newMd, contextOnly) {
    const rows = buildPairedSourceRows(oldMd, newMd);
    if (!rows.some((r) => r.type !== "equal")) {
      return '<div class="vdiff-empty-state">このページにテキスト差分はありません。</div>';
    }
    const mask = computeVisibleRowMask(rows, contextOnly, 3);
    const out = ['<table class="vdiff-source-table"><tbody>'];
    let skipping = false;
    let skippedCount = 0;

    function flushSkip() {
      if (skipping && skippedCount > 0) {
        out.push(
          `<tr class="vdiff-hunk-sep"><td colspan="4">... 変更なし ${skippedCount} 行を省略 ...</td></tr>`
        );
      }
      skipping = false;
      skippedCount = 0;
    }

    let i = 0;
    while (i < rows.length) {
      if (!mask[i]) {
        skipping = true;
        skippedCount++;
        i++;
        continue;
      }
      flushSkip();
      const r = rows[i];
      if (r.type === "equal") {
        out.push(
          `<tr><td class="vdiff-ln">${r.oldLn}</td><td class="vdiff-ln">${r.newLn}</td><td class="vdiff-sign"> </td><td class="vdiff-code">${r.newHtml || " "}</td></tr>`
        );
        i++;
      } else {
        const delRows = [];
        const insRows = [];
        while (i < rows.length && rows[i].type !== "equal") {
          const cur = rows[i];
          if (cur.oldLn !== null) {
            delRows.push(`<td class="vdiff-ln">${cur.oldLn}</td><td class="vdiff-ln"></td><td class="vdiff-sign">-</td><td class="vdiff-code">${cur.oldHtml || " "}</td>`);
          }
          if (cur.newLn !== null) {
            insRows.push(`<td class="vdiff-ln"></td><td class="vdiff-ln">${cur.newLn}</td><td class="vdiff-sign">+</td><td class="vdiff-code">${cur.newHtml || " "}</td>`);
          }
          i++;
        }
        let hunkMarked = false;
        for (const cells of delRows) {
          const hunkAttr = !hunkMarked ? ' data-vdiff-hunk="1"' : "";
          hunkMarked = true;
          out.push(`<tr class="vdiff-src-del"${hunkAttr}>${cells}</tr>`);
        }
        for (const cells of insRows) {
          const hunkAttr = !hunkMarked ? ' data-vdiff-hunk="1"' : "";
          hunkMarked = true;
          out.push(`<tr class="vdiff-src-ins"${hunkAttr}>${cells}</tr>`);
        }
      }
    }
    flushSkip();
    out.push("</tbody></table>");
    return out.join("");
  }

  function renderSideBySideDiff(oldMd, newMd, contextOnly) {
    const rows = buildPairedSourceRows(oldMd, newMd);
    if (!rows.some((r) => r.type !== "equal")) {
      return '<div class="vdiff-empty-state">このページにテキスト差分はありません。</div>';
    }
    const mask = computeVisibleRowMask(rows, contextOnly, 3);
    const out = ['<table class="vdiff-source-table"><tbody>'];
    let skipping = false;
    let skippedCount = 0;

    function flushSkip() {
      if (skipping && skippedCount > 0) {
        out.push(
          `<tr class="vdiff-hunk-sep"><td colspan="6">... 変更なし ${skippedCount} 行を省略 ...</td></tr>`
        );
      }
      skipping = false;
      skippedCount = 0;
    }

    let inHunk = false;
    for (let i = 0; i < rows.length; i++) {
      if (!mask[i]) {
        skipping = true;
        skippedCount++;
        inHunk = false;
        continue;
      }
      flushSkip();
      const r = rows[i];
      if (r.type === "equal") {
        inHunk = false;
        out.push(
          `<tr>` +
            `<td class="vdiff-ln">${r.oldLn}</td><td class="vdiff-sign"> </td><td class="vdiff-split-code">${r.oldHtml || " "}</td>` +
            `<td class="vdiff-ln vdiff-split-divider">${r.newLn}</td><td class="vdiff-sign"> </td><td class="vdiff-split-code">${r.newHtml || " "}</td>` +
          `</tr>`
        );
      } else {
        const hunkAttr = !inHunk ? ' data-vdiff-hunk="1"' : "";
        inHunk = true;
        const leftClass = r.oldLn !== null ? "vdiff-cell-del" : "vdiff-cell-empty";
        const rightClass = r.newLn !== null ? "vdiff-cell-ins" : "vdiff-cell-empty";
        out.push(
          `<tr${hunkAttr}>` +
            `<td class="vdiff-ln">${r.oldLn ?? ""}</td><td class="vdiff-sign ${leftClass}">${r.oldLn !== null ? "-" : ""}</td><td class="vdiff-split-code ${leftClass}">${r.oldLn !== null ? r.oldHtml || " " : ""}</td>` +
            `<td class="vdiff-ln vdiff-split-divider">${r.newLn ?? ""}</td><td class="vdiff-sign ${rightClass}">${r.newLn !== null ? "+" : ""}</td><td class="vdiff-split-code ${rightClass}">${r.newLn !== null ? r.newHtml || " " : ""}</td>` +
          `</tr>`
        );
      }
    }
    flushSkip();
    out.push("</tbody></table>");
    return out.join("");
  }

  /* --------------------------------------------------------------------------
     Mermaid Diagram Visual Diff Engine (Flowchart & Sequence Diagram)
     -------------------------------------------------------------------------- */
  function detectMermaidType(src) {
    const lines = splitLines(src)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("%%"));
    const first = lines[0] || "";
    if (/^(flowchart|graph)\b/i.test(first)) return "flowchart";
    if (/^sequenceDiagram\b/i.test(first)) return "sequence";
    return "other";
  }

  function cleanShapeLabel(rawShape) {
    return rawShape
      .replace(/^(\[\(|\(\[|\(\(|\[\[|\[\/|\[|\{|\()/, "")
      .replace(/(\)\]|\]\)|\)\)|\]\]|\/\]|\]|\}|\))$/, "")
      .replace(/^["']|["']$/g, "")
      .trim();
  }

  const FLOW_NODE_RE =
    /(?:^|[\s|>])([A-Za-z_][A-Za-z0-9_-]*)\s*(\[\([^\]]*\)\]|\[\/[^\/]*\/\]|\(\[[^\]]*\]\)|\(\([^)]*\)\)|\[\[[^\]]*\]\]|\[[^\]]+\]|\{[^}]+\}|\([^)]+\))/g;
  const FLOW_EDGE_OP_RE = /<-->|<-+\.->|<==>|--[^-\n]*-->|--[^-\n]*---|-\.[^.\n]*\.->|-.->|==[^=\n]*==>|==>|~~~|--o|--x|o--o|x--x/g;

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function parseFlowchart(src) {
    const lines = splitLines(src);
    const nodes = new Map();
    const edges = [];
    let edgeIdx = 0;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (
        !trimmed ||
        trimmed.startsWith("%%") ||
        /^(flowchart|graph|subgraph|end|direction|classDef|class|style|linkStyle|click|accTitle|accDescr)\b/i.test(trimmed)
      ) {
        continue;
      }

      FLOW_NODE_RE.lastIndex = 0;
      let m;
      while ((m = FLOW_NODE_RE.exec(trimmed)) !== null) {
        const id = m[1];
        const rawShape = m[2];
        const label = cleanShapeLabel(rawShape);
        if (!nodes.has(id) || label) {
          nodes.set(id, { id, rawShape, label });
        }
      }

      FLOW_EDGE_OP_RE.lastIndex = 0;
      const ops = trimmed.match(FLOW_EDGE_OP_RE);
      if (ops && ops.length > 0) {
        const norm = trimmed.replace(/\s+/g, " ");
        // Extract simplified edge key using node IDs + edge label (if present)
        const simplified = norm.replace(FLOW_NODE_RE, (full, id) => {
          const lead = full.startsWith(" ") || full.startsWith("|") || full.startsWith(">") ? full[0] : "";
          return `${lead}${id}`;
        });
        for (let k = 0; k < ops.length; k++) {
          edges.push({
            index: edgeIdx++,
            rawLine: trimmed,
            key: `${simplified}#${k}`,
          });
        }
      }
    }
    return { nodes, edges };
  }

  function annotateFlowchartDiff(oldSrc, newSrc, dark) {
    const oldParsed = parseFlowchart(oldSrc);
    const newParsed = parseFlowchart(newSrc);

    const addedNodes = [];
    const deletedNodes = [];
    const modifiedNodes = [];

    for (const [id, n] of newParsed.nodes) {
      if (!oldParsed.nodes.has(id)) {
        addedNodes.push(n);
      } else {
        const o = oldParsed.nodes.get(id);
        if (o.label !== n.label) {
          modifiedNodes.push({ id, oldLabel: o.label, newLabel: n.label });
        }
      }
    }
    for (const [id, o] of oldParsed.nodes) {
      if (!newParsed.nodes.has(id)) {
        deletedNodes.push(o);
      }
    }

    const oldEdgeKeys = new Set(oldParsed.edges.map((e) => e.key));
    const newEdgeKeys = new Set(newParsed.edges.map((e) => e.key));
    const deletedEdges = oldParsed.edges.filter((e) => !newEdgeKeys.has(e.key));
    const addedEdges = newParsed.edges.filter((e) => !oldEdgeKeys.has(e.key));

    const delStyle = dark
      ? "fill:#451a1d,stroke:#ef4444,stroke-width:2.5px,color:#fecaca"
      : "fill:#fee2e2,stroke:#dc2626,stroke-width:2.5px,color:#7f1d1d";
    const insStyle = dark
      ? "fill:#143825,stroke:#22c55e,stroke-width:2.5px,color:#bbf7d0"
      : "fill:#dcfce7,stroke:#16a34a,stroke-width:2.5px,color:#14532d";
    const modStyle = dark
      ? "fill:#423110,stroke:#f59e0b,stroke-width:2.5px,color:#fde68a"
      : "fill:#fef3c7,stroke:#d97706,stroke-width:2.5px,color:#92400e";

    // Annotated OLD diagram (red highlights on deleted & modified nodes/edges)
    const oldLines = [oldSrc.trimEnd()];
    const oldRedIds = deletedNodes.map((n) => n.id).concat(modifiedNodes.map((n) => n.id));
    if (oldRedIds.length > 0) {
      oldLines.push(`    classDef vdiffDel ${delStyle}`);
      oldLines.push(`    class ${oldRedIds.join(",")} vdiffDel`);
    }
    for (const e of deletedEdges) {
      oldLines.push(`    linkStyle ${e.index} stroke:#dc2626,stroke-width:3px,stroke-dasharray:5 3`);
    }

    // Annotated NEW diagram (green highlights on added & modified nodes/edges)
    const newLines = [newSrc.trimEnd()];
    const newGreenIds = addedNodes.map((n) => n.id).concat(modifiedNodes.map((n) => n.id));
    if (newGreenIds.length > 0) {
      newLines.push(`    classDef vdiffIns ${insStyle}`);
      newLines.push(`    class ${newGreenIds.join(",")} vdiffIns`);
    }
    for (const e of addedEdges) {
      newLines.push(`    linkStyle ${e.index} stroke:#16a34a,stroke-width:3px`);
    }

    // Merged single diagram (newSrc + deleted nodes/edges + color classes)
    const mergedLines = [newSrc.trimEnd()];
    let mergedEdgeIdx = newParsed.edges.length;
    const mergedDeletedEdgeIndices = [];

    // Re-add deleted edge lines (deduplicated, preserving latest labels on surviving nodes)
    const newNodeIds = new Set(newParsed.nodes.keys());
    const seenDelLines = new Set();
    for (const e of deletedEdges) {
      if (seenDelLines.has(e.rawLine)) continue;
      seenDelLines.add(e.rawLine);
      const cleanDelLine = e.rawLine.replace(FLOW_NODE_RE, (full, id) => {
        if (!newNodeIds.has(id)) return full;
        const lead = full.startsWith(" ") || full.startsWith("|") || full.startsWith(">") ? full[0] : "";
        return `${lead}${id}`;
      });
      mergedLines.push(`    ${cleanDelLine}`);
      const opCount = (cleanDelLine.match(FLOW_EDGE_OP_RE) || []).length;
      for (let k = 0; k < opCount; k++) {
        mergedDeletedEdgeIndices.push(mergedEdgeIdx++);
      }
    }
    // Ensure isolated deleted nodes still appear
    const mergedText = mergedLines.join("\n");
    for (const dn of deletedNodes) {
      const idCheck = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegex(dn.id)}(?:$|[^A-Za-z0-9_-])`, "m");
      if (!idCheck.test(mergedText)) {
        mergedLines.push(`    ${dn.id}${dn.rawShape}`);
      }
    }

    if (addedNodes.length > 0) {
      mergedLines.push(`    classDef vdiffIns ${insStyle}`);
      mergedLines.push(`    class ${addedNodes.map((n) => n.id).join(",")} vdiffIns`);
    }
    if (deletedNodes.length > 0) {
      mergedLines.push(`    classDef vdiffDel ${delStyle}`);
      mergedLines.push(`    class ${deletedNodes.map((n) => n.id).join(",")} vdiffDel`);
    }
    if (modifiedNodes.length > 0) {
      mergedLines.push(`    classDef vdiffMod ${modStyle}`);
      mergedLines.push(`    class ${modifiedNodes.map((n) => n.id).join(",")} vdiffMod`);
    }
    for (const e of addedEdges) {
      mergedLines.push(`    linkStyle ${e.index} stroke:#16a34a,stroke-width:3px`);
    }
    for (const idx of mergedDeletedEdgeIndices) {
      mergedLines.push(`    linkStyle ${idx} stroke:#dc2626,stroke-width:3px,stroke-dasharray:5 3`);
    }

    return {
      oldAnnotated: oldLines.join("\n"),
      newAnnotated: newLines.join("\n"),
      mergedAnnotated: mergedLines.join("\n"),
      summary: {
        addedNodes,
        deletedNodes,
        modifiedNodes,
        addedEdges: addedEdges.length,
        deletedEdges: deletedEdges.length,
      },
    };
  }

  const SEQ_DECL_RE = /^(participant|actor)\s+([A-Za-z0-9_-]+)(?:\s+as\s+(.+))?$/i;
  const SEQ_MSG_OR_NOTE_RE = /(->>|-->>|->|-->|-x|--x|-\)|--\))|^Note\s+/i;
  const SEQ_BLOCK_OPEN_RE = /^(alt|opt|loop|par|critical|break|rect|box)\b/i;
  const SEQ_BLOCK_MID_RE = /^(else|and|option)\b/i;
  const SEQ_BLOCK_END_RE = /^end\b/i;

  function parseSequence(src) {
    const lines = splitLines(src);
    const decls = [];
    const declMap = new Map();
    const body = [];

    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed || /^sequenceDiagram\b/i.test(trimmed)) continue;
      const m = trimmed.match(SEQ_DECL_RE);
      if (m) {
        const id = m[2];
        const label = (m[3] || m[2]).trim();
        decls.push({ id, label, raw: trimmed });
        declMap.set(id, { id, label, raw: trimmed });
      } else {
        body.push(trimmed);
      }
    }
    return { decls, declMap, body };
  }

  function isSafeSequenceHighlightLine(line) {
    if (!line || line.startsWith("%%")) return false;
    if (
      SEQ_BLOCK_OPEN_RE.test(line) ||
      SEQ_BLOCK_MID_RE.test(line) ||
      SEQ_BLOCK_END_RE.test(line) ||
      /^(activate|deactivate|autonumber|title|link|links|create|destroy)\b/i.test(line)
    ) {
      return false;
    }
    return SEQ_MSG_OR_NOTE_RE.test(line);
  }

  function prefixSequenceMessage(line, tag) {
    const idx = line.indexOf(":");
    if (idx === -1) return line;
    return `${line.slice(0, idx + 1)} ${tag} ${line.slice(idx + 1).trim()}`;
  }

  function annotateSequenceDiff(oldSrc, newSrc, dark) {
    const oldParsed = parseSequence(oldSrc);
    const newParsed = parseSequence(newSrc);

    const addedActors = newParsed.decls.filter((d) => !oldParsed.declMap.has(d.id));
    const deletedActors = oldParsed.decls.filter((d) => !newParsed.declMap.has(d.id));

    const ops = diffSequence(oldParsed.body, newParsed.body);
    let addedMsgs = 0;
    let deletedMsgs = 0;

    const delRect = dark ? "rect rgba(239, 68, 68, 0.28)" : "rect rgba(239, 68, 68, 0.18)";
    const insRect = dark ? "rect rgba(34, 197, 94, 0.28)" : "rect rgba(34, 197, 94, 0.20)";

    // Build annotated OLD diagram
    const oldOut = ["sequenceDiagram"];
    for (const d of oldParsed.decls) oldOut.push(`    ${d.raw}`);
    for (const op of ops) {
      if (op.type === "ins") continue;
      if (op.type === "del" && isSafeSequenceHighlightLine(op.value)) {
        deletedMsgs++;
        oldOut.push(`    ${delRect}`);
        oldOut.push(`        ${op.value}`);
        oldOut.push("    end");
      } else {
        oldOut.push(`    ${op.value}`);
      }
    }

    // Build annotated NEW diagram
    const newOut = ["sequenceDiagram"];
    for (const d of newParsed.decls) newOut.push(`    ${d.raw}`);
    for (const op of ops) {
      if (op.type === "del") continue;
      if (op.type === "ins" && isSafeSequenceHighlightLine(op.value)) {
        addedMsgs++;
        newOut.push(`    ${insRect}`);
        newOut.push(`        ${op.value}`);
        newOut.push("    end");
      } else {
        newOut.push(`    ${op.value}`);
      }
    }

    // Build MERGED single sequence diagram (if block keywords remain balanced)
    const mergedOut = ["sequenceDiagram"];
    const seenDecl = new Set();
    for (const d of oldParsed.decls) {
      seenDecl.add(d.id);
      mergedOut.push(`    ${d.raw}`);
    }
    for (const d of newParsed.decls) {
      if (!seenDecl.has(d.id)) {
        seenDecl.add(d.id);
        mergedOut.push(`    ${d.raw}`);
      }
    }

    let blockDepth = 0;
    let blockSafe = true;
    for (const op of ops) {
      const line = op.value;
      if (op.type === "equal") {
        if (SEQ_BLOCK_OPEN_RE.test(line)) blockDepth++;
        else if (SEQ_BLOCK_END_RE.test(line)) blockDepth--;
        mergedOut.push(`    ${line}`);
      } else if (op.type === "del") {
        if (SEQ_BLOCK_OPEN_RE.test(line) || SEQ_BLOCK_MID_RE.test(line) || SEQ_BLOCK_END_RE.test(line)) {
          blockSafe = false;
          continue;
        }
        if (isSafeSequenceHighlightLine(line)) {
          mergedOut.push(`    ${delRect}`);
          mergedOut.push(`        ${prefixSequenceMessage(line, "[削除]")}`);
          mergedOut.push("    end");
        }
      } else if (op.type === "ins") {
        if (SEQ_BLOCK_OPEN_RE.test(line) || SEQ_BLOCK_MID_RE.test(line) || SEQ_BLOCK_END_RE.test(line)) {
          blockSafe = false;
          continue;
        }
        if (isSafeSequenceHighlightLine(line)) {
          mergedOut.push(`    ${insRect}`);
          mergedOut.push(`        ${prefixSequenceMessage(line, "[追加]")}`);
          mergedOut.push("    end");
        }
      }
    }
    if (blockDepth !== 0) blockSafe = false;

    return {
      oldAnnotated: oldOut.join("\n"),
      newAnnotated: newOut.join("\n"),
      mergedAnnotated: blockSafe ? mergedOut.join("\n") : null,
      summary: {
        addedActors,
        deletedActors,
        addedMsgs,
        deletedMsgs,
      },
    };
  }

  function ensureMermaidLoaded() {
    if (window.mermaid && typeof window.mermaid.render === "function") {
      return Promise.resolve(window.mermaid);
    }
    if (!mermaidLoadPromise) {
      mermaidLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = MERMAID_CDN_URL;
        script.async = true;
        script.onload = () => {
          if (window.mermaid && typeof window.mermaid.render === "function") {
            resolve(window.mermaid);
          } else {
            mermaidLoadPromise = null;
            reject(new Error("Mermaid global not available"));
          }
        };
        script.onerror = () => {
          mermaidLoadPromise = null;
          reject(new Error("Mermaid スクリプトの読み込みに失敗しました"));
        };
        document.head.appendChild(script);
      });
    }
    return mermaidLoadPromise;
  }

  function renderMermaidIntoBox(box, forceRerender) {
    if (!box) return;
    if (!forceRerender && box.getAttribute("data-vdiff-mmd-rendered") === "1") return;
    // Skip boxes inside hidden diagram panes, closed <details>, or inactive tabs; they render on open/switch
    const parentPane = box.closest(".vdiff-diagram-pane");
    if (parentPane && !parentPane.classList.contains("is-active")) return;
    const parentDet = box.closest("details");
    if (parentDet && !parentDet.open) return;
    const parentTabBlock = box.closest(".tabbed-block");
    if (parentTabBlock) {
      const tabSet = parentTabBlock.closest(".tabbed-set");
      if (tabSet) {
        const blocks = Array.from(tabSet.querySelectorAll(":scope > .tabbed-content > .tabbed-block"));
        const inputs = Array.from(tabSet.querySelectorAll(":scope > input[type='radio']"));
        const bIdx = blocks.indexOf(parentTabBlock);
        if (bIdx >= 0 && inputs[bIdx] && !inputs[bIdx].checked) return;
      }
    }

    const primarySrc = box.getAttribute("data-vdiff-mermaid") || "";
    const fallbackSrc = box.getAttribute("data-vdiff-mermaid-fallback") || primarySrc;
    if (!primarySrc.trim()) return;

    box.setAttribute("data-vdiff-mmd-rendered", "pending");
    box.innerHTML = '<span style="font-size:0.72rem;color:var(--vdiff-muted);">図を描画中…</span>';

    ensureMermaidLoaded()
      .then((mermaid) => {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "loose",
          theme: isDarkMode() ? "dark" : "default",
        });

        const id1 = `vdiff-mmd-${++mermaidRenderSeq}`;
        return mermaid.render(id1, primarySrc).catch(() => {
          if (fallbackSrc && fallbackSrc !== primarySrc) {
            const id2 = `vdiff-mmd-${++mermaidRenderSeq}`;
            return mermaid.render(id2, fallbackSrc);
          }
          throw new Error("Mermaid render failed");
        });
      })
      .then((result) => {
        box.innerHTML = result.svg;
        box.setAttribute("data-vdiff-mmd-rendered", "1");
      })
      .catch(() => {
        box.setAttribute("data-vdiff-mmd-rendered", "error");
        box.innerHTML = `<div style="width:100%"><div style="font-size:0.7rem;color:var(--vdiff-muted);margin-bottom:0.35rem;">※ オフライン環境等で Mermaid 描画に失敗したためソースを表示しています</div><pre style="margin:0;font-size:0.72rem;"><code>${escapeHtml(fallbackSrc)}</code></pre></div>`;
      });
  }

  function renderVisibleMermaid(container, forceRerender) {
    if (!container) return;

    // Convert any standalone <pre class="mermaid"> (unchanged / added / deleted) into renderable stages
    container.querySelectorAll("pre.mermaid").forEach((pre) => {
      if (pre.closest(".vdiff-mermaid-stage")) return;
      const src = (pre.textContent || "").trim();
      const wrap = document.createElement("div");
      wrap.className = "vdiff-mermaid-single";
      if (pre.classList.contains("vdiff-block-ins")) wrap.classList.add("vdiff-block-ins");
      if (pre.classList.contains("vdiff-block-del")) wrap.classList.add("vdiff-block-del");
      if (pre.getAttribute("data-vdiff-hunk")) wrap.setAttribute("data-vdiff-hunk", "1");

      const stage = document.createElement("div");
      stage.className = "vdiff-mermaid-stage";
      stage.setAttribute("data-vdiff-mermaid", src);
      stage.setAttribute("data-vdiff-mermaid-fallback", src);
      wrap.appendChild(stage);
      pre.replaceWith(wrap);
    });

    container.querySelectorAll("[data-vdiff-mermaid]").forEach((box) => {
      renderMermaidIntoBox(box, forceRerender);
    });
  }

  function buildMermaidDiffElement(oldEl, newEl, stats) {
    const oldSrc = (oldEl.textContent || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    const newSrc = (newEl.textContent || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
    if (oldSrc === newSrc) {
      return newEl.cloneNode(true);
    }
    const lineStats = computeLineStats(oldSrc, newSrc);
    stats.ins += lineStats.ins;
    stats.del += lineStats.del;

    const diagramType = detectMermaidType(newSrc) || detectMermaidType(oldSrc);
    const dark = isDarkMode();

    let title = "Mermaid 図の差分";
    let oldAnnotated = oldSrc;
    let newAnnotated = newSrc;
    let mergedAnnotated = null;
    const chips = [];
    let detailNoteHtml = "";

    if (diagramType === "flowchart") {
      title = "フローチャート差分 (Mermaid)";
      const res = annotateFlowchartDiff(oldSrc, newSrc, dark);
      oldAnnotated = res.oldAnnotated;
      newAnnotated = res.newAnnotated;
      mergedAnnotated = res.mergedAnnotated;
      const s = res.summary;
      if (s.addedNodes.length) {
        chips.push(`<span class="vdiff-badge vdiff-badge--added">+追加ノード: ${escapeHtml(s.addedNodes.map((n) => n.id).join(", "))}</span>`);
      }
      if (s.modifiedNodes.length) {
        chips.push(`<span class="vdiff-badge vdiff-badge--modified">~変更ノード: ${escapeHtml(s.modifiedNodes.map((n) => n.id).join(", "))}</span>`);
      }
      if (s.deletedNodes.length) {
        chips.push(`<span class="vdiff-badge vdiff-badge--deleted">-削除ノード: ${escapeHtml(s.deletedNodes.map((n) => n.id).join(", "))}</span>`);
      }
      if (s.addedEdges || s.deletedEdges) {
        chips.push(`<span class="vdiff-badge vdiff-badge--unchanged">接続線 +${s.addedEdges} / -${s.deletedEdges}</span>`);
      }
      if (s.modifiedNodes.length) {
        const items = s.modifiedNodes
          .map(
            (n) =>
              `<li><strong>${escapeHtml(n.id)}</strong>: <del class="vdiff-del">${escapeHtml(n.oldLabel)}</del> → <ins class="vdiff-ins">${escapeHtml(n.newLabel)}</ins></li>`
          )
          .join("");
        detailNoteHtml = `<div class="vdiff-diagram-note"><strong>ラベルが変更されたノード:</strong><ul>${items}</ul></div>`;
      }
    } else if (diagramType === "sequence") {
      title = "シーケンス図差分 (Mermaid)";
      const res = annotateSequenceDiff(oldSrc, newSrc, dark);
      oldAnnotated = res.oldAnnotated;
      newAnnotated = res.newAnnotated;
      mergedAnnotated = res.mergedAnnotated;
      const s = res.summary;
      if (s.addedActors.length) {
        chips.push(`<span class="vdiff-badge vdiff-badge--added">+追加アクター: ${escapeHtml(s.addedActors.map((a) => a.label).join(", "))}</span>`);
      }
      if (s.deletedActors.length) {
        chips.push(`<span class="vdiff-badge vdiff-badge--deleted">-削除アクター: ${escapeHtml(s.deletedActors.map((a) => a.label).join(", "))}</span>`);
      }
      if (s.addedMsgs) {
        chips.push(`<span class="vdiff-badge vdiff-badge--added">+追加処理 ${s.addedMsgs}件</span>`);
      }
      if (s.deletedMsgs) {
        chips.push(`<span class="vdiff-badge vdiff-badge--deleted">-削除処理 ${s.deletedMsgs}件</span>`);
      }
    }

    const oldLegendText =
      diagramType === "other"
        ? "旧バージョン（Before・変更前）"
        : "旧バージョン（削除・変更前を赤で強調）";
    const newLegendText =
      diagramType === "other"
        ? "新バージョン（After・変更後）"
        : "新バージョン（追加・変更後を緑で強調）";

    const card = document.createElement("div");
    card.className = "vdiff-diagram-card";
    card.setAttribute("data-vdiff-hunk", "1");

    const sourceDiffHtml = renderUnifiedDiff(oldSrc, newSrc, false);

    card.innerHTML = `
      <div class="vdiff-diagram-header">
        <div class="vdiff-diagram-title-wrap">
          <span class="vdiff-diagram-title">${escapeHtml(title)}</span>
          <div class="vdiff-diagram-chips">${chips.join("")}</div>
        </div>
        <div class="vdiff-diagram-tabs" role="tablist">
          <button type="button" class="vdiff-diagram-tab is-active" data-dtab="split">ビジュアル並列比較</button>
          ${mergedAnnotated ? '<button type="button" class="vdiff-diagram-tab" data-dtab="merged">統合図（1枚で色分け）</button>' : ""}
          <button type="button" class="vdiff-diagram-tab" data-dtab="source">Mermaid ソース差分</button>
        </div>
      </div>
      <div class="vdiff-diagram-body">
        <div class="vdiff-diagram-pane is-active" data-dpane="split">
          <div class="vdiff-diagram-legend">
            <span class="vdiff-legend-item"><span class="vdiff-swatch-del"></span>${oldLegendText}</span>
            <span class="vdiff-legend-item"><span class="vdiff-swatch-ins"></span>${newLegendText}</span>
          </div>
          <div class="vdiff-diagram-split">
            <div class="vdiff-diagram-col vdiff-diagram-col--old">
              <div class="vdiff-diagram-col-label">旧バージョン (Before)</div>
              <div class="vdiff-mermaid-stage" data-vdiff-mermaid="${escapeHtml(oldAnnotated)}" data-vdiff-mermaid-fallback="${escapeHtml(oldSrc)}"></div>
            </div>
            <div class="vdiff-diagram-col vdiff-diagram-col--new">
              <div class="vdiff-diagram-col-label">新バージョン (After)</div>
              <div class="vdiff-mermaid-stage" data-vdiff-mermaid="${escapeHtml(newAnnotated)}" data-vdiff-mermaid-fallback="${escapeHtml(newSrc)}"></div>
            </div>
          </div>
          ${detailNoteHtml}
        </div>
        ${
          mergedAnnotated
            ? `<div class="vdiff-diagram-pane" data-dpane="merged">
                <div class="vdiff-diagram-legend">
                  <span class="vdiff-legend-item"><span class="vdiff-swatch-ins"></span>追加（緑）</span>
                  <span class="vdiff-legend-item"><span class="vdiff-swatch-mod"></span>変更（黄）</span>
                  <span class="vdiff-legend-item"><span class="vdiff-swatch-del"></span>削除（赤・破線）</span>
                </div>
                <div class="vdiff-diagram-col">
                  <div class="vdiff-mermaid-stage" data-vdiff-mermaid="${escapeHtml(mergedAnnotated)}" data-vdiff-mermaid-fallback="${escapeHtml(newSrc)}"></div>
                </div>
                ${detailNoteHtml}
              </div>`
            : ""
        }
        <div class="vdiff-diagram-pane" data-dpane="source">
          <div class="vdiff-viewer" style="border-radius:0.35rem;">${sourceDiffHtml}</div>
        </div>
      </div>
    `;

    card.querySelectorAll(".vdiff-diagram-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetTab = btn.getAttribute("data-dtab");
        card.querySelectorAll(".vdiff-diagram-tab").forEach((b) => b.classList.toggle("is-active", b === btn));
        card.querySelectorAll(".vdiff-diagram-pane").forEach((p) => {
          p.classList.toggle("is-active", p.getAttribute("data-dpane") === targetTab);
        });
        renderVisibleMermaid(card, false);
      });
    });

    return card;
  }

  /* --------------------------------------------------------------------------
     Image / SVG Visual Diff Element (Side-by-Side / Slider / Difference Blend)
     -------------------------------------------------------------------------- */
  function isEmojiImg(img) {
    return Boolean(
      img &&
        (img.classList.contains("twemoji") ||
          img.classList.contains("emojione") ||
          img.classList.contains("gemoji"))
    );
  }

  function extractSingleImage(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return null;
    if (el.tagName === "IMG") return isEmojiImg(el) ? null : el;
    if (el.tagName === "P" || el.tagName === "FIGURE") {
      const imgs = el.querySelectorAll("img");
      if (imgs.length === 1 && !isEmojiImg(imgs[0]) && !(el.textContent || "").trim()) {
        return imgs[0];
      }
    }
    return null;
  }

  function buildImageDiffElement(oldImg, newImg, stats) {
    stats.ins++;
    stats.del++;

    const oldUrl = resolveAssetUrl(oldImg);
    const newUrl = resolveAssetUrl(newImg);
    const alt = newImg.getAttribute("alt") || oldImg.getAttribute("alt") || "画像・図";

    const card = document.createElement("div");
    card.className = "vdiff-diagram-card";
    card.setAttribute("data-vdiff-hunk", "1");

    card.innerHTML = `
      <div class="vdiff-diagram-header">
        <div class="vdiff-diagram-title-wrap">
          <span class="vdiff-diagram-title">図・画像差分: ${escapeHtml(alt)}</span>
          <span class="vdiff-badge vdiff-badge--modified">画像更新</span>
        </div>
        <div class="vdiff-diagram-tabs" role="tablist">
          <button type="button" class="vdiff-diagram-tab is-active" data-itab="split">並列比較</button>
          <button type="button" class="vdiff-diagram-tab" data-itab="slider">スライダー比較</button>
          <button type="button" class="vdiff-diagram-tab" data-itab="blend">重ね合わせ差分</button>
        </div>
      </div>
      <div class="vdiff-diagram-body">
        <div class="vdiff-diagram-pane is-active" data-ipane="split">
          <div class="vdiff-diagram-split">
            <div class="vdiff-diagram-col vdiff-diagram-col--old">
              <div class="vdiff-diagram-col-label">旧バージョン (Before)</div>
              <div class="vdiff-img-stage"><img src="${escapeHtml(oldUrl)}" alt="${escapeHtml(alt)} (旧)"></div>
            </div>
            <div class="vdiff-diagram-col vdiff-diagram-col--new">
              <div class="vdiff-diagram-col-label">新バージョン (After)</div>
              <div class="vdiff-img-stage"><img src="${escapeHtml(newUrl)}" alt="${escapeHtml(alt)} (新)"></div>
            </div>
          </div>
        </div>
        <div class="vdiff-diagram-pane" data-ipane="slider">
          <div class="vdiff-img-stage" style="flex-direction:column;">
            <div class="vdiff-slider-wrap">
              <img src="${escapeHtml(oldUrl)}" alt="${escapeHtml(alt)} (旧)">
              <div class="vdiff-slider-overlay" style="clip-path: inset(0 50% 0 0);">
                <img src="${escapeHtml(newUrl)}" alt="${escapeHtml(alt)} (新)">
              </div>
              <div class="vdiff-slider-line" style="left: 50%;"></div>
            </div>
          </div>
          <div class="vdiff-slider-controls">
            <span>← 新バージョン</span>
            <input type="range" min="0" max="100" value="50" aria-label="比較スライダー">
            <span>旧バージョン →</span>
          </div>
        </div>
        <div class="vdiff-diagram-pane" data-ipane="blend">
          <div class="vdiff-img-stage" style="flex-direction:column;">
            <div class="vdiff-blend-wrap">
              <img src="${escapeHtml(oldUrl)}" alt="${escapeHtml(alt)} (旧)">
              <img class="vdiff-blend-top" src="${escapeHtml(newUrl)}" alt="${escapeHtml(alt)} (新)">
            </div>
            <div class="vdiff-diagram-note" style="margin-top:0.65rem;">
              同一部分は黒、差分がある領域ほど明るく色付いて強調表示されます（<code>mix-blend-mode: difference</code>）。
            </div>
          </div>
        </div>
      </div>
    `;

    card.querySelectorAll(".vdiff-diagram-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetTab = btn.getAttribute("data-itab");
        card.querySelectorAll(".vdiff-diagram-tab").forEach((b) => b.classList.toggle("is-active", b === btn));
        card.querySelectorAll(".vdiff-diagram-pane").forEach((p) => {
          p.classList.toggle("is-active", p.getAttribute("data-ipane") === targetTab);
        });
      });
    });

    const sliderInput = card.querySelector('.vdiff-slider-controls input[type="range"]');
    const overlay = card.querySelector(".vdiff-slider-overlay");
    const line = card.querySelector(".vdiff-slider-line");
    if (sliderInput && overlay && line) {
      sliderInput.addEventListener("input", () => {
        const pct = Number(sliderInput.value);
        overlay.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
        line.style.left = `${pct}%`;
      });
    }

    return card;
  }

  /* --------------------------------------------------------------------------
     Rendered HTML Visual Diff Engine (DOM-tree aware, preserves structure)
     -------------------------------------------------------------------------- */
  let tabbedRenderSeq = 0;

  const CONTAINER_TAGS = new Set([
    "DIV",
    "UL",
    "OL",
    "TABLE",
    "THEAD",
    "TBODY",
    "TFOOT",
    "BLOCKQUOTE",
    "DETAILS",
    "DL",
    "SECTION",
    "ARTICLE",
    "FIGURE",
    "FIGCAPTION",
    "MAIN",
    "ASIDE",
    "HEADER",
    "FOOTER",
    "NAV",
    "FORM",
    "FIELDSET",
  ]);

  const BLOCK_CHILD_TAGS = new Set([
    ...CONTAINER_TAGS,
    "P",
    "PRE",
    "HR",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "ADDRESS",
  ]);

  function getSignificantChildren(parent) {
    const out = [];
    for (const node of parent.childNodes) {
      if (node.nodeType === Node.COMMENT_NODE) continue;
      if (node.nodeType === Node.TEXT_NODE && !node.textContent.trim()) {
        continue;
      }
      out.push(node);
    }
    return out;
  }

  function canonicalHtml(html) {
    if (!html) return "";
    return html
      .replace(/\s+id="__span-\d+-\d+"/g, "")
      .replace(/\s+(?:id|name|href)="#?__codelineno-\d+-\d+"/g, "")
      .replace(/\s+(?:id|for|name)="__tabbed_\d+_\d+"/g, "")
      .replace(/\s+name="__tabbed_\d+"/g, "")
      .replace(/\s+data-tabs="\d+:\d+"/g, "")
      .replace(/(<h[1-6]\b[^>]*?\bid="[^"]*?)_\d+"/gi, '$1"')
      .replace(/(<h[1-6]\b[^>]*?)\s+id=""/gi, "$1");
  }

  function nodeSignature(node) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      return canonicalHtml(node.outerHTML);
    }
    return "#TEXT:" + node.textContent;
  }

  function textSimilarity(aText, bText) {
    const a = tokenizeInline((aText || "").trim()).filter((t) => t.trim());
    const b = tokenizeInline((bText || "").trim()).filter((t) => t.trim());
    if (a.length === 0 && b.length === 0) return 1;
    if (a.length === 0 || b.length === 0) return 0;
    const freq = new Map();
    for (const t of a) freq.set(t, (freq.get(t) || 0) + 1);
    let overlap = 0;
    for (const t of b) {
      const c = freq.get(t) || 0;
      if (c > 0) {
        overlap++;
        freq.set(t, c - 1);
      }
    }
    return (2 * overlap) / (a.length + b.length);
  }

  function isMermaidEl(el) {
    return Boolean(el && el.nodeType === Node.ELEMENT_NODE && el.tagName === "PRE" && el.classList.contains("mermaid"));
  }

  function isCodeBlockEl(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (isMermaidEl(el)) return false;
    if (el.tagName === "PRE") return true;
    if (el.tagName === "DIV" && (el.classList.contains("highlight") || el.classList.contains("codehilite"))) {
      return true;
    }
    return false;
  }

  function isDataTableEl(el) {
    return Boolean(
      el &&
        el.nodeType === Node.ELEMENT_NODE &&
        el.tagName === "TABLE" &&
        !el.classList.contains("highlighttable") &&
        !el.classList.contains("vdiff-source-table")
    );
  }

  function isTabbedSetEl(el) {
    return Boolean(
      el &&
        el.nodeType === Node.ELEMENT_NODE &&
        el.tagName === "DIV" &&
        el.classList.contains("tabbed-set")
    );
  }

  function shouldWrapWholeElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = el.tagName;
    if (isDataTableEl(el)) return true;
    if (tag === "DETAILS" || tag === "BLOCKQUOTE" || tag === "FIGURE" || tag === "HR") return true;
    if (tag === "UL" || tag === "OL") {
      if (el.parentElement && el.parentElement.classList.contains("grid")) return false;
      return true;
    }
    if (
      tag === "DIV" &&
      (el.classList.contains("admonition") ||
        el.classList.contains("tabbed-set") ||
        el.classList.contains("highlight") ||
        el.classList.contains("codehilite") ||
        el.classList.contains("grid") ||
        el.classList.contains("footnote"))
    ) {
      return true;
    }
    return false;
  }

  function extractCodeText(el) {
    const codeTd = el.querySelector("td.code pre, td.code code");
    if (codeTd) return codeTd.textContent || "";
    const pre = el.tagName === "PRE" ? el : el.querySelector("pre");
    return (pre ? pre.textContent : el.textContent) || "";
  }

  function extractCodeTitle(el) {
    const fn = el.querySelector(".filename");
    if (fn && fn.textContent.trim()) return fn.textContent.trim();
    return "コードブロック差分";
  }

  function buildCodeBlockDiffElement(oldEl, newEl, stats) {
    const oldLines = splitLines(extractCodeText(oldEl));
    const newLines = splitLines(extractCodeText(newEl));
    if (oldLines.length === newLines.length && oldLines.every((line, idx) => line === newLines[idx])) {
      return newEl.cloneNode(true);
    }
    const ops = diffSequence(oldLines, newLines);

    const wrap = document.createElement("div");
    wrap.className = "vdiff-code-diff";
    wrap.setAttribute("data-vdiff-hunk", "1");

    const header = document.createElement("div");
    header.className = "vdiff-code-diff-header";
    header.textContent = extractCodeTitle(newEl);
    wrap.appendChild(header);

    for (const op of ops) {
      const row = document.createElement("div");
      row.className =
        "vdiff-code-line" +
        (op.type === "ins" ? " is-ins" : op.type === "del" ? " is-del" : "");
      const marker = document.createElement("span");
      marker.className = "vdiff-code-marker";
      marker.textContent = op.type === "ins" ? "+" : op.type === "del" ? "-" : " ";
      const code = document.createElement("span");
      code.textContent = op.value;
      row.appendChild(marker);
      row.appendChild(code);
      wrap.appendChild(row);
      if (op.type === "ins") stats.ins++;
      else if (op.type === "del") stats.del++;
    }
    return wrap;
  }

  function normalizeCellKey(cell) {
    return (cell ? cell.textContent || "" : "").replace(/\s+/g, " ").trim();
  }

  function getTableRowCells(tr) {
    return Array.from(tr.children).filter((el) => el.tagName === "TD" || el.tagName === "TH");
  }

  function getTableHeaderRow(table) {
    const thead = table.querySelector(":scope > thead");
    if (thead) {
      const tr = thead.querySelector(":scope > tr");
      if (tr) return tr;
    }
    return table.querySelector("tr");
  }

  function tableHasHeaderRow(table) {
    const thead = table.querySelector(":scope > thead");
    if (thead && thead.querySelector(":scope > tr")) return true;
    const firstTr = table.querySelector("tr");
    if (!firstTr) return false;
    return getTableRowCells(firstTr).some((c) => c.tagName === "TH");
  }

  function joinCellsText(el) {
    if (!el) return "";
    const cells = el.querySelectorAll("th, td");
    if (cells.length === 0) return el.textContent || "";
    return Array.from(cells)
      .map((c) => (c.textContent || "").trim())
      .filter(Boolean)
      .join(" ");
  }

  function canPairTables(oldTable, newTable) {
    const oldHdr = getTableHeaderRow(oldTable);
    const newHdr = getTableHeaderRow(newTable);
    const oldHdrCells = oldHdr ? getTableRowCells(oldHdr) : [];
    const newHdrCells = newHdr ? getTableRowCells(newHdr) : [];
    if (tableHasHeaderRow(oldTable) && tableHasHeaderRow(newTable)) {
      const oldKeys = oldHdrCells.map((c) => normalizeCellKey(c).toLowerCase()).filter(Boolean);
      const newKeys = new Set(newHdrCells.map((c) => normalizeCellKey(c).toLowerCase()).filter(Boolean));
      for (const k of oldKeys) {
        if (newKeys.has(k)) return true;
      }
    }
    const overallSim = textSimilarity(joinCellsText(oldTable), joinCellsText(newTable));
    if (overallSim >= 0.15) return true;
    if (oldHdrCells.length > 0 && oldHdrCells.length === newHdrCells.length) {
      const hdrSim = textSimilarity(joinCellsText(oldHdr), joinCellsText(newHdr));
      if (hdrSim >= 0.25 || overallSim >= 0.08) return true;
    }
    return false;
  }

  function canPairElements(oldNode, newNode) {
    if (oldNode.nodeType === Node.TEXT_NODE && newNode.nodeType === Node.TEXT_NODE) {
      return textSimilarity(oldNode.textContent, newNode.textContent) >= 0.25;
    }
    if (oldNode.nodeType !== Node.ELEMENT_NODE || newNode.nodeType !== Node.ELEMENT_NODE) {
      return false;
    }
    if (isMermaidEl(oldNode) || isMermaidEl(newNode)) {
      return (
        isMermaidEl(oldNode) &&
        isMermaidEl(newNode) &&
        detectMermaidType(oldNode.textContent) === detectMermaidType(newNode.textContent)
      );
    }
    if (isCodeBlockEl(oldNode) || isCodeBlockEl(newNode)) {
      return isCodeBlockEl(oldNode) && isCodeBlockEl(newNode);
    }
    if (oldNode.tagName !== newNode.tagName) return false;
    if (extractSingleImage(oldNode) && extractSingleImage(newNode)) {
      return true;
    }
    if (isDataTableEl(oldNode) && isDataTableEl(newNode)) {
      return canPairTables(oldNode, newNode);
    }
    if (isTabbedSetEl(oldNode) && isTabbedSetEl(newNode)) {
      return true;
    }
    if (
      oldNode.tagName === "THEAD" ||
      oldNode.tagName === "TBODY" ||
      oldNode.tagName === "TFOOT" ||
      oldNode.tagName === "UL" ||
      oldNode.tagName === "OL" ||
      oldNode.tagName === "SUMMARY"
    ) {
      return true;
    }
    if (
      oldNode.tagName === "P" &&
      oldNode.classList.contains("admonition-title") &&
      newNode.classList.contains("admonition-title")
    ) {
      return true;
    }
    if (oldNode.tagName === "DIV") {
      const oldAdm = oldNode.classList.contains("admonition");
      const newAdm = newNode.classList.contains("admonition");
      if (oldAdm !== newAdm) return false;
      const oldTab = oldNode.classList.contains("tabbed-set");
      const newTab = newNode.classList.contains("tabbed-set");
      if (oldTab !== newTab) return false;
      const oldGrid = oldNode.classList.contains("grid");
      const newGrid = newNode.classList.contains("grid");
      if (oldGrid !== newGrid) return false;
    }
    return textSimilarity(oldNode.textContent, newNode.textContent) >= 0.25;
  }

  function extractInlineAtoms(root) {
    const atoms = [];

    function walk(node, ancestors, linkHref) {
      if (node.nodeType === Node.TEXT_NODE) {
        const tokens = tokenizeInline(node.textContent || "");
        for (const t of tokens) {
          atoms.push({
            kind: "text",
            key: t,
            linkHref,
            text: t,
            ancestors: ancestors.slice(),
          });
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const tag = node.tagName;
      if (tag === "LABEL" && node.classList.contains("task-list-control")) {
        const cb = node.querySelector('input[type="checkbox"]');
        const checkedKey = cb && cb.checked ? "checked" : "unchecked";
        atoms.push({
          kind: "void",
          key: `<TASKBOX:${checkedKey}>`,
          linkHref,
          node: node.cloneNode(true),
          ancestors: ancestors.slice(),
        });
        return;
      }

      if (tag === "BR" || tag === "IMG" || tag === "SVG" || tag === "INPUT") {
        const checkedKey = tag === "INPUT" ? (node.checked ? ":checked" : ":unchecked") : "";
        let voidKey = node.getAttribute("alt") || "";
        if (tag === "IMG") {
          voidKey = `${node.getAttribute("data-vdiff-asset") || node.getAttribute("src") || ""}:${node.getAttribute("alt") || ""}`;
        } else if (tag === "SVG") {
          voidKey = node.outerHTML;
        }
        atoms.push({
          kind: "void",
          key: `<${tag}${checkedKey}:${voidKey}>`,
          linkHref,
          node: node.cloneNode(true),
          ancestors: ancestors.slice(),
        });
        return;
      }

      if (tag === "SPAN" && node.classList.contains("twemoji")) {
        atoms.push({
          kind: "void",
          key: "<ICON:" + (canonicalHtml(node.innerHTML) || node.textContent || "") + ">",
          linkHref,
          node: node.cloneNode(true),
          ancestors: ancestors.slice(),
        });
        return;
      }

      if (node.childNodes.length === 0 && node.className) {
        atoms.push({
          kind: "void",
          key: `<EMPTY:${tag}:${node.className}>`,
          linkHref,
          node: node.cloneNode(true),
          ancestors: ancestors.slice(),
        });
        return;
      }

      const nextHref = tag === "A" ? node.getAttribute("href") || "" : linkHref;
      const nextAnc = ancestors.concat([node.cloneNode(false)]);
      for (const child of node.childNodes) {
        walk(child, nextAnc, nextHref);
      }
    }

    for (const child of root.childNodes) {
      walk(child, [], "");
    }
    return atoms;
  }

  function wrapAtomWithAncestors(atom) {
    let leaf;
    if (atom.kind === "text") {
      leaf = document.createTextNode(atom.text);
    } else {
      leaf = atom.node.cloneNode(true);
    }
    let current = leaf;
    for (let i = atom.ancestors.length - 1; i >= 0; i--) {
      const shell = atom.ancestors[i].cloneNode(false);
      shell.appendChild(current);
      current = shell;
    }
    return current;
  }

  function mergeAdjacentInlineElements(parent) {
    const MERGEABLE = new Set([
      "CODE",
      "STRONG",
      "EM",
      "B",
      "I",
      "A",
      "SUP",
      "SUB",
      "SPAN",
      "MARK",
      "KBD",
      "S",
      "U",
      "SMALL",
      "ABBR",
    ]);
    let node = parent.firstChild;
    while (node && node.nextSibling) {
      const next = node.nextSibling;
      if (
        node.nodeType === Node.ELEMENT_NODE &&
        next.nodeType === Node.ELEMENT_NODE &&
        node.tagName === next.tagName &&
        MERGEABLE.has(node.tagName) &&
        node.getAttribute("href") === next.getAttribute("href") &&
        node.getAttribute("style") === next.getAttribute("style") &&
        node.getAttribute("title") === next.getAttribute("title") &&
        node.className === next.className
      ) {
        while (next.firstChild) node.appendChild(next.firstChild);
        parent.removeChild(next);
        continue;
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        mergeAdjacentInlineElements(node);
      }
      node = node.nextSibling;
    }
    if (node && node.nodeType === Node.ELEMENT_NODE) {
      mergeAdjacentInlineElements(node);
    }
  }

  function diffTextNodes(oldTextNode, newTextNode, stats) {
    const frag = document.createDocumentFragment();
    const ops = diffSequence(
      tokenizeInline(oldTextNode.textContent || ""),
      tokenizeInline(newTextNode.textContent || "")
    );
    let i = 0;
    while (i < ops.length) {
      const type = ops[i].type;
      if (type === "equal") {
        let txt = "";
        while (i < ops.length && ops[i].type === "equal") {
          txt += ops[i].value;
          i++;
        }
        frag.appendChild(document.createTextNode(txt));
      } else {
        const wrapper = document.createElement(type === "ins" ? "ins" : "del");
        wrapper.className = type === "ins" ? "vdiff-ins" : "vdiff-del";
        wrapper.setAttribute("data-vdiff-hunk", "1");
        let txt = "";
        while (i < ops.length && ops[i].type === type) {
          txt += ops[i].value;
          i++;
        }
        wrapper.textContent = txt;
        if (type === "ins") stats.ins++;
        else stats.del++;
        frag.appendChild(wrapper);
      }
    }
    return frag;
  }

  function diffInlineElements(oldEl, newEl, stats) {
    const outEl = newEl.cloneNode(false);
    const oldAtoms = extractInlineAtoms(oldEl);
    const newAtoms = extractInlineAtoms(newEl);
    const ops = diffSequence(
      oldAtoms,
      newAtoms,
      (x, y) => x.key === y.key && (x.linkHref || "") === (y.linkHref || ""),
      (it) => `${it.linkHref || ""}\0${it.key}`
    );

    let i = 0;
    while (i < ops.length) {
      const type = ops[i].type;
      if (type === "equal") {
        const atom = newAtoms[ops[i].newIndex];
        outEl.appendChild(wrapAtomWithAncestors(atom));
        i++;
      } else {
        const wrapper = document.createElement(type === "ins" ? "ins" : "del");
        wrapper.className = type === "ins" ? "vdiff-ins" : "vdiff-del";
        wrapper.setAttribute("data-vdiff-hunk", "1");
        while (i < ops.length && ops[i].type === type) {
          wrapper.appendChild(wrapAtomWithAncestors(ops[i].value));
          i++;
        }
        if (type === "ins") stats.ins++;
        else stats.del++;
        outEl.appendChild(wrapper);
      }
    }
    mergeAdjacentInlineElements(outEl);
    return outEl;
  }

  function markWholeNode(node, type, stats) {
    if (type === "ins") stats.ins++;
    else stats.del++;

    if (node.nodeType !== Node.ELEMENT_NODE) {
      const span = document.createElement(type === "ins" ? "ins" : "del");
      span.className = type === "ins" ? "vdiff-ins" : "vdiff-del";
      span.setAttribute("data-vdiff-hunk", "1");
      span.textContent = node.textContent;
      return span;
    }

    const tag = node.tagName;
    const blockCls = type === "ins" ? "vdiff-block-ins" : "vdiff-block-del";
    const rowCls = type === "ins" ? "vdiff-row-ins" : "vdiff-row-del";
    const cellCls = type === "ins" ? "vdiff-table-cell-ins" : "vdiff-table-cell-del";

    if (tag === "TR") {
      const cloned = node.cloneNode(true);
      cloned.classList.add(rowCls);
      cloned.setAttribute("data-vdiff-hunk", "1");
      return cloned;
    }

    if (tag === "TD" || tag === "TH") {
      const cloned = node.cloneNode(true);
      cloned.classList.add(cellCls);
      cloned.setAttribute("data-vdiff-hunk", "1");
      return cloned;
    }

    if (tag === "THEAD" || tag === "TBODY" || tag === "TFOOT") {
      const cloned = node.cloneNode(true);
      const rows = Array.from(cloned.children).filter((el) => el.tagName === "TR");
      rows.forEach((tr, idx) => {
        tr.classList.add(rowCls);
        if (idx === 0) tr.setAttribute("data-vdiff-hunk", "1");
      });
      if (rows.length === 0) cloned.setAttribute("data-vdiff-hunk", "1");
      return cloned;
    }

    // Wrap <table> without adding any class onto <table> itself so Material's table:not([class]) stays intact
    if (isDataTableEl(node)) {
      const wrap = document.createElement("div");
      wrap.className = `${blockCls} vdiff-table-block`;
      wrap.setAttribute("data-vdiff-hunk", "1");
      wrap.appendChild(node.cloneNode(true));
      return wrap;
    }

    // Wrap composite Material blocks (admonition, details, highlight, tabbed-set, blockquote, list, grid, etc.)
    if (shouldWrapWholeElement(node)) {
      const wrap = document.createElement("div");
      wrap.className = `${blockCls} vdiff-wrap-block`;
      wrap.setAttribute("data-vdiff-hunk", "1");
      wrap.appendChild(node.cloneNode(true));
      return wrap;
    }

    const cloned = node.cloneNode(true);
    cloned.classList.add(blockCls);
    cloned.setAttribute("data-vdiff-hunk", "1");
    return cloned;
  }

  function hasBlockChildren(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    for (const child of el.children) {
      if (BLOCK_CHILD_TAGS.has(child.tagName)) {
        return true;
      }
    }
    return false;
  }

  /* --------------------------------------------------------------------------
     Table-Aware Diff Engine (preserves valid table structure & column alignment)
     -------------------------------------------------------------------------- */
  function hasComplexTableSpans(table) {
    for (const cell of table.querySelectorAll("th, td")) {
      const cs = Number(cell.getAttribute("colspan") || "1");
      const rs = Number(cell.getAttribute("rowspan") || "1");
      if (cs > 1 || rs > 1) return true;
    }
    return false;
  }

  function diffTableCell(oldCell, newCell, stats) {
    if (canonicalHtml(oldCell.outerHTML) === canonicalHtml(newCell.outerHTML)) {
      return newCell.cloneNode(true);
    }
    if (hasBlockChildren(oldCell) || hasBlockChildren(newCell)) {
      const shell = newCell.cloneNode(false);
      shell.appendChild(diffChildNodes(oldCell, newCell, stats));
      return shell;
    }
    return diffInlineElements(oldCell, newCell, stats);
  }

  function buildColumnPlan(oldCells, newCells) {
    const oldKeys = oldCells.map(normalizeCellKey);
    const newKeys = newCells.map(normalizeCellKey);
    const ops = diffSequence(oldKeys, newKeys);
    const plan = [];
    let idx = 0;

    while (idx < ops.length) {
      if (ops[idx].type === "equal") {
        plan.push({ oldIdx: ops[idx].oldIndex, newIdx: ops[idx].newIndex });
        idx++;
        continue;
      }
      const dels = [];
      const ins = [];
      while (idx < ops.length && ops[idx].type === "del") {
        dels.push(ops[idx].oldIndex);
        idx++;
      }
      while (idx < ops.length && ops[idx].type === "ins") {
        ins.push(ops[idx].newIndex);
        idx++;
      }

      if (dels.length === ins.length) {
        for (let k = 0; k < dels.length; k++) {
          plan.push({ oldIdx: dels[k], newIdx: ins[k] });
        }
        continue;
      }

      let jStart = 0;
      for (let i = 0; i < dels.length; i++) {
        let bestJ = -1;
        let bestScore = -1;
        for (let j = jStart; j < ins.length; j++) {
          const score = textSimilarity(oldKeys[dels[i]], newKeys[ins[j]]);
          if (score >= 0.25 && score > bestScore) {
            bestScore = score;
            bestJ = j;
          }
        }
        if (bestJ !== -1) {
          for (let k = jStart; k < bestJ; k++) {
            plan.push({ oldIdx: -1, newIdx: ins[k] });
          }
          plan.push({ oldIdx: dels[i], newIdx: ins[bestJ] });
          jStart = bestJ + 1;
        } else {
          plan.push({ oldIdx: dels[i], newIdx: -1 });
        }
      }
      for (let k = jStart; k < ins.length; k++) {
        plan.push({ oldIdx: -1, newIdx: ins[k] });
      }
    }
    return plan;
  }

  function diffTableRowFallback(oldTr, newTr, stats) {
    const oldCells = getTableRowCells(oldTr);
    const newCells = getTableRowCells(newTr);
    if (oldCells.length === newCells.length) {
      const tr = newTr.cloneNode(false);
      for (let c = 0; c < newCells.length; c++) {
        tr.appendChild(diffTableCell(oldCells[c], newCells[c], stats));
      }
      return tr;
    }
    const localPlan = buildColumnPlan(oldCells, newCells);
    const tr = newTr.cloneNode(false);
    for (const p of localPlan) {
      const oc = p.oldIdx >= 0 ? oldCells[p.oldIdx] : null;
      const nc = p.newIdx >= 0 ? newCells[p.newIdx] : null;
      if (oc && nc) {
        tr.appendChild(diffTableCell(oc, nc, stats));
      } else if (nc) {
        tr.appendChild(markWholeNode(nc, "ins", stats));
      } else if (oc) {
        tr.appendChild(markWholeNode(oc, "del", stats));
      }
    }
    return tr;
  }

  function sharedRowExactMatch(oldTr, newTr, colPlan) {
    const oldCells = getTableRowCells(oldTr);
    const newCells = getTableRowCells(newTr);
    let compared = 0;
    for (const p of colPlan) {
      if (p.oldIdx === -1 || p.newIdx === -1) continue;
      const oc = oldCells[p.oldIdx];
      const nc = newCells[p.newIdx];
      if (!oc || !nc) return false;
      if (canonicalHtml(oc.outerHTML) !== canonicalHtml(nc.outerHTML)) return false;
      compared++;
    }
    return compared > 0;
  }

  function sharedRowSimilarity(oldTr, newTr, colPlan) {
    const oldCells = getTableRowCells(oldTr);
    const newCells = getTableRowCells(newTr);
    const oldParts = [];
    const newParts = [];
    for (const p of colPlan) {
      if (p.oldIdx === -1 || p.newIdx === -1) continue;
      if (oldCells[p.oldIdx]) oldParts.push(oldCells[p.oldIdx].textContent || "");
      if (newCells[p.newIdx]) newParts.push(newCells[p.newIdx].textContent || "");
    }
    if (oldParts.length === 0 && newParts.length === 0) {
      return textSimilarity(joinCellsText(oldTr), joinCellsText(newTr));
    }
    return textSimilarity(oldParts.join(" "), newParts.join(" "));
  }

  function renderDiffTableRowByPlan(oldTr, newTr, colPlan, isHeader, stats) {
    const oldCells = getTableRowCells(oldTr);
    const newCells = getTableRowCells(newTr);
    const hasColAddDel = colPlan.some((p) => p.oldIdx === -1 || p.newIdx === -1);
    if (!hasColAddDel && canonicalHtml(oldTr.outerHTML) === canonicalHtml(newTr.outerHTML)) {
      return newTr.cloneNode(true);
    }
    const maxOld = colPlan.reduce((m, p) => Math.max(m, p.oldIdx), -1);
    const maxNew = colPlan.reduce((m, p) => Math.max(m, p.newIdx), -1);
    if (maxOld >= oldCells.length || maxNew >= newCells.length) {
      return diffTableRowFallback(oldTr, newTr, stats);
    }
    const tr = newTr.cloneNode(false);
    for (const p of colPlan) {
      const oc = p.oldIdx >= 0 ? oldCells[p.oldIdx] : null;
      const nc = p.newIdx >= 0 ? newCells[p.newIdx] : null;
      if (oc && nc) {
        tr.appendChild(diffTableCell(oc, nc, stats));
      } else if (nc) {
        tr.appendChild(markWholeNode(nc, "ins", stats));
      } else if (oc) {
        tr.appendChild(markWholeNode(oc, "del", stats));
      } else {
        const empty = document.createElement(isHeader ? "th" : "td");
        empty.className = "vdiff-table-cell-empty";
        tr.appendChild(empty);
      }
    }
    return tr;
  }

  function renderSingleTableRowByPlan(srcTr, type, colPlan, isHeader, stats) {
    const cells = getTableRowCells(srcTr);
    const tr = srcTr.cloneNode(false);
    tr.classList.add(type === "ins" ? "vdiff-row-ins" : "vdiff-row-del");
    tr.setAttribute("data-vdiff-hunk", "1");
    if (type === "ins") stats.ins++;
    else stats.del++;

    const needsPad = colPlan.some((p) => (type === "ins" ? p.newIdx === -1 : p.oldIdx === -1));
    if (!needsPad) {
      for (const c of cells) tr.appendChild(c.cloneNode(true));
      return tr;
    }

    for (const p of colPlan) {
      const idx = type === "ins" ? p.newIdx : p.oldIdx;
      if (idx >= 0 && idx < cells.length) {
        tr.appendChild(cells[idx].cloneNode(true));
      } else {
        const empty = document.createElement(isHeader ? "th" : "td");
        empty.className = "vdiff-table-cell-empty";
        tr.appendChild(empty);
      }
    }
    return tr;
  }

  function pairTableRows(dels, ins, colPlan, isHeader) {
    if (isHeader && dels.length === 1 && ins.length === 1) {
      return [{ oldRow: dels[0], newRow: ins[0] }];
    }
    const pairs = [];
    let jStart = 0;
    for (let i = 0; i < dels.length; i++) {
      let bestJ = -1;
      let bestScore = -1;
      for (let j = jStart; j < ins.length; j++) {
        const score = sharedRowSimilarity(dels[i], ins[j], colPlan);
        if (score >= 0.25 && score > bestScore) {
          bestScore = score;
          bestJ = j;
        }
      }
      if (bestJ !== -1) {
        for (let k = jStart; k < bestJ; k++) {
          pairs.push({ oldRow: null, newRow: ins[k] });
        }
        pairs.push({ oldRow: dels[i], newRow: ins[bestJ] });
        jStart = bestJ + 1;
      } else {
        pairs.push({ oldRow: dels[i], newRow: null });
      }
    }
    for (let k = jStart; k < ins.length; k++) {
      pairs.push({ oldRow: null, newRow: ins[k] });
    }
    return pairs;
  }

  function diffTableSection(oldSec, newSec, colPlan, isHeader, stats) {
    const outSec = (newSec || oldSec).cloneNode(false);
    const oldRows = oldSec ? Array.from(oldSec.children).filter((el) => el.tagName === "TR") : [];
    const newRows = newSec ? Array.from(newSec.children).filter((el) => el.tagName === "TR") : [];

    if (oldRows.length === 0) {
      for (const r of newRows) {
        outSec.appendChild(renderSingleTableRowByPlan(r, "ins", colPlan, isHeader, stats));
      }
      return outSec;
    }
    if (newRows.length === 0) {
      for (const r of oldRows) {
        outSec.appendChild(renderSingleTableRowByPlan(r, "del", colPlan, isHeader, stats));
      }
      return outSec;
    }

    const ops = diffSequence(oldRows, newRows, (a, b) => sharedRowExactMatch(a, b, colPlan));
    let idx = 0;
    while (idx < ops.length) {
      if (ops[idx].type === "equal") {
        const oldRow = oldRows[ops[idx].oldIndex];
        const newRow = newRows[ops[idx].newIndex];
        outSec.appendChild(renderDiffTableRowByPlan(oldRow, newRow, colPlan, isHeader, stats));
        idx++;
        continue;
      }
      const dels = [];
      const ins = [];
      while (idx < ops.length && ops[idx].type === "del") {
        dels.push(ops[idx].value);
        idx++;
      }
      while (idx < ops.length && ops[idx].type === "ins") {
        ins.push(ops[idx].value);
        idx++;
      }
      const pairs = pairTableRows(dels, ins, colPlan, isHeader);
      for (const pair of pairs) {
        if (pair.oldRow && pair.newRow) {
          outSec.appendChild(renderDiffTableRowByPlan(pair.oldRow, pair.newRow, colPlan, isHeader, stats));
        } else if (pair.oldRow) {
          outSec.appendChild(renderSingleTableRowByPlan(pair.oldRow, "del", colPlan, isHeader, stats));
        } else if (pair.newRow) {
          outSec.appendChild(renderSingleTableRowByPlan(pair.newRow, "ins", colPlan, isHeader, stats));
        }
      }
    }
    return outSec;
  }

  function diffTableElement(oldTable, newTable, stats) {
    // For tables using colspan/rowspan, preserve strict valid table structure
    if (hasComplexTableSpans(oldTable) || hasComplexTableSpans(newTable)) {
      const oldRows = Array.from(oldTable.querySelectorAll("tr"));
      const newRows = Array.from(newTable.querySelectorAll("tr"));
      const sameSpanLayout =
        oldRows.length === newRows.length &&
        oldRows.every((r, i) => {
          const oc = getTableRowCells(r);
          const nc = getTableRowCells(newRows[i]);
          return (
            oc.length === nc.length &&
            oc.every(
              (c, k) =>
                (c.getAttribute("colspan") || "1") === (nc[k].getAttribute("colspan") || "1") &&
                (c.getAttribute("rowspan") || "1") === (nc[k].getAttribute("rowspan") || "1")
            )
          );
        });
      if (!sameSpanLayout) {
        const frag = document.createDocumentFragment();
        frag.appendChild(markWholeNode(oldTable, "del", stats));
        frag.appendChild(markWholeNode(newTable, "ins", stats));
        return frag;
      }
      const shell = newTable.cloneNode(false);
      let rowOffset = 0;
      const diffSpanSection = (oldSec, newSec) => {
        if (!newSec) return;
        const outSec = newSec.cloneNode(false);
        const oRows = oldSec ? Array.from(oldSec.children).filter((el) => el.tagName === "TR") : [];
        const nRows = Array.from(newSec.children).filter((el) => el.tagName === "TR");
        for (let rIdx = 0; rIdx < nRows.length; rIdx++) {
          const oTr = oRows[rIdx];
          const nTr = nRows[rIdx];
          if (oTr) {
            outSec.appendChild(diffTableRowFallback(oTr, nTr, stats));
          } else {
            outSec.appendChild(nTr.cloneNode(true));
          }
          rowOffset++;
        }
        shell.appendChild(outSec);
      };
      const oldCaption = oldTable.querySelector(":scope > caption");
      const newCaption = newTable.querySelector(":scope > caption");
      if (newCaption) {
        shell.appendChild(
          oldCaption && canonicalHtml(oldCaption.outerHTML) !== canonicalHtml(newCaption.outerHTML)
            ? diffInlineElements(oldCaption, newCaption, stats)
            : newCaption.cloneNode(true)
        );
      }
      const newColgroup = newTable.querySelector(":scope > colgroup");
      if (newColgroup) shell.appendChild(newColgroup.cloneNode(true));
      diffSpanSection(oldTable.querySelector(":scope > thead"), newTable.querySelector(":scope > thead"));
      const oBodies = Array.from(oldTable.querySelectorAll(":scope > tbody"));
      const nBodies = Array.from(newTable.querySelectorAll(":scope > tbody"));
      nBodies.forEach((nb, bIdx) => diffSpanSection(oBodies[bIdx] || null, nb));
      diffSpanSection(oldTable.querySelector(":scope > tfoot"), newTable.querySelector(":scope > tfoot"));
      if (rowOffset === 0) {
        shell.appendChild(diffChildNodes(oldTable, newTable, stats));
      }
      return shell;
    }

    const oldHdrRow = getTableHeaderRow(oldTable);
    const newHdrRow = getTableHeaderRow(newTable);
    const oldHdrCells = oldHdrRow ? getTableRowCells(oldHdrRow) : [];
    const newHdrCells = newHdrRow ? getTableRowCells(newHdrRow) : [];
    let colPlan = [];
    if (oldHdrCells.length > 0 && newHdrCells.length > 0) {
      if (tableHasHeaderRow(oldTable) && tableHasHeaderRow(newTable)) {
        colPlan = buildColumnPlan(oldHdrCells, newHdrCells);
      } else {
        // Headerless HTML table: align columns positionally instead of treating row 1 data as column names
        const maxCols = Math.max(oldHdrCells.length, newHdrCells.length);
        for (let c = 0; c < maxCols; c++) {
          colPlan.push({
            oldIdx: c < oldHdrCells.length ? c : -1,
            newIdx: c < newHdrCells.length ? c : -1,
          });
        }
      }
    }

    if (colPlan.length === 0) {
      const shell = newTable.cloneNode(false);
      shell.appendChild(diffChildNodes(oldTable, newTable, stats));
      return shell;
    }

    const outTable = newTable.cloneNode(false);

    const oldCaption = oldTable.querySelector(":scope > caption");
    const newCaption = newTable.querySelector(":scope > caption");
    if (oldCaption && newCaption) {
      outTable.appendChild(
        canonicalHtml(oldCaption.outerHTML) === canonicalHtml(newCaption.outerHTML)
          ? newCaption.cloneNode(true)
          : diffInlineElements(oldCaption, newCaption, stats)
      );
    } else if (oldCaption) {
      outTable.appendChild(markWholeNode(oldCaption, "del", stats));
    } else if (newCaption) {
      outTable.appendChild(markWholeNode(newCaption, "ins", stats));
    }

    const hasColAddDel = colPlan.some((p) => p.oldIdx === -1 || p.newIdx === -1);
    const newColgroup = newTable.querySelector(":scope > colgroup");
    if (!hasColAddDel && newColgroup) {
      outTable.appendChild(newColgroup.cloneNode(true));
    }

    const oldThead = oldTable.querySelector(":scope > thead");
    const newThead = newTable.querySelector(":scope > thead");
    if (oldThead || newThead) {
      outTable.appendChild(diffTableSection(oldThead, newThead, colPlan, true, stats));
    }

    const oldTbodies = Array.from(oldTable.querySelectorAll(":scope > tbody"));
    const newTbodies = Array.from(newTable.querySelectorAll(":scope > tbody"));
    const maxBodies = Math.max(oldTbodies.length, newTbodies.length);
    for (let b = 0; b < maxBodies; b++) {
      outTable.appendChild(diffTableSection(oldTbodies[b] || null, newTbodies[b] || null, colPlan, false, stats));
    }

    const oldTfoot = oldTable.querySelector(":scope > tfoot");
    const newTfoot = newTable.querySelector(":scope > tfoot");
    if (oldTfoot || newTfoot) {
      outTable.appendChild(diffTableSection(oldTfoot, newTfoot, colPlan, false, stats));
    }

    return outTable;
  }

  /* --------------------------------------------------------------------------
     Tabbed Block Diff Engine (pymdownx.tabbed: alternate_style true & false)
     -------------------------------------------------------------------------- */
  function extractTabbedItems(tabSet) {
    const labelsWrap = tabSet.querySelector(":scope > .tabbed-labels");
    const contentWrap = tabSet.querySelector(":scope > .tabbed-content");
    if (labelsWrap && contentWrap) {
      const labels = Array.from(labelsWrap.querySelectorAll(":scope > label"));
      const blocks = Array.from(contentWrap.querySelectorAll(":scope > .tabbed-block"));
      const count = Math.max(labels.length, blocks.length);
      const items = [];
      for (let i = 0; i < count; i++) {
        items.push({
          labelText: labels[i] ? (labels[i].textContent || "").trim() : `Tab ${i + 1}`,
          blockEl: blocks[i] || null,
        });
      }
      return items;
    }

    // Legacy pymdownx.tabbed (alternate_style: false)
    const directLabels = Array.from(tabSet.querySelectorAll(":scope > label"));
    const directContents = Array.from(tabSet.querySelectorAll(":scope > .tabbed-content"));
    const count = Math.max(directLabels.length, directContents.length);
    const items = [];
    for (let i = 0; i < count; i++) {
      items.push({
        labelText: directLabels[i] ? (directLabels[i].textContent || "").trim() : `Tab ${i + 1}`,
        blockEl: directContents[i] || null,
      });
    }
    return items;
  }

  function diffTabbedSetElement(oldSet, newSet, stats) {
    const oldItems = extractTabbedItems(oldSet);
    const newItems = extractTabbedItems(newSet);
    if (oldItems.length === 0 && newItems.length === 0) {
      return newSet.cloneNode(true);
    }

    // Keep intact interactive tabbed-set if all labels & canonical contents are identical (e.g. only IDs shifted)
    if (
      oldItems.length === newItems.length &&
      oldItems.every((o, i) => {
        const n = newItems[i];
        return (
          o.labelText === n.labelText &&
          canonicalHtml(o.blockEl ? o.blockEl.innerHTML : "") ===
            canonicalHtml(n.blockEl ? n.blockEl.innerHTML : "")
        );
      })
    ) {
      return newSet.cloneNode(true);
    }

    const ops = diffSequence(oldItems, newItems, (a, b) => a.labelText === b.labelText, (it) => it.labelText);
    const wrap = document.createElement("div");
    wrap.className = "vdiff-tabbed-diff";

    function appendTabCard(titleHtml, badgeCls, badgeText, bodyNode, panelModCls, isHunk) {
      const card = document.createElement("div");
      card.className = "vdiff-tabbed-item" + (panelModCls ? ` ${panelModCls}` : "");
      if (isHunk) card.setAttribute("data-vdiff-hunk", "1");

      const header = document.createElement("div");
      header.className = "vdiff-tabbed-item-header";
      header.innerHTML = `<span class="vdiff-tabbed-item-title">${titleHtml}</span><span class="vdiff-badge ${badgeCls}">${badgeText}</span>`;
      card.appendChild(header);

      const body = document.createElement("div");
      body.className = "vdiff-tabbed-item-body";
      if (bodyNode) body.appendChild(bodyNode);
      card.appendChild(body);
      wrap.appendChild(card);
    }

    function cloneBlockChildren(blockEl) {
      const frag = document.createDocumentFragment();
      if (!blockEl) return frag;
      for (const child of blockEl.childNodes) {
        frag.appendChild(child.cloneNode(true));
      }
      return frag;
    }

    let idx = 0;
    while (idx < ops.length) {
      if (ops[idx].type === "equal") {
        const oldItem = oldItems[ops[idx].oldIndex];
        const newItem = newItems[ops[idx].newIndex];
        const oldHtml = canonicalHtml(oldItem.blockEl ? oldItem.blockEl.innerHTML : "");
        const newHtml = canonicalHtml(newItem.blockEl ? newItem.blockEl.innerHTML : "");
        if (oldHtml === newHtml) {
          appendTabCard(
            escapeHtml(newItem.labelText),
            "vdiff-badge--unchanged",
            "変更なし",
            cloneBlockChildren(newItem.blockEl),
            "",
            false
          );
        } else {
          const diffFrag =
            oldItem.blockEl && newItem.blockEl
              ? diffChildNodes(oldItem.blockEl, newItem.blockEl, stats)
              : cloneBlockChildren(newItem.blockEl);
          appendTabCard(
            escapeHtml(newItem.labelText),
            "vdiff-badge--modified",
            "変更",
            diffFrag,
            "vdiff-tabbed-item--mod",
            false
          );
        }
        idx++;
        continue;
      }

      const dels = [];
      const ins = [];
      while (idx < ops.length && ops[idx].type === "del") {
        dels.push(ops[idx].value);
        idx++;
      }
      while (idx < ops.length && ops[idx].type === "ins") {
        ins.push(ops[idx].value);
        idx++;
      }

      let jStart = 0;
      for (let i = 0; i < dels.length; i++) {
        let bestJ = -1;
        let bestScore = -1;
        for (let j = jStart; j < ins.length; j++) {
          const oldText = dels[i].blockEl ? dels[i].blockEl.textContent : "";
          const newText = ins[j].blockEl ? ins[j].blockEl.textContent : "";
          const score = Math.max(
            textSimilarity(dels[i].labelText, ins[j].labelText),
            textSimilarity(oldText, newText)
          );
          if (score >= 0.3 && score > bestScore) {
            bestScore = score;
            bestJ = j;
          }
        }
        if (bestJ !== -1) {
          for (let k = jStart; k < bestJ; k++) {
            stats.ins++;
            appendTabCard(
              escapeHtml(ins[k].labelText),
              "vdiff-badge--added",
              "追加",
              cloneBlockChildren(ins[k].blockEl),
              "vdiff-tabbed-item--ins",
              true
            );
          }
          const titleHtml = `<del class="vdiff-del">${escapeHtml(dels[i].labelText)}</del> → <ins class="vdiff-ins">${escapeHtml(ins[bestJ].labelText)}</ins>`;
          stats.ins++;
          stats.del++;
          const diffFrag =
            dels[i].blockEl && ins[bestJ].blockEl
              ? diffChildNodes(dels[i].blockEl, ins[bestJ].blockEl, stats)
              : cloneBlockChildren(ins[bestJ].blockEl);
          appendTabCard(titleHtml, "vdiff-badge--modified", "タブ名変更", diffFrag, "vdiff-tabbed-item--mod", true);
          jStart = bestJ + 1;
        } else {
          stats.del++;
          appendTabCard(
            escapeHtml(dels[i].labelText),
            "vdiff-badge--deleted",
            "削除",
            cloneBlockChildren(dels[i].blockEl),
            "vdiff-tabbed-item--del",
            true
          );
        }
      }
      for (let k = jStart; k < ins.length; k++) {
        stats.ins++;
        appendTabCard(
          escapeHtml(ins[k].labelText),
          "vdiff-badge--added",
          "追加",
          cloneBlockChildren(ins[k].blockEl),
          "vdiff-tabbed-item--ins",
          true
        );
      }
    }

    return wrap;
  }

  function diffPairedElements(oldEl, newEl, stats) {
    if (oldEl.nodeType === Node.TEXT_NODE && newEl.nodeType === Node.TEXT_NODE) {
      return diffTextNodes(oldEl, newEl, stats);
    }

    if (isMermaidEl(oldEl) && isMermaidEl(newEl)) {
      return buildMermaidDiffElement(oldEl, newEl, stats);
    }

    const oldImg = extractSingleImage(oldEl);
    const newImg = extractSingleImage(newEl);
    if (oldImg && newImg) {
      if (resolveAssetUrl(oldImg) === resolveAssetUrl(newImg)) {
        return newEl.cloneNode(true);
      }
      return buildImageDiffElement(oldImg, newImg, stats);
    }

    if (isCodeBlockEl(oldEl) && isCodeBlockEl(newEl)) {
      return buildCodeBlockDiffElement(oldEl, newEl, stats);
    }

    if (isDataTableEl(oldEl) && isDataTableEl(newEl)) {
      return diffTableElement(oldEl, newEl, stats);
    }

    if (isTabbedSetEl(oldEl) && isTabbedSetEl(newEl)) {
      return diffTabbedSetElement(oldEl, newEl, stats);
    }

    if (oldEl.tagName === "TR" && newEl.tagName === "TR") {
      return diffTableRowFallback(oldEl, newEl, stats);
    }

    if ((oldEl.tagName === "TD" || oldEl.tagName === "TH") && oldEl.tagName === newEl.tagName) {
      return diffTableCell(oldEl, newEl, stats);
    }

    if (CONTAINER_TAGS.has(newEl.tagName) || hasBlockChildren(oldEl) || hasBlockChildren(newEl)) {
      const shell = newEl.cloneNode(false);
      shell.appendChild(diffChildNodes(oldEl, newEl, stats));
      return shell;
    }

    return diffInlineElements(oldEl, newEl, stats);
  }

  function pairModificationHunk(dels, ins) {
    const pairs = [];
    let jStart = 0;
    for (let i = 0; i < dels.length; i++) {
      let bestJ = -1;
      let bestScore = -1;
      for (let j = jStart; j < ins.length; j++) {
        if (!canPairElements(dels[i], ins[j])) continue;
        const score = textSimilarity(dels[i].textContent, ins[j].textContent);
        if (score > bestScore) {
          bestScore = score;
          bestJ = j;
        }
      }
      if (bestJ !== -1) {
        for (let k = jStart; k < bestJ; k++) {
          pairs.push({ oldNode: null, newNode: ins[k] });
        }
        pairs.push({ oldNode: dels[i], newNode: ins[bestJ] });
        jStart = bestJ + 1;
      } else {
        pairs.push({ oldNode: dels[i], newNode: null });
      }
    }
    for (let k = jStart; k < ins.length; k++) {
      pairs.push({ oldNode: null, newNode: ins[k] });
    }
    return pairs;
  }

  function diffChildNodes(oldParent, newParent, stats) {
    const frag = document.createDocumentFragment();
    const oldNodes = getSignificantChildren(oldParent);
    const newNodes = getSignificantChildren(newParent);
    const ops = diffSequence(
      oldNodes,
      newNodes,
      (a, b) => nodeSignature(a) === nodeSignature(b),
      nodeSignature
    );

    let idx = 0;
    while (idx < ops.length) {
      if (ops[idx].type === "equal") {
        frag.appendChild(newNodes[ops[idx].newIndex].cloneNode(true));
        idx++;
        continue;
      }

      const dels = [];
      const ins = [];
      while (idx < ops.length && ops[idx].type === "del") {
        dels.push(ops[idx].value);
        idx++;
      }
      while (idx < ops.length && ops[idx].type === "ins") {
        ins.push(ops[idx].value);
        idx++;
      }

      const pairs = pairModificationHunk(dels, ins);
      for (const pair of pairs) {
        if (pair.oldNode && pair.newNode) {
          frag.appendChild(diffPairedElements(pair.oldNode, pair.newNode, stats));
        } else if (pair.oldNode) {
          frag.appendChild(markWholeNode(pair.oldNode, "del", stats));
        } else if (pair.newNode) {
          frag.appendChild(markWholeNode(pair.newNode, "ins", stats));
        }
      }
    }
    return frag;
  }

  function enhanceRenderedDiffDom(root) {
    if (!root) return;

    // 1. Hydrate versioned image assets
    hydrateVersionedImages(root);

    // 2. Wrap content tables in Material's native scrollwrap/table container (keeps table:not([class]) intact)
    root.querySelectorAll("table").forEach((tbl) => {
      if (!isDataTableEl(tbl)) return;
      if (tbl.closest(".md-typeset__table")) return;
      if (tbl.closest(".vdiff-diagram-card")) return;
      const scroll = document.createElement("div");
      scroll.className = "md-typeset__scrollwrap vdiff-table-scroll";
      const inner = document.createElement("div");
      inner.className = "md-typeset__table";
      tbl.parentNode.insertBefore(scroll, tbl);
      inner.appendChild(tbl);
      scroll.appendChild(inner);
    });

    // 3. Auto-open collapsible <details> blocks that contain diffs; lazy-render Mermaid when user opens unchanged ones
    root.querySelectorAll("details").forEach((det) => {
      if (det.querySelector("[data-vdiff-hunk='1']")) {
        det.setAttribute("open", "");
      }
      det.addEventListener("toggle", () => {
        if (det.open) renderVisibleMermaid(det, false);
      });
    });

    // 4. Re-index radio IDs/names on intact .tabbed-set blocks so tab switching works without ID collisions
    root.querySelectorAll(".tabbed-set").forEach((tabSet) => {
      const seq = ++tabbedRenderSeq;
      const groupName = `vdiff-tab-${seq}`;
      const inputs = Array.from(tabSet.querySelectorAll(":scope > input[type='radio']"));
      const labelsWrap = tabSet.querySelector(":scope > .tabbed-labels");
      const labels = labelsWrap
        ? Array.from(labelsWrap.querySelectorAll(":scope > label"))
        : Array.from(tabSet.querySelectorAll(":scope > label"));
      let hasChecked = false;
      inputs.forEach((inp, i) => {
        const newId = `${groupName}-${i + 1}`;
        inp.setAttribute("id", newId);
        inp.setAttribute("name", groupName);
        if (inp.hasAttribute("checked")) hasChecked = true;
        if (labels[i]) labels[i].setAttribute("for", newId);
        inp.addEventListener("change", () => {
          if (inp.checked) renderVisibleMermaid(tabSet, false);
        });
      });
      if (!hasChecked && inputs[0]) {
        inputs[0].setAttribute("checked", "checked");
        inputs[0].checked = true;
      }
    });
  }

  function diffRenderedHtml(oldHtml, newHtml) {
    const parser = new DOMParser();
    const wrapper = document.createElement("div");
    wrapper.className = "vdiff-rendered";
    const stats = { ins: 0, del: 0 };

    if (canonicalHtml(oldHtml || "") === canonicalHtml(newHtml || "")) {
      const newRoot = parser.parseFromString(newHtml || "", "text/html").body;
      while (newRoot.firstChild) wrapper.appendChild(newRoot.firstChild);
      enhanceRenderedDiffDom(wrapper);
      return { element: wrapper, stats };
    }

    const oldRoot = parser.parseFromString(oldHtml || "", "text/html").body;
    const newRoot = parser.parseFromString(newHtml || "", "text/html").body;
    const frag = diffChildNodes(oldRoot, newRoot, stats);
    wrapper.appendChild(frag);
    enhanceRenderedDiffDom(wrapper);
    return { element: wrapper, stats };
  }

  /* --------------------------------------------------------------------------
     UI Rendering & State Management
     -------------------------------------------------------------------------- */
  function formatDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace("T", " ");
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function versionLabel(v) {
    const tagStr = v.tags && v.tags.length ? `[${v.tags.join(", ")}] ` : "";
    const dateStr = formatDate(v.date);
    const rawSubj = v.subject || "";
    const subj = rawSubj.length > 38 ? rawSubj.slice(0, 38) + "…" : rawSubj;
    return `${tagStr}${v.short_sha || ""} (${dateStr}) - ${subj}`;
  }

  function resolveVersionRef(versions, ref) {
    if (!ref) return null;
    const lower = ref.toLowerCase();
    return (
      versions.find((v) => v.sha === ref || v.short_sha.toLowerCase() === lower) ||
      versions.find((v) => (v.tags || []).some((t) => t === ref || t.toLowerCase() === lower)) ||
      null
    );
  }

  let activeThemeObserver = null;

  function normalizeMarkdownForCompare(md) {
    return (md || "")
      .replace(/^\uFEFF/, "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .replace(/\n$/, "");
  }

  function buildRepoLinks(repoUrl, baseVer, targetVer, pagePath, docsRel) {
    if (!repoUrl) return "";
    const isGitHub = /github\.com/i.test(repoUrl);
    const serviceName = isGitHub ? "リポジトリ" : "Gitea";
    const parts = [];

    if (!baseVer.is_working_tree && !targetVer.is_working_tree && baseVer.sha !== targetVer.sha) {
      const baseRef = (baseVer.tags && baseVer.tags[0]) || baseVer.short_sha;
      const targetRef = (targetVer.tags && targetVer.tags[0]) || targetVer.short_sha;
      const compareUrl = `${repoUrl}/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(targetRef)}`;
      parts.push(
        `<a class="vdiff-btn vdiff-btn--primary" href="${escapeHtml(compareUrl)}" target="_blank" rel="noopener noreferrer">${serviceName} で比較を開く (${escapeHtml(baseRef)}...${escapeHtml(targetRef)}) ↗</a>`
      );
    }

    if (!targetVer.is_working_tree && pagePath) {
      const cleanDocsRel = (docsRel === undefined || docsRel === null ? "docs" : String(docsRel)).replace(/^\/+|\/+$/g, "");
      const repoFilePath = cleanDocsRel && cleanDocsRel !== "." ? `${cleanDocsRel}/${pagePath}` : pagePath;
      const encodedFilePath = repoFilePath.split("/").map(encodeURIComponent).join("/");
      const fileUrl = isGitHub
        ? `${repoUrl}/blob/${targetVer.sha}/${encodedFilePath}`
        : `${repoUrl}/src/commit/${targetVer.sha}/${encodedFilePath}`;
      parts.push(
        `<a class="vdiff-btn" href="${escapeHtml(fileUrl)}" target="_blank" rel="noopener noreferrer">${serviceName} で新バージョンを表示 ↗</a>`
      );
    }

    return parts.join("");
  }

  function mountDiffApp(container, data) {
    const versions = data.versions || [];
    if (versions.length === 0) {
      container.innerHTML =
        '<div class="vdiff-card"><div class="vdiff-empty-state">Git コミット履歴が見つかりませんでした。コミットを作成してから <code>mkdocs build</code> または <code>mkdocs serve</code> を実行してください。</div></div>';
      return;
    }

    const params = new URLSearchParams(window.location.search);
    const taggedVersions = versions.filter((v) => v.tags && v.tags.length > 0 && !v.is_working_tree);

    const state = {
      tagsOnly: false,
      showUnchangedFiles: false,
      contextOnly: false,
      mode: ["rendered", "unified", "split"].includes(params.get("mode"))
        ? params.get("mode")
        : "rendered",
      baseSha: "",
      targetSha: "",
      pagePath: params.get("page") || "",
      pagePinned: Boolean(params.get("page")),
      hunkIndex: -1,
    };

    const paramTo = resolveVersionRef(versions, params.get("to"));
    const paramFrom = resolveVersionRef(versions, params.get("from"));

    function getFilteredVersions() {
      if (!state.tagsOnly) return versions;
      const filtered = versions.filter((v) => !v.is_working_tree && v.tags && v.tags.length > 0);
      return filtered.length >= 2 ? filtered : versions;
    }

    function getVersion(sha) {
      return versions.find((v) => v.sha === sha) || versions[0];
    }

    function getBlob(sha) {
      return (sha && data.blobs && data.blobs[sha]) || { markdown: "", html: "" };
    }

    function getPageTitle(path) {
      const found = (data.pages || []).find((p) => p.path === path);
      return found ? found.title : path;
    }

    function computeChangedFiles(baseVer, targetVer) {
      const pathSet = new Set([
        ...Object.keys(baseVer.files || {}),
        ...Object.keys(targetVer.files || {}),
      ]);
      const items = [];
      for (const path of Array.from(pathSet).sort(
        (a, b) => (a !== "index.md") - (b !== "index.md") || a.localeCompare(b)
      )) {
        const oldBlobSha = (baseVer.files || {})[path] || null;
        const newBlobSha = (targetVer.files || {})[path] || null;
        let status = "unchanged";
        let stats = { ins: 0, del: 0 };
        if (!oldBlobSha && newBlobSha) {
          status = "added";
          stats = computeLineStats("", getBlob(newBlobSha).markdown);
        } else if (oldBlobSha && !newBlobSha) {
          status = "deleted";
          stats = computeLineStats(getBlob(oldBlobSha).markdown, "");
        } else if (oldBlobSha !== newBlobSha) {
          const oldBlob = getBlob(oldBlobSha);
          const newBlob = getBlob(newBlobSha);
          const mdChanged =
            normalizeMarkdownForCompare(oldBlob.markdown) !==
            normalizeMarkdownForCompare(newBlob.markdown);
          const lineStats = mdChanged ? computeLineStats(oldBlob.markdown, newBlob.markdown) : { ins: 0, del: 0 };
          const hasLineDiff = lineStats.ins > 0 || lineStats.del > 0;
          const htmlChanged = canonicalHtml(oldBlob.html) !== canonicalHtml(newBlob.html);
          if (hasLineDiff || htmlChanged) {
            status = "modified";
            stats = hasLineDiff ? lineStats : { ins: 1, del: 1 };
          }
        }
        items.push({ path, title: getPageTitle(path), status, stats, oldBlobSha, newBlobSha });
      }
      return items;
    }

    if (paramTo) {
      state.targetSha = paramTo.sha;
    } else if (!paramFrom && !versions[0].is_working_tree && taggedVersions.length >= 2) {
      state.targetSha = taggedVersions[0].sha;
    } else {
      state.targetSha = versions[0].sha;
    }

    if (paramFrom) {
      state.baseSha = paramFrom.sha;
    } else if (!paramTo && !versions[0].is_working_tree && taggedVersions.length >= 2) {
      state.baseSha = taggedVersions[1].sha;
    } else if (versions.length >= 2) {
      const targetIdx = Math.max(
        0,
        versions.findIndex((v) => v.sha === state.targetSha)
      );
      let chosenBase = versions[Math.min(targetIdx + 1, versions.length - 1)].sha;
      // If latest commits have identical docs (e.g. CSS/JS-only commit), prefer the nearest commit with real doc diffs
      if (!paramTo && !versions[0].is_working_tree) {
        const targetVerObj = getVersion(state.targetSha);
        for (let idx = targetIdx + 1; idx < versions.length; idx++) {
          if (computeChangedFiles(versions[idx], targetVerObj).some((f) => f.status !== "unchanged")) {
            chosenBase = versions[idx].sha;
            break;
          }
        }
      }
      state.baseSha = chosenBase;
    } else {
      state.baseSha = versions[0].sha;
    }

    function syncUrl() {
      try {
        const baseVer = getVersion(state.baseSha);
        const targetVer = getVersion(state.targetSha);
        const nextParams = new URLSearchParams();
        nextParams.set(
          "from",
          baseVer.is_working_tree ? baseVer.short_sha : (baseVer.tags && baseVer.tags[0]) || baseVer.short_sha
        );
        nextParams.set(
          "to",
          targetVer.is_working_tree ? targetVer.short_sha : (targetVer.tags && targetVer.tags[0]) || targetVer.short_sha
        );
        if (state.pagePath) nextParams.set("page", state.pagePath);
        nextParams.set("mode", state.mode);
        const newUrl = `${window.location.pathname}?${nextParams.toString()}`;
        window.history.replaceState(null, "", newUrl);
      } catch (_) {}
    }

    function render() {
      const visibleVersions = getFilteredVersions();
      const targetWasFilteredOut = !visibleVersions.some((v) => v.sha === state.targetSha);
      const baseWasFilteredOut = !visibleVersions.some((v) => v.sha === state.baseSha);
      if (targetWasFilteredOut) {
        state.targetSha = visibleVersions[0].sha;
      }
      if (baseWasFilteredOut || (targetWasFilteredOut && state.baseSha === state.targetSha && visibleVersions.length >= 2)) {
        const alt = visibleVersions.find((v) => v.sha !== state.targetSha) || visibleVersions[0];
        state.baseSha = alt.sha;
      }

      const baseVer = getVersion(state.baseSha);
      const targetVer = getVersion(state.targetSha);
      const fileItems = computeChangedFiles(baseVer, targetVer);
      const changedItems = fileItems.filter((f) => f.status !== "unchanged");

      const currentItem = fileItems.find((f) => f.path === state.pagePath) || null;
      if (
        !currentItem ||
        (!state.pagePinned && !state.showUnchangedFiles && currentItem.status === "unchanged" && changedItems.length > 0)
      ) {
        state.pagePath = (changedItems[0] || fileItems[0] || {}).path || "";
      }

      const activeFile = fileItems.find((f) => f.path === state.pagePath) || null;
      const oldBlob = activeFile ? getBlob(activeFile.oldBlobSha) : { markdown: "", html: "" };
      const newBlob = activeFile ? getBlob(activeFile.newBlobSha) : { markdown: "", html: "" };

      const baseOptions = visibleVersions
        .map(
          (v) =>
            `<option value="${escapeHtml(v.sha)}"${v.sha === baseVer.sha ? " selected" : ""}>${escapeHtml(versionLabel(v))}</option>`
        )
        .join("");
      const targetOptions = visibleVersions
        .map(
          (v) =>
            `<option value="${escapeHtml(v.sha)}"${v.sha === targetVer.sha ? " selected" : ""}>${escapeHtml(versionLabel(v))}</option>`
        )
        .join("");

      const statusLabel = {
        added: "追加",
        deleted: "削除",
        modified: "変更",
        unchanged: "変更なし",
      };

      const displayFiles = state.showUnchangedFiles ? fileItems : changedItems;
      const filePillsHtml =
        displayFiles.length > 0
          ? displayFiles
              .map((f) => {
                const activeCls = f.path === state.pagePath ? " is-active" : "";
                const statHtml =
                  f.status !== "unchanged"
                    ? `<span class="vdiff-stat-ins">+${f.stats.ins}</span><span class="vdiff-stat-del">-${f.stats.del}</span>`
                    : "";
                return `<button type="button" class="vdiff-file-pill${activeCls}" data-page="${escapeHtml(f.path)}"><span class="vdiff-badge vdiff-badge--${f.status}">${statusLabel[f.status]}</span><span>${escapeHtml(f.title)}</span>${statHtml}</button>`;
              })
              .join("")
          : '<span style="color: var(--vdiff-muted); font-size: 0.76rem;">選択した2つのバージョン間にドキュメントの差分はありません。</span>';

      const repoLinksHtml = buildRepoLinks(data.gitea_repo_url, baseVer, targetVer, state.pagePath, data.docs_rel);
      const giteaHintHtml = !data.gitea_configured
        ? `<span style="color: var(--vdiff-muted); font-size: 0.7rem;">※ <code>mkdocs.yml</code> の <code>extra.version_diff.gitea_repo_url</code> を設定すると Gitea 比較画面へ直接リンクできます</span>`
        : "";

      let diffNode = null;
      let diffHtml = "";
      let visualStats = { ins: 0, del: 0 };

      if (!activeFile) {
        diffHtml = '<div class="vdiff-empty-state">表示できるドキュメントがありません。</div>';
      } else if (state.mode === "rendered") {
        const res = diffRenderedHtml(oldBlob.html, newBlob.html);
        diffNode = res.element;
        visualStats = res.stats;
        if (activeFile.status === "modified" && visualStats.ins === 0 && visualStats.del === 0) {
          const note = document.createElement("div");
          note.className = "vdiff-info-note";
          note.textContent =
            "※ 見た目・本文テキストに差分はありません（フロントマター、Markdown の空行・整形、HTML コメント等の変更のみ）。詳細は「ソース差分」タブで確認できます。";
          diffNode.insertBefore(note, diffNode.firstChild);
        }
      } else if (state.mode === "unified") {
        diffHtml = renderUnifiedDiff(oldBlob.markdown, newBlob.markdown, state.contextOnly);
        visualStats = computeLineStats(oldBlob.markdown, newBlob.markdown);
      } else {
        diffHtml = renderSideBySideDiff(oldBlob.markdown, newBlob.markdown, state.contextOnly);
        visualStats = computeLineStats(oldBlob.markdown, newBlob.markdown);
      }

      const unitLabel = state.mode === "rendered" ? "箇所" : "行";

      container.innerHTML = `
        <div class="vdiff-root">
          <div class="vdiff-card">
            <div class="vdiff-controls-grid">
              <div class="vdiff-field">
                <label for="vdiff-base"><span class="vdiff-dot-del"></span>比較元（旧バージョン）</label>
                <select id="vdiff-base" class="vdiff-select">${baseOptions}</select>
              </div>
              <button type="button" id="vdiff-swap" class="vdiff-btn" title="旧バージョンと新バージョンを入れ替え">⇄ 入れ替え</button>
              <div class="vdiff-field">
                <label for="vdiff-target"><span class="vdiff-dot-ins"></span>比較先（新バージョン）</label>
                <select id="vdiff-target" class="vdiff-select">${targetOptions}</select>
              </div>
            </div>

            <div class="vdiff-meta-row">
              <span class="vdiff-meta-chip">旧: <strong>${escapeHtml(baseVer.short_sha)}</strong> / ${escapeHtml(baseVer.author)} / ${escapeHtml(formatDate(baseVer.date))}</span>
              <span class="vdiff-meta-chip">新: <strong>${escapeHtml(targetVer.short_sha)}</strong> / ${escapeHtml(targetVer.author)} / ${escapeHtml(formatDate(targetVer.date))}</span>
            </div>

            <div class="vdiff-subcontrols">
              <label class="vdiff-check">
                <input type="checkbox" id="vdiff-tags-only"${state.tagsOnly ? " checked" : ""}${taggedVersions.length < 2 ? " disabled" : ""}>
                タグ付きバージョンのみ表示（${taggedVersions.length}件）
              </label>
              <div class="vdiff-gitea-bar">
                ${repoLinksHtml}
                ${giteaHintHtml}
              </div>
            </div>
          </div>

          <div class="vdiff-card">
            <div class="vdiff-files-header">
              <p class="vdiff-files-title">変更ドキュメント一覧（変更 ${changedItems.length} 件 / 全 ${fileItems.length} 件）</p>
              <label class="vdiff-check" style="font-size: 0.72rem;">
                <input type="checkbox" id="vdiff-show-unchanged"${state.showUnchangedFiles ? " checked" : ""}>
                変更なしのページも表示
              </label>
            </div>
            <div class="vdiff-files-list">${filePillsHtml}</div>
          </div>

          <div>
            <div class="vdiff-toolbar">
              <div class="vdiff-mode-tabs" role="tablist">
                <button type="button" class="vdiff-mode-tab${state.mode === "rendered" ? " is-active" : ""}" data-mode="rendered">レンダリング差分</button>
                <button type="button" class="vdiff-mode-tab${state.mode === "unified" ? " is-active" : ""}" data-mode="unified">ソース差分 (Unified)</button>
                <button type="button" class="vdiff-mode-tab${state.mode === "split" ? " is-active" : ""}" data-mode="split">ソース差分 (Side-by-Side)</button>
              </div>

              <div class="vdiff-toolbar-right">
                <span class="vdiff-legend">
                  <span class="vdiff-legend-item"><span class="vdiff-swatch-ins"></span>追加 <span class="vdiff-stat-ins">+${visualStats.ins}${unitLabel}</span></span>
                  <span class="vdiff-legend-item"><span class="vdiff-swatch-del"></span>削除 <span class="vdiff-stat-del">-${visualStats.del}${unitLabel}</span></span>
                </span>
                ${
                  state.mode !== "rendered"
                    ? `<label class="vdiff-check"><input type="checkbox" id="vdiff-context-only"${state.contextOnly ? " checked" : ""}>変更周辺のみ</label>`
                    : ""
                }
                <button type="button" id="vdiff-prev-hunk" class="vdiff-btn">↑ 前の差分</button>
                <span id="vdiff-hunk-counter" class="vdiff-hunk-counter">0 / 0</span>
                <button type="button" id="vdiff-next-hunk" class="vdiff-btn">↓ 次の差分</button>
              </div>
            </div>
            <div id="vdiff-viewer" class="vdiff-viewer"></div>
          </div>
        </div>
      `;

      const viewerEl = container.querySelector("#vdiff-viewer");
      if (diffNode) {
        viewerEl.appendChild(diffNode);
        renderVisibleMermaid(viewerEl, false);
      } else {
        viewerEl.innerHTML = diffHtml;
      }

      state.hunkIndex = -1;
      const hunks = Array.from(viewerEl.querySelectorAll("[data-vdiff-hunk='1']")).filter(
        (el) => !el.closest(".vdiff-diagram-pane")
      );
      const hunkCounterEl = container.querySelector("#vdiff-hunk-counter");
      if (hunkCounterEl) {
        hunkCounterEl.textContent = `0 / ${hunks.length}`;
      }

      function jumpHunk(delta) {
        if (hunks.length === 0) return;
        hunks.forEach((el) => el.classList.remove("vdiff-hunk-active"));
        state.hunkIndex = (state.hunkIndex + delta + hunks.length) % hunks.length;
        const target = hunks[state.hunkIndex];
        target.classList.add("vdiff-hunk-active");
        if (hunkCounterEl) {
          hunkCounterEl.textContent = `${state.hunkIndex + 1} / ${hunks.length}`;
        }
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }

      const prevBtn = container.querySelector("#vdiff-prev-hunk");
      const nextBtn = container.querySelector("#vdiff-next-hunk");
      if (hunks.length === 0) {
        prevBtn.disabled = true;
        nextBtn.disabled = true;
      } else {
        prevBtn.addEventListener("click", () => jumpHunk(-1));
        nextBtn.addEventListener("click", () => jumpHunk(1));
      }

      container.querySelector("#vdiff-base").addEventListener("change", (e) => {
        state.baseSha = e.target.value;
        state.pagePinned = false;
        syncUrl();
        render();
      });

      container.querySelector("#vdiff-target").addEventListener("change", (e) => {
        state.targetSha = e.target.value;
        state.pagePinned = false;
        syncUrl();
        render();
      });

      container.querySelector("#vdiff-swap").addEventListener("click", () => {
        const tmp = state.baseSha;
        state.baseSha = state.targetSha;
        state.targetSha = tmp;
        state.pagePinned = false;
        syncUrl();
        render();
      });

      container.querySelector("#vdiff-tags-only").addEventListener("change", (e) => {
        state.tagsOnly = e.target.checked;
        state.pagePinned = false;
        render();
      });

      container.querySelector("#vdiff-show-unchanged").addEventListener("change", (e) => {
        state.showUnchangedFiles = e.target.checked;
        render();
      });

      const ctxEl = container.querySelector("#vdiff-context-only");
      if (ctxEl) {
        ctxEl.addEventListener("change", (e) => {
          state.contextOnly = e.target.checked;
          render();
        });
      }

      container.querySelectorAll(".vdiff-file-pill").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.pagePath = btn.getAttribute("data-page");
          state.pagePinned = true;
          syncUrl();
          render();
        });
      });

      container.querySelectorAll(".vdiff-mode-tab").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.mode = btn.getAttribute("data-mode");
          syncUrl();
          render();
        });
      });

      syncUrl();
    }

    // Re-render Mermaid diagrams if user toggles Material light/dark mode (disconnect previous observer on re-mount)
    if (activeThemeObserver) {
      activeThemeObserver.disconnect();
      activeThemeObserver = null;
    }
    if (typeof MutationObserver === "function" && document.body) {
      activeThemeObserver = new MutationObserver(() => {
        if (!container.isConnected) {
          if (activeThemeObserver) {
            activeThemeObserver.disconnect();
            activeThemeObserver = null;
          }
          return;
        }
        if (state.mode === "rendered") {
          render();
        }
      });
      activeThemeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ["data-md-color-scheme"],
      });
    }

    render();
  }

  function injectPageCompareButton(data) {
    const article =
      document.querySelector("article.md-content__inner") ||
      document.querySelector("[role='main'] .rst-content > div") ||
      document.querySelector("[role='main']");
    if (!article || article.querySelector(".vdiff-page-action-bar")) return;
    if (!data || !data.versions || data.versions.length < 2) return;

    const base = getSiteBase();
    const baseUrl = new URL(base + "/", window.location.href);
    let relUrl = window.location.pathname;
    if (relUrl.startsWith(baseUrl.pathname)) {
      relUrl = relUrl.slice(baseUrl.pathname.length);
    }
    try {
      relUrl = decodeURIComponent(relUrl);
    } catch (_) {}
    if (typeof relUrl.normalize === "function") {
      relUrl = relUrl.normalize("NFC");
    }
    relUrl = relUrl.replace(/^\/+/, "");
    const relNoIndex = relUrl.replace(/index\.html$/, "");

    const map = data.url_to_doc || {};
    const docPath =
      map[relNoIndex] ||
      map[relUrl] ||
      (relNoIndex && !relNoIndex.endsWith("/") ? map[relNoIndex + "/"] : null) ||
      (relUrl.endsWith(".html") ? map[relUrl.replace(/\.html$/, "/")] : null) ||
      null;
    if (!docPath) return;

    const diffPage = data.use_directory_urls === false ? "version-diff.html" : "version-diff/";
    const bar = document.createElement("div");
    bar.className = "vdiff-page-action-bar";
    const link = document.createElement("a");
    link.className = "vdiff-page-action";
    link.href = `${base}/${diffPage}?page=${encodeURIComponent(docPath)}`;
    link.textContent = "⇄ このページのバージョン差分を比較";
    bar.appendChild(link);
    article.insertBefore(bar, article.firstChild);
  }

  let cachedDataPromise = null;
  function loadHistoryData() {
    if (!cachedDataPromise) {
      const url = `${getSiteBase()}/assets/version-history.json`;
      cachedDataPromise = fetch(url, { cache: "no-cache" }).then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      });
    }
    return cachedDataPromise;
  }

  function init() {
    const app = document.getElementById("vdiff-app");
    loadHistoryData()
      .then((data) => {
        if (app) {
          mountDiffApp(app, data);
        } else {
          injectPageCompareButton(data);
        }
      })
      .catch((err) => {
        if (app) {
          app.innerHTML = `<div class="vdiff-card"><div class="vdiff-empty-state">バージョン履歴データ（<code>assets/version-history.json</code>）の読み込みに失敗しました: ${escapeHtml(err.message)}</div></div>`;
        }
      });
  }

  if (typeof window.document$ !== "undefined" && typeof window.document$.subscribe === "function") {
    window.document$.subscribe(init);
  } else if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
