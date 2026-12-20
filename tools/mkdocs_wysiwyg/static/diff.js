/*
 * Dependency-free unified line diff module for the MkDocs WYSIWYG editor.
 * Works both in the browser (window.MdeDiff) and in Node.js (module.exports).
 */
(function (global) {
  'use strict';

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function splitLines(text) {
    const norm = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (norm === '') return [];
    const lines = norm.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  /**
   * Compute line-level diff ops using prefix/suffix trimming + LCS DP
   * (with a linear fallback when the changed region is huge).
   */
  function diffLines(oldText, newText) {
    const a = splitLines(oldText);
    const b = splitLines(newText);

    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;

    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
      endA--;
      endB--;
    }

    const ops = [];
    for (let i = 0; i < start; i++) {
      ops.push({ type: 'equal', oldLine: i + 1, newLine: i + 1, text: a[i] });
    }

    const midA = a.slice(start, endA);
    const midB = b.slice(start, endB);
    const n = midA.length;
    const m = midB.length;
    let additions = 0;
    let deletions = 0;

    if (n === 0 && m === 0) {
      // identical
    } else if (n === 0) {
      for (let j = 0; j < m; j++) {
        ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midB[j] });
        additions++;
      }
    } else if (m === 0) {
      for (let i = 0; i < n; i++) {
        ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midA[i] });
        deletions++;
      }
    } else if (n * m <= 250000) {
      // LCS DP on the trimmed changed region
      const width = m + 1;
      const dp = new Int32Array((n + 1) * width);
      for (let i = n - 1; i >= 0; i--) {
        const row = i * width;
        const nextRow = (i + 1) * width;
        for (let j = m - 1; j >= 0; j--) {
          if (midA[i] === midB[j]) {
            dp[row + j] = dp[nextRow + j + 1] + 1;
          } else {
            const down = dp[nextRow + j];
            const right = dp[row + j + 1];
            dp[row + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (midA[i] === midB[j]) {
          ops.push({ type: 'equal', oldLine: start + i + 1, newLine: start + j + 1, text: midA[i] });
          i++;
          j++;
        } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
          ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midA[i] });
          deletions++;
          i++;
        } else {
          ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midB[j] });
          additions++;
          j++;
        }
      }
      while (i < n) {
        ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midA[i] });
        deletions++;
        i++;
      }
      while (j < m) {
        ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midB[j] });
        additions++;
        j++;
      }
    } else {
      // Safe fallback for very large edits
      for (let i = 0; i < n; i++) {
        ops.push({ type: 'del', oldLine: start + i + 1, newLine: null, text: midA[i] });
        deletions++;
      }
      for (let j = 0; j < m; j++) {
        ops.push({ type: 'add', oldLine: null, newLine: start + j + 1, text: midB[j] });
        additions++;
      }
    }

    const tailCount = a.length - endA;
    for (let k = 0; k < tailCount; k++) {
      ops.push({
        type: 'equal',
        oldLine: endA + k + 1,
        newLine: endB + k + 1,
        text: a[endA + k],
      });
    }

    // Handle trailing newline difference when content lines match
    if (additions === 0 && deletions === 0) {
      const oldNorm = String(oldText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const newNorm = String(newText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      if (oldNorm !== newNorm) {
        const lastOld = oldNorm.endsWith('\n');
        const lastNew = newNorm.endsWith('\n');
        if (lastOld !== lastNew) {
          ops.push({
            type: lastNew ? 'add' : 'del',
            oldLine: lastOld ? a.length + 1 : null,
            newLine: lastNew ? b.length + 1 : null,
            text: '(末尾の改行)',
          });
          if (lastNew) additions++;
          else deletions++;
        }
      }
    }

    return { ops, additions, deletions };
  }

  function buildHunks(ops, context) {
    if (typeof context !== 'number' || context < 0) context = 3;
    const changeIndices = [];
    for (let i = 0; i < ops.length; i++) {
      if (ops[i].type !== 'equal') changeIndices.push(i);
    }
    if (!changeIndices.length) return [];

    const ranges = [];
    let rs = Math.max(0, changeIndices[0] - context);
    let re = Math.min(ops.length - 1, changeIndices[0] + context);
    for (let k = 1; k < changeIndices.length; k++) {
      const idx = changeIndices[k];
      const nextS = Math.max(0, idx - context);
      const nextE = Math.min(ops.length - 1, idx + context);
      if (nextS <= re + 1) {
        re = nextE;
      } else {
        ranges.push([rs, re]);
        rs = nextS;
        re = nextE;
      }
    }
    ranges.push([rs, re]);

    return ranges.map(([s, e]) => {
      const lines = ops.slice(s, e + 1);
      let oldStart = 0;
      let newStart = 0;
      let oldCount = 0;
      let newCount = 0;
      for (const op of lines) {
        if (op.oldLine != null) {
          if (!oldStart) oldStart = op.oldLine;
          oldCount++;
        }
        if (op.newLine != null) {
          if (!newStart) newStart = op.newLine;
          newCount++;
        }
      }
      const header = '@@ -' + oldStart + ',' + oldCount + ' +' + newStart + ',' + newCount + ' @@';
      return { header, oldStart, oldCount, newStart, newCount, lines };
    });
  }

  function renderUnifiedHtml(oldText, newText, context) {
    const { ops, additions, deletions } = diffLines(oldText, newText);
    if (additions === 0 && deletions === 0) {
      return '<div class="mde-diff-empty">変更はありません</div>';
    }
    const hunks = buildHunks(ops, context);
    const rows = [];
    rows.push(
      '<div class="mde-diff-summary">' +
        '<span class="mde-diff-stat-add">+' + additions + '</span>' +
        '<span class="mde-diff-stat-del">-' + deletions + '</span>' +
      '</div>'
    );
    rows.push('<div class="mde-diff-wrap"><table class="mde-diff-table"><tbody>');
    for (const hunk of hunks) {
      rows.push(
        '<tr class="mde-diff-hunk"><td class="mde-diff-ln">...</td><td class="mde-diff-ln">...</td>' +
          '<td class="mde-diff-sign"></td><td class="mde-diff-code">' + escapeHtml(hunk.header) + '</td></tr>'
      );
      for (const op of hunk.lines) {
        const cls = op.type === 'add' ? 'mde-diff-add' : op.type === 'del' ? 'mde-diff-del' : 'mde-diff-eq';
        const sign = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' ';
        const oldLn = op.oldLine != null ? op.oldLine : '';
        const newLn = op.newLine != null ? op.newLine : '';
        rows.push(
          '<tr class="' + cls + '">' +
            '<td class="mde-diff-ln">' + oldLn + '</td>' +
            '<td class="mde-diff-ln">' + newLn + '</td>' +
            '<td class="mde-diff-sign">' + sign + '</td>' +
            '<td class="mde-diff-code">' + (op.text === '' ? '&nbsp;' : escapeHtml(op.text)) + '</td>' +
          '</tr>'
        );
      }
    }
    rows.push('</tbody></table></div>');
    return rows.join('');
  }

  const api = { diffLines, buildHunks, renderUnifiedHtml, escapeHtml };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else global.MdeDiff = api;
})(typeof window !== 'undefined' ? window : globalThis);
