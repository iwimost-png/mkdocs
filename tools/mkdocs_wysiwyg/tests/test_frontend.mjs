import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MdeDiff = require('../static/diff.js');
const MdeConvert = require('../static/md-convert.js');

// --- Minimal DOM mock for testing md-convert.js in Node.js ---
function txt(v) {
  return { nodeType: 3, nodeValue: String(v), parentNode: null, previousSibling: null, nextSibling: null };
}

function el(tag, attrs = {}, children = []) {
  const tagName = tag.toUpperCase();
  const attrMap = new Map(Object.entries(attrs));
  const styleObj = {};
  if (attrMap.has('style')) {
    for (const part of String(attrMap.get('style')).split(';')) {
      const idx = part.indexOf(':');
      if (idx > 0) {
        const k = part.slice(0, idx).trim().replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        const v = part.slice(idx + 1).trim();
        styleObj[k] = v;
      }
    }
  }
  const childNodes = children.map((c) => (typeof c === 'string' ? txt(c) : c));
  const node = {
    nodeType: 1,
    tagName,
    style: styleObj,
    childNodes,
    get children() {
      return childNodes.filter((c) => c.nodeType === 1);
    },
    get className() {
      return attrMap.get('class') || '';
    },
    classList: {
      contains(name) {
        return String(attrMap.get('class') || '').split(/\s+/).filter(Boolean).includes(name);
      },
    },
    checked: Boolean(attrs.checked),
    parentNode: null,
    previousSibling: null,
    nextSibling: null,
    getAttribute(name) {
      return attrMap.has(name) ? String(attrMap.get(name)) : null;
    },
    hasAttribute(name) {
      return attrMap.has(name);
    },
    get textContent() {
      return childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
    },
    get outerHTML() {
      const a = [...attrMap.entries()].map(([k, v]) => ` ${k}="${v}"`).join('');
      const inner = childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.outerHTML)).join('');
      return `<${tagName.toLowerCase()}${a}>${inner}</${tagName.toLowerCase()}>`;
    },
    closest(selector) {
      let cur = node;
      while (cur && cur.nodeType === 1) {
        if (matchesSimple(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector(selector) {
      const parts = selector.split(',').map((s) => s.trim());
      const find = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType !== 1) continue;
          if (parts.some((p) => matchesDescendant(c, node, p))) return c;
          const nested = find(c);
          if (nested) return nested;
        }
        return null;
      };
      return find(node);
    },
  };
  for (let i = 0; i < childNodes.length; i++) {
    childNodes[i].parentNode = node;
    childNodes[i].previousSibling = i > 0 ? childNodes[i - 1] : null;
    childNodes[i].nextSibling = i + 1 < childNodes.length ? childNodes[i + 1] : null;
  }
  return node;
}

