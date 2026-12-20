/*
 * HTML -> Markdown converter used by the MkDocs WYSIWYG editor.
 *
 * Only blocks that the user actually changed are converted; untouched blocks
 * keep their original Markdown source verbatim (see editor.js).  The output
 * targets Python-Markdown + the extensions configured in mkdocs.yml
 * (tables, attr_list, footnotes, pymdownx.tasklist, pymdownx.tilde, ...).
 */
(function (global) {
  'use strict';

  const BLOCK_TAGS = new Set([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'TABLE', 'BLOCKQUOTE',
    'PRE', 'HR', 'DIV', 'DL', 'DETAILS', 'FIGURE', 'SECTION',
  ]);
  const SKIP_CLASSES = ['headerlink', 'md-clipboard', 'mde-ui', 'task-list-control', 'linenos', 'linenodiv'];
  const SENTINEL_PARENTS = new Set(['P', 'LI', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'DIV']);

  function hasClass(el, name) {
    if (!el || !el.classList) return false;
    return el.classList.contains(name);
  }

  function getClasses(el) {
    return String((el && el.className) || '').trim().split(/\s+/).filter(Boolean);
  }

  function shouldSkip(el) {
    return SKIP_CLASSES.some((c) => hasClass(el, c));
  }

  function escapeHtmlAttr(v) {
    return String(v)
      .replace(/&/g, '&amp;')
      .replace(/"/g, '&quot;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function escapeText(text, escapeTilde) {
    let out = String(text)
      .replace(/\u00a0/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/([*`\[\]])/g, '\\$1')
      .replace(/(^|[^\w])_|_(?=[^\w]|$)/g, (m) => m.replace('_', '\\_'))
      .replace(/<(?=[A-Za-z\/!?])/g, '&lt;');
    if (escapeTilde !== false) {
      out = out.replace(/~~/g, '\\~\\~');
    }
    return out;
  }

  // Escape characters that would turn the start of a line into block syntax.
  function escapeLineStarts(md) {
    return md
      .split('\n')
      .map((line) =>
        line
          .replace(/^(\s*)([#>+])/, '$1\\$2')
          .replace(/^(\s*)-(\s|$)/, '$1\\-$2')
          .replace(/^(\s*)(\d+)\.(\s)/, '$1$2\\.$3')
          .replace(/^(\s*)(!!!|\?\?\?|===)/, (m, sp, mk) => sp + '\\' + mk)
      )
      .join('\n');
  }

  function wrapInline(inner, mark) {
    if (!inner.trim()) return inner;
    const lead = inner.match(/^\s*/)[0];
    const trail = inner.match(/\s*$/)[0];
    return lead + mark + inner.trim() + mark + trail;
  }

  function codeSpan(text) {
    text = text.replace(/\u00a0/g, ' ');
    const runs = text.match(/`+/g) || [];
    const longest = runs.reduce((n, r) => Math.max(n, r.length), 0);
    const fence = '`'.repeat(longest + 1);
    const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
    return fence + pad + text + pad + fence;
  }

  function quoteAttr(v) {
    return '"' + String(v).replace(/"/g, '&quot;') + '"';
  }

  function isSentinelBr(br) {
    const parent = br.parentNode;
    if (!parent || parent.nodeType !== 1 || !SENTINEL_PARENTS.has(parent.tagName)) return false;
    // Check there are no meaningful nodes after this <br>
    let cur = br.nextSibling;
    while (cur) {
      if (cur.nodeType === 3 && cur.nodeValue.trim() !== '') return false;
      if (cur.nodeType === 1 && !shouldSkip(cur)) return false;
      cur = cur.nextSibling;
    }
    // Check immediately preceding meaningful node is not another <br>
    cur = br.previousSibling;
    while (cur) {
      if (cur.nodeType === 3 && cur.nodeValue === '') {
        cur = cur.previousSibling;
        continue;
      }
      if (cur.nodeType === 1 && shouldSkip(cur)) {
        cur = cur.previousSibling;
        continue;
      }
      if (cur.nodeType === 1 && cur.tagName === 'BR') return false;
      break;
    }
    return true;
  }

  function createConverter(opts) {
    opts = opts || {};
    const urlToMd = opts.urlToMd || ((u) => u);
    const tilde = opts.tilde !== false;
    const attrList = opts.attrList !== false;
    const headingSuffix = opts.headingSuffix || (() => '');

    function imageMd(img) {
      const rawAlt = img.getAttribute('alt') || '';
      const alt = rawAlt.replace(/([\[\]])/g, '\\$1');
      const upload = img.getAttribute('data-mde-upload');
      const src = upload ? 'mde-upload:' + upload : urlToMd(img.getAttribute('src') || '', 'img');
      const title = img.getAttribute('title');
      const width = img.getAttribute('width');
      const height = img.getAttribute('height');
      const styleWidth = img.style && img.style.width;
      const attrs = [];
      let htmlWidth = '';
      let htmlStyle = '';
      if (styleWidth && /%$/.test(styleWidth)) {
        attrs.push('style=' + quoteAttr('width: ' + styleWidth));
        htmlStyle = 'width: ' + styleWidth;
      } else if (width) {
        attrs.push('width=' + quoteAttr(width));
        htmlWidth = String(width);
      } else if (styleWidth && /px$/.test(styleWidth)) {
        const px = String(parseInt(styleWidth, 10));
        attrs.push('width=' + quoteAttr(px));
        htmlWidth = px;
      }
      if (height) attrs.push('height=' + quoteAttr(height));

      if (!attrList && attrs.length) {
        const parts = ['src="' + escapeHtmlAttr(encodeSpaces(src)) + '"', 'alt="' + escapeHtmlAttr(rawAlt) + '"'];
        if (title) parts.push('title="' + escapeHtmlAttr(title) + '"');
        if (htmlStyle) parts.push('style="' + escapeHtmlAttr(htmlStyle) + '"');
        else if (htmlWidth) parts.push('width="' + escapeHtmlAttr(htmlWidth) + '"');
        if (height) parts.push('height="' + escapeHtmlAttr(height) + '"');
        return '<img ' + parts.join(' ') + '>';
      }

      let md = '![' + alt + '](' + encodeSpaces(src) + (title ? ' ' + quoteAttr(title) : '') + ')';
      if (attrs.length) md += '{ ' + attrs.join(' ') + ' }';
      return md;
    }

    function encodeSpaces(url) {
      return String(url).replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
    }

    function footnoteLabel(el) {
      if (el.getAttribute && el.getAttribute('data-mde-fn')) return el.getAttribute('data-mde-fn');
      const a = el.querySelector && el.querySelector('a.footnote-ref');
      if (a) {
        const m = /#fn:(.+)$/.exec(a.getAttribute('href') || '');
        if (m) return decodeURIComponent(m[1]);
      }
      return null;
    }

    function inlineMd(node, ctx) {
      ctx = ctx || {};
      let out = '';
      Array.from(node.childNodes || []).forEach((child) => {
        out += inlineNode(child, ctx);
      });
      return out;
    }

    function inlineNode(n, ctx) {
      if (n.nodeType === 3) {
        let t = escapeText(n.nodeValue, tilde);
        if (ctx.table) t = t.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
        return t;
      }
      if (n.nodeType !== 1) return '';
      const el = n;
      if (shouldSkip(el)) return '';
      const tag = el.tagName;
      switch (tag) {
        case 'STRONG':
        case 'B':
          return wrapInline(inlineMd(el, ctx), '**');
        case 'EM':
        case 'I':
          return wrapInline(inlineMd(el, ctx), '*');
        case 'DEL':
        case 'S':
        case 'STRIKE':
          return tilde ? wrapInline(inlineMd(el, ctx), '~~') : '<del>' + inlineMd(el, ctx) + '</del>';
        case 'CODE': {
          let text = el.textContent;
          const lang = /(?:^|\s)language-([\w+#.-]+)/.exec(el.className || '');
          if (lang && hasClass(el, 'highlight')) text = '#!' + lang[1] + ' ' + text;
          const span = codeSpan(text);
          return ctx.table ? span.replace(/\|/g, '\\|') : span;
        }
        case 'A': {
          const href = el.getAttribute('href');
          const text = inlineMd(el, ctx);
          if (href == null) return text;
          const title = el.getAttribute('title');
          const target = encodeSpaces(urlToMd(href, 'a'));
          if (!text.trim() && !el.querySelector('img')) return '<' + target + '>';
          return '[' + text + '](' + target + (title ? ' ' + quoteAttr(title) : '') + ')';
        }
        case 'IMG':
          return imageMd(el);
        case 'BR':
          if (isSentinelBr(el)) return '';
          return ctx.table ? '<br>' : '  \n';
        case 'SUP': {
          const label = footnoteLabel(el);
          if (label) return '[^' + label + ']';
          return '<sup>' + inlineMd(el, ctx) + '</sup>';
        }
        case 'INPUT':
          return '';
        case 'SPAN':
        case 'FONT':
        case 'LABEL':
          if (hasClass(el, 'task-list-indicator')) return '';
          return inlineMd(el, ctx);
        case 'SUB':
        case 'KBD':
        case 'MARK':
        case 'U':
        case 'ABBR':
        case 'SMALL':
        case 'INS': {
          const t = tag.toLowerCase();
          return '<' + t + '>' + inlineMd(el, ctx) + '</' + t + '>';
        }
        default:
          if (BLOCK_TAGS.has(tag)) {
            // Block element inside inline context (e.g. pasted <div>): flatten.
            const inner = inlineMd(el, ctx);
            return ctx.table ? inner + '<br>' : inner + '\n';
          }
          return el.outerHTML;
      }
    }

    function inlineBlock(el, ctx) {
      return escapeLineStarts(inlineMd(el, ctx).replace(/^[ \t]+|[ \t]+$/g, '').replace(/\n+$/, ''));
    }

    function headingMd(el) {
      const level = Number(el.tagName[1]);
      const text = inlineMd(el).replace(/\s*\n\s*/g, ' ').trim().replace(/^#+/, (m) => '\\' + m);
      return '#'.repeat(level) + ' ' + text + headingSuffix(el);
    }

    function indent(text, prefix) {
      return text
        .split('\n')
        .map((l) => (l.length ? prefix + l : l))
        .join('\n');
    }

    function findDirectChild(parent, matcher) {
      const children = Array.from(parent.childNodes || []);
      for (let i = 0; i < children.length; i++) {
        const c = children[i];
        if (c.nodeType === 1 && matcher(c)) return c;
      }
      return null;
    }

    function findTaskCheckbox(li) {
      const direct = findDirectChild(li, (c) => c.tagName === 'INPUT' && (c.getAttribute('type') || '').toLowerCase() === 'checkbox');
      if (direct) return direct;
      const label = findDirectChild(li, (c) => c.tagName === 'LABEL');
      if (label) {
        return findDirectChild(label, (c) => c.tagName === 'INPUT' && (c.getAttribute('type') || '').toLowerCase() === 'checkbox');
      }
      return null;
    }

    function listMd(list) {
      const ordered = list.tagName === 'OL';
      let n = parseInt(list.getAttribute('start') || '1', 10) || 1;
      const items = [];
      let loose = false;
      Array.from(list.childNodes || []).forEach((child) => {
        if (child.nodeType !== 1) return;
        if (child.tagName === 'LI') {
          items.push({ li: child, extra: [] });
        } else if (child.tagName === 'UL' || child.tagName === 'OL') {
          // Chrome's indent command can produce <ul><li/><ul>..</ul></ul>
          if (items.length) items[items.length - 1].extra.push(child);
          else items.push({ li: null, extra: [child] });
        }
      });
      const out = [];
      items.forEach((item) => {
        const marker = ordered ? n++ + '.' : '-';
        const pad = ' '.repeat(4);
        const parts = [];
        let inline = '';
        let task = '';
        const blocks = [];
        if (item.li) {
          const input = findTaskCheckbox(item.li);
          if (input) task = Boolean(input.checked) ? '[x] ' : '[ ] ';
          Array.from(item.li.childNodes || []).forEach((c) => {
            if (c.nodeType === 1 && (c.tagName === 'P' || BLOCK_TAGS.has(c.tagName))) {
              if (c.tagName === 'P') loose = true;
              blocks.push(c);
            } else if (!blocks.length) {
              inline += inlineNode(c, {});
            } else if (c.nodeType === 1 || c.nodeValue.trim()) {
              blocks.push(c);
            }
          });
        }
        blocks.push(...item.extra);
        inline = inline.replace(/^\s+|\s+$/g, '');
        const sub = [];
        blocks.forEach((b) => {
          if (b.nodeType !== 1) {
            sub.push(escapeText(b.nodeValue.trim(), tilde));
          } else if (b.tagName === 'P' && !inline && !sub.length) {
            inline = inlineBlock(b, {});
          } else {
            sub.push(blockToMd(b));
          }
        });
        let first = marker + ' ' + task + inline.replace(/\n/g, '\n' + pad);
        if (!inline && !task) first = marker + ' ';
        parts.push(first.replace(/\s+$/, inline || task ? '' : ' ').replace(/ $/, task && !inline ? ' ' : ''));
        sub.forEach((s) => {
          const isList = /^(\s*)([-*+]|\d+\.)\s/.test(s);
          parts.push((loose && !isList ? '\n' : '') + indent(s, pad));
        });
        out.push(parts.join('\n'));
      });
      return out.join(loose ? '\n\n' : '\n');
    }

    function tableMd(table) {
      let rows = [];
      Array.from(table.childNodes || []).forEach((c) => {
        if (c.nodeType !== 1) return;
        if (c.tagName === 'TR') {
          rows.push(c);
        } else if (c.tagName === 'THEAD' || c.tagName === 'TBODY' || c.tagName === 'TFOOT') {
          Array.from(c.childNodes || []).forEach((tr) => {
            if (tr.nodeType === 1 && tr.tagName === 'TR') rows.push(tr);
          });
        }
      });
      if (!rows.length) return '';
      const grid = rows.map((tr) => Array.from(tr.children || tr.childNodes || []).filter((c) => c.nodeType === 1 && (c.tagName === 'TD' || c.tagName === 'TH')));
      const cols = grid.reduce((m, r) => Math.max(m, r.length), 0) || 1;
      const cell = (c) => (c ? inlineMd(c, { table: true }).replace(/\s+/g, ' ').trim() : '');
      const header = grid[0];
      const align = [];
      for (let i = 0; i < cols; i++) {
        const c = header[i];
        const a = c ? (c.style && c.style.textAlign) || c.getAttribute('align') || '' : '';
        align.push(a === 'center' ? ':---:' : a === 'right' ? '---:' : a === 'left' ? ':---' : '---');
      }
      const line = (cells) => '| ' + cells.join(' | ') + ' |';
      const out = [];
      out.push(line(Array.from({ length: cols }, (_, i) => cell(header[i]) || '')));
      out.push(line(align));
      grid.slice(1).forEach((r) => out.push(line(Array.from({ length: cols }, (_, i) => cell(r[i])))));
      return out.join('\n');
    }

    function codeBlockMd(node) {
      const isPre = node.tagName === 'PRE';
      const pre = isPre
        ? node
        : (node.querySelector && (node.querySelector('td.code pre') || node.querySelector('pre'))) || node;
      const wrapper = (!isPre ? node : (node.closest && node.closest('.highlight'))) || node;
      const code = (pre.querySelector && pre.querySelector('code')) || pre;
      const holder = pre.closest ? pre.closest('[class*="language-"]') : null;
      const cls = [code.className || '', pre.className || '', (holder && holder.className) || '', wrapper.className || ''].join(' ');
      const m = /(?:^|\s)language-([\w+#.-]+)/.exec(cls);
      let lang = m ? m[1] : '';
      if (!lang && (hasClass(pre, 'mermaid') || hasClass(node, 'mermaid'))) {
        lang = 'mermaid';
      }
      let title = '';
      if (wrapper.querySelector) {
        const fnEl = wrapper.querySelector('span.filename, th.filename');
        if (fnEl) title = fnEl.textContent.trim();
      }
      let linenums = '';
      if (wrapper.querySelector) {
        const lnEl = wrapper.querySelector('td.linenos .linenodiv pre, td.linenos pre');
        if (lnEl) {
          const first = lnEl.textContent.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
          if (first && /^\d+$/.test(first)) linenums = first;
        }
      }
      const attrs = [];
      if (title) attrs.push('title=' + quoteAttr(title));
      if (linenums) attrs.push('linenums=' + quoteAttr(linenums));
      const info = lang + (attrs.length ? (lang ? ' ' : '') + attrs.join(' ') : '');
      const text = String(code.textContent || '').replace(/\r\n/g, '\n').replace(/\n$/, '');
      const runs = text.match(/^`{3,}/gm) || [];
      const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
      return fence + info + '\n' + text + '\n' + fence;
    }

    function nodesToBlocks(nodes) {
      const parts = [];
      let inlineNodes = [];
      const flush = () => {
        if (!inlineNodes.length) return;
        const fakeParent = { nodeType: 1, tagName: 'P', childNodes: inlineNodes };
        const md = inlineBlock(fakeParent, {});
        if (md.trim()) parts.push(md);
        inlineNodes = [];
      };
      Array.from(nodes).forEach((c) => {
        if (c.nodeType === 1 && shouldSkip(c)) return;
        if (c.nodeType === 1 && BLOCK_TAGS.has(c.tagName)) {
          flush();
          const md = blockToMd(c);
          if (md.trim()) parts.push(md);
        } else {
          inlineNodes.push(c);
        }
      });
      flush();
      return parts.join('\n\n');
    }

    function childrenBlocks(el) {
      return nodesToBlocks(el.childNodes || []);
    }

    function admonitionMd(el) {
      const isDetails = el.tagName === 'DETAILS';
      const classes = getClasses(el);
      const modifiers = [];
      if (classes.includes('inline')) {
        modifiers.push('inline');
        if (classes.includes('end')) modifiers.push('end');
      }
      const skip = new Set(['admonition', 'details', 'inline', 'end']);
      const type = classes.find((c) => !skip.has(c)) || 'note';
      let marker = '!!!';
      if (isDetails) {
        const isOpen = el.hasAttribute && el.hasAttribute('data-mde-open')
          ? el.getAttribute('data-mde-open') === 'true'
          : Boolean(el.hasAttribute && el.hasAttribute('open'));
        marker = isOpen ? '???+' : '???';
      }
      const titleEl = isDetails
        ? findDirectChild(el, (c) => c.tagName === 'SUMMARY')
        : findDirectChild(el, (c) => hasClass(c, 'admonition-title'));
      const headerParts = [marker, type];
      if (modifiers.length) headerParts.push(modifiers.join(' '));
      let header = headerParts.join(' ');
      if (titleEl) {
        const title = inlineMd(titleEl).replace(/\s*\n\s*/g, ' ').trim();
        header += ' ' + quoteAttr(title);
      }
      const bodyNodes = Array.from(el.childNodes || []).filter((c) => c !== titleEl);
      const body = nodesToBlocks(bodyNodes);
      if (!body.trim()) return header;
      return header + '\n' + indent(body, '    ');
    }

    function blockToMd(el) {
      if (el.nodeType === 3) return escapeLineStarts(escapeText(el.nodeValue.trim(), tilde));
      if (el.nodeType !== 1 || shouldSkip(el)) return '';
      const tag = el.tagName;
      if (/^H[1-6]$/.test(tag)) return headingMd(el);
      switch (tag) {
        case 'P':
          return inlineBlock(el, {});
        case 'UL':
        case 'OL':
          return listMd(el);
        case 'TABLE':
          return tableMd(el);
        case 'HR':
          return '---';
        case 'PRE':
          return codeBlockMd(el);
        case 'DETAILS':
          return admonitionMd(el);
        case 'BLOCKQUOTE': {
          const inner = childrenBlocks(el);
          return inner
            .split('\n')
            .map((l) => (l ? '> ' + l : '>'))
            .join('\n');
        }
        case 'BR':
          return '';
        case 'IMG':
          return imageMd(el);
        case 'DIV':
        case 'SECTION':
        case 'FIGURE': {
          if (hasClass(el, 'admonition')) {
            return admonitionMd(el);
          }
          if (hasClass(el, 'md-typeset__scrollwrap') || hasClass(el, 'md-typeset__table')) {
            const t = el.querySelector && el.querySelector('table');
            return t ? tableMd(t) : '';
          }
          if (/(?:^|\s)highlight(?:\s|$)/.test(el.className || '') && el.querySelector && el.querySelector('pre')) {
            return codeBlockMd(el);
          }
          return childrenBlocks(el);
        }
        default:
          if (el.childNodes && el.childNodes.length && !BLOCK_TAGS.has(tag)) return inlineBlock(el, {});
          return el.outerHTML;
      }
    }

    return { blockToMd, inlineMd, tableMd, listMd, admonitionMd, codeBlockMd, childrenBlocks, escapeText };
  }

  const api = { createConverter, escapeText, codeSpan };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else global.MdeConvert = api;
})(typeof window !== 'undefined' ? window : globalThis);