function matchesSimple(n, sel) {
  if (sel === '[class*="language-"]') return /language-/.test(n.className);
  const tagMatch = /^([a-z0-9]+)/i.exec(sel);
  if (tagMatch && n.tagName !== tagMatch[1].toUpperCase()) return false;
  const clsMatches = [...sel.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  return clsMatches.every((c) => n.classList.contains(c));
}

function matchesDescendant(candidate, root, sel) {
  const chain = sel.split(/\s+/).filter(Boolean);
  if (!matchesSimple(candidate, chain[chain.length - 1])) return false;
  let cur = candidate.parentNode;
  for (let i = chain.length - 2; i >= 0; i--) {
    let found = false;
    while (cur && cur !== root.parentNode) {
      if (matchesSimple(cur, chain[i])) {
        found = true;
        cur = cur.parentNode;
        break;
      }
      cur = cur.parentNode;
    }
    if (!found) return false;
  }
  return true;
}

// ==================== diff.js tests ====================
{
  const same = MdeDiff.diffLines('a\nb\n', 'a\nb\n');
  assert.equal(same.additions, 0);
  assert.equal(same.deletions, 0);
  assert.match(MdeDiff.renderUnifiedHtml('a\nb\n', 'a\nb\n'), /変更はありません/);

  const mod = MdeDiff.diffLines('line1\nold\nline3\n', 'line1\nnew1\nnew2\nline3\n');
  assert.equal(mod.deletions, 1);
  assert.equal(mod.additions, 2);
  const hunks = MdeDiff.buildHunks(mod.ops, 1);
  assert.equal(hunks.length, 1);
  assert.equal(hunks[0].header, '@@ -1,3 +1,4 @@');

  const esc = MdeDiff.renderUnifiedHtml('<a>\n', '<b>\n');
  assert.match(esc, /&lt;a&gt;/);
  assert.match(esc, /&lt;b&gt;/);
  assert.doesNotMatch(esc, /<td><a>/);
}

// ==================== md-convert.js tests ====================
const conv = MdeConvert.createConverter({
  urlToMd: (u, kind) => (kind === 'a' && u === '/guide/getting-started/' ? '../guide/getting-started.md' : u),
  tilde: true,
  attrList: true,
  headingSuffix: () => ' { #custom-id }',
});

// Paragraphs, inline formatting, tilde escaping, sentinel BR
{
  const p = el('p', {}, [
    'Hello ',
    el('strong', {}, ['bold']),
    ' ',
    el('em', {}, ['italic']),
    ' ',
    el('del', {}, ['gone']),
    ' ',
    el('code', {}, ['x = 1']),
    ' and ~~literal~~',
    el('br'),
  ]);
  assert.equal(
    conv.blockToMd(p),
    'Hello **bold** *italic* ~~gone~~ `x = 1` and \\~\\~literal\\~\\~'
  );
}

// Explicit double BR is not stripped as sentinel
{
  const p = el('p', {}, ['Line 1', el('br'), 'Line 2', el('br')]);
  assert.equal(conv.blockToMd(p), 'Line 1  \nLine 2');
}

// Heading with suffix and stripped permalink
{
  const h2 = el('h2', { id: 'sec' }, ['見出し', el('a', { class: 'headerlink', href: '#sec' }, ['¶'])]);
  assert.equal(conv.blockToMd(h2), '## 見出し { #custom-id }');
}

// Task list: checked AND unchecked (critical fix verification!)
{
  const ul = el('ul', { class: 'task-list' }, [
    el('li', { class: 'task-list-item' }, [
      el('label', { class: 'task-list-control' }, [
        Object.assign(el('input', { type: 'checkbox', checked: 'checked' }), { checked: true }),
        el('span', { class: 'task-list-indicator' }),
      ]),
      ' Done task',
    ]),
    el('li', { class: 'task-list-item' }, [
      el('label', { class: 'task-list-control' }, [
        // attribute still present but live .checked is false!
        Object.assign(el('input', { type: 'checkbox', checked: 'checked' }), { checked: false }),
        el('span', { class: 'task-list-indicator' }),
      ]),
      ' Unchecked task',
    ]),
  ]);
  assert.equal(conv.blockToMd(ul), '- [x] Done task\n- [ ] Unchecked task');
}

// Table with alignment, empty cell, pipe escaping, sentinel BR
{
  const tbl = el('table', {}, [
    el('thead', {}, [
      el('tr', {}, [
        el('th', { style: 'text-align: left;' }, ['Col A']),
        el('th', { style: 'text-align: center;' }, ['Col B']),
        el('th', { style: 'text-align: right;' }, ['Col C']),
      ]),
    ]),
    el('tbody', {}, [
      el('tr', {}, [
        el('td', {}, ['a|b', el('br')]),
        el('td', {}, []),
        el('td', {}, ['123']),
      ]),
    ]),
  ]);
  assert.equal(
    conv.blockToMd(tbl),
    '| Col A | Col B | Col C |\n| :--- | :---: | ---: |\n| a\\|b |  | 123 |'
  );
}

// Images: attr_list, upload token, and attrList: false HTML fallback
{
  const imgPx = el('img', { src: '../images/a.svg', alt: '図', width: '320' });
  assert.equal(conv.blockToMd(imgPx), '![図](../images/a.svg){ width="320" }');

  const imgPct = el('img', { src: '../images/a.svg', alt: '図', style: 'width: 50%' });
  assert.equal(conv.blockToMd(imgPct), '![図](../images/a.svg){ style="width: 50%" }');

  const imgUp = el('img', { src: 'data:image/png;base64,AAA', 'data-mde-upload': 'abc123', alt: 'new' });
  assert.equal(conv.blockToMd(imgUp), '![new](mde-upload:abc123)');

  const noAttrConv = MdeConvert.createConverter({ attrList: false });
  assert.equal(noAttrConv.blockToMd(imgPx), '<img src="../images/a.svg" alt="図" width="320">');
}

// Code block with highlighttable (linenums + filename) — MUST ignore td.linenos!
{
  const codeBlock = el('div', { class: 'language-python highlight' }, [
    el('table', { class: 'highlighttable' }, [
      el('tr', {}, [
        el('th', { colspan: '2', class: 'filename' }, [el('span', { class: 'filename' }, ['hello.py'])]),
      ]),
      el('tr', {}, [
        el('td', { class: 'linenos' }, [
          el('div', { class: 'linenodiv' }, [el('pre', {}, ['1\n2\n'])]),
        ]),
        el('td', { class: 'code' }, [
          el('div', {}, [el('pre', {}, [el('code', {}, ['print("hi")\nreturn 0\n'])])]),
        ]),
      ]),
    ]),
  ]);
  assert.equal(
    conv.blockToMd(codeBlock),
    '```python title="hello.py" linenums="1"\nprint("hi")\nreturn 0\n```'
  );
}

// Mermaid pre
{
  const mer = el('pre', { class: 'mermaid' }, [el('code', {}, ['flowchart LR\n  A --> B'])]);
  assert.equal(conv.blockToMd(mer), '```mermaid\nflowchart LR\n  A --> B\n```');
}

// Admonition & Details
{
  const adm = el('div', { class: 'admonition warning' }, [
    el('p', { class: 'admonition-title' }, ['注意']),
    el('p', {}, ['気をつけてください。']),
  ]);
  assert.equal(conv.blockToMd(adm), '!!! warning "注意"\n    気をつけてください。');

  const detClosed = el('details', { class: 'info', 'data-mde-open': 'false', open: '' }, [
    el('summary', {}, ['詳細']),
    el('p', {}, ['中身']),
  ]);
  assert.equal(conv.blockToMd(detClosed), '??? info "詳細"\n    中身');

  const detOpen = el('details', { class: 'tip', 'data-mde-open': 'true', open: '' }, [
    el('summary', {}, ['ヒント']),
    el('p', {}, ['展開済み']),
  ]);
  assert.equal(conv.blockToMd(detOpen), '???+ tip "ヒント"\n    展開済み');
}

// Links & Footnote refs
{
  const p = el('p', {}, [
    el('a', { href: '/guide/getting-started/' }, ['はじめに']),
    el('sup', { 'data-mde-fn': '1' }, [el('a', { class: 'footnote-ref', href: '#fn:1' }, ['1'])]),
  ]);
  assert.equal(conv.blockToMd(p), '[はじめに](../guide/getting-started.md)[^1]');
}

console.log('All frontend unit tests passed!');
