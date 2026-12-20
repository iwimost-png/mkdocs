/*
 * MkDocs in-browser WYSIWYG editor (Word-like ribbon + per-block source mapping).
 *
 * View mode leaves #mde-root untouched and displays a small floating button bar.
 * Edit mode splits #mde-root on <!--mde:k--> markers produced by hook_impl.py.
 * Only blocks touched by the user are converted back to Markdown; untouched
 * blocks keep their exact original source text (zero-diff invariant).
 */
(function () {
  'use strict';

  const dataEl = document.getElementById('mde-data');
  const rootEl = document.getElementById('mde-root');
  if (!dataEl || !rootEl) return;

  let DATA;
  try {
    DATA = JSON.parse(dataEl.textContent || '{}');
  } catch (err) {
    console.error('mkdocs-wysiwyg: failed to parse #mde-data', err);
    return;
  }

  // Graceful notice if another plugin altered Markdown
  if (DATA.error) {
    const notice = document.createElement('div');
    notice.id = 'mde-fab';
    notice.className = 'mde-ui mde-fab';
    notice.innerHTML = '<span class="mde-notice-pill" title="' + escapeAttr(DATA.error) + '">⚠️ 編集不可</span>';
    document.body.appendChild(notice);
    return;
  }

  if (document.getElementById('mde-fab')) return;

  const ADMONITION_TYPES = [
    'note', 'abstract', 'info', 'tip', 'success', 'question',
    'warning', 'failure', 'danger', 'bug', 'example', 'quote',
  ];
  const EDITABLE_INLINE_KINDS = new Set(['paragraph', 'heading', 'list', 'quote']);
  const VIRTUAL_KINDS = new Set(['footnote', 'linkref', 'abbr', 'comment']);
  const MAX_HISTORY = 80;
  const TOAST_KEY = 'mde-toast';
  const REOPEN_KEY = 'mde-reopen';

  // ----------------------------------------------------------------- helpers
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function escapeAttr(s) {
    return escapeHtml(s);
  }
  function isIme(e) {
    return Boolean(e && (e.isComposing || e.keyCode === 229));
  }
  function isMod(e) {
    return Boolean(e && (e.ctrlKey || e.metaKey) && !e.altKey);
  }
  function posixDir(p) {
    const idx = p.lastIndexOf('/');
    return idx === -1 ? '' : p.slice(0, idx);
  }
  function posixNorm(p) {
    const parts = [];
    for (const seg of String(p || '').replace(/\\/g, '/').split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length && parts[parts.length - 1] !== '..') parts.pop();
        else parts.push('..');
      } else {
        parts.push(seg);
      }
    }
    return parts.join('/');
  }
  function posixJoin(a, b) {
    if (!a) return posixNorm(b);
    return posixNorm(a + '/' + b);
  }
  function relPath(fromDir, toPath) {
    const fromParts = fromDir ? posixNorm(fromDir).split('/').filter(Boolean) : [];
    const toParts = posixNorm(toPath).split('/').filter(Boolean);
    let i = 0;
    while (i < fromParts.length && i < toParts.length && fromParts[i] === toParts[i]) i++;
    const up = fromParts.slice(i).map(() => '..');
    const down = toParts.slice(i);
    return up.concat(down).join('/') || '.';
  }

  function computeSiteBasePath() {
    const pageUrl = String(DATA.pageUrl || '').replace(/^\/+/, '');
    let path = window.location.pathname || '/';
    if (!pageUrl || pageUrl === './') {
      if (path.endsWith('/index.html')) return path.slice(0, -'index.html'.length);
      return path.endsWith('/') ? path : path + '/';
    }
    const cleanUrl = pageUrl.replace(/^\.\//, '');
    if (path.endsWith(cleanUrl)) {
      return path.slice(0, path.length - cleanUrl.length);
    }
    if (path.endsWith(cleanUrl + 'index.html')) {
      return path.slice(0, path.length - (cleanUrl + 'index.html').length);
    }
    if (path.endsWith(cleanUrl + '/')) {
      return path.slice(0, path.length - (cleanUrl + '/').length);
    }
    return '/';
  }

  const SITE_BASE = computeSiteBasePath();
  const PAGES = DATA.pages || {};
  const PAGE_URL_TO_DOC = {};
  const DOC_TO_PAGE_URL = {};
  Object.keys(PAGES).forEach((url) => {
    const normUrl = url === './' ? '' : url.replace(/^\/+/, '');
    PAGE_URL_TO_DOC[normUrl] = PAGES[url];
    PAGE_URL_TO_DOC[normUrl.replace(/\/$/, '')] = PAGES[url];
    DOC_TO_PAGE_URL[PAGES[url]] = normUrl;
  });

  function isExternalOrSpecial(url) {
    return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url);
  }

  function urlToMd(rawUrl, kind) {
    if (!rawUrl) return '';
    const u = String(rawUrl).trim();
    if (!u || u.startsWith('#') || u.startsWith('mde-upload:') || u.startsWith('data:') || u.startsWith('mailto:') || u.startsWith('tel:') || u.startsWith('javascript:')) {
      return u;
    }
    if (/^(?:https?:)?\/\//i.test(u)) return u;
    let parsed;
    try {
      parsed = new URL(u, window.location.href);
    } catch {
      return u;
    }
    if (parsed.origin !== window.location.origin) return u;
    if (!parsed.pathname.startsWith(SITE_BASE)) return u;
    let rel = decodeURIComponent(parsed.pathname.slice(SITE_BASE.length)).replace(/^\/+/, '');
    const suffix = (parsed.search || '') + (parsed.hash || '');
    const curDir = posixDir(DATA.path || '');
    if (kind === 'a') {
      const candidates = [rel, rel.replace(/index\.html$/, ''), rel.replace(/\/$/, ''), rel + '/'];
      for (const c of candidates) {
        if (Object.prototype.hasOwnProperty.call(PAGE_URL_TO_DOC, c)) {
          return relPath(curDir, PAGE_URL_TO_DOC[c]) + suffix;
        }
      }
    }
    return relPath(curDir, rel) + suffix;
  }

  function mdToUrl(mdPath, kind) {
    if (!mdPath) return '';
    const u = String(mdPath).trim();
    if (!u || isExternalOrSpecial(u) || u.startsWith('mde-upload:')) return u;
    const match = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(u);
    const p = match[1] || '';
    const search = match[2] || '';
    const hash = match[3] || '';
    const targetDoc = posixJoin(posixDir(DATA.path || ''), p);
    if (kind === 'a' && Object.prototype.hasOwnProperty.call(DOC_TO_PAGE_URL, targetDoc)) {
      return SITE_BASE + DOC_TO_PAGE_URL[targetDoc] + search + hash;
    }
    return SITE_BASE + targetDoc + search + hash;
  }

  function buildVsCodeUrl(absPath, line) {
    const clean = String(absPath || '').replace(/\\/g, '/');
    const ln = Math.max(1, Number(line) || 1);
    const prefix = clean.startsWith('/') ? 'vscode://file' : 'vscode://file/';
    return encodeURI(prefix + clean) + ':' + ln + ':1';
  }

  function extractHeadingSuffix(rawContent) {
    const firstLine = String(rawContent || '').split('\n')[0] || '';
    const m = /\s(\{[^{}]+\})\s*$/.exec(firstLine);
    return m ? ' ' + m[1] : '';
  }

  function hasExtension(name) {
    return Array.isArray(DATA.extensions) && DATA.extensions.includes(name);
  }

  const converter = window.MdeConvert.createConverter({
    urlToMd,
    tilde: hasExtension('pymdownx.tilde'),
    attrList: hasExtension('attr_list'),
    headingSuffix: (el) => {
      const blkEl = el.closest && el.closest('.mde-block');
      if (!blkEl) return '';
      const blk = state.blocks.find((b) => String(b.uid) === blkEl.getAttribute('data-mde-id'));
      return blk && blk.headingSuffix ? blk.headingSuffix : '';
    },
  });

  function rewriteRenderedUrls(container) {
    container.querySelectorAll('a[href]').forEach((a) => {
      const href = a.getAttribute('href');
      if (href && !isExternalOrSpecial(href)) {
        a.setAttribute('href', mdToUrl(href, 'a'));
      }
    });
    container.querySelectorAll('img[src]').forEach((img) => {
      const src = img.getAttribute('src');
      if (src && !isExternalOrSpecial(src) && !src.startsWith('data:')) {
        if (src.startsWith('mde-upload:')) {
          const id = src.slice('mde-upload:'.length);
          const up = state.uploadStore[id];
          if (up) {
            img.setAttribute('data-mde-upload', id);
            img.setAttribute('src', up.data);
          }
        } else {
          img.setAttribute('src', mdToUrl(src, 'img'));
        }
      }
    });
  }

  // ----------------------------------------------------------------- API client
  async function apiPost(endpoint, body) {
    const res = await fetch(DATA.api + endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MDE-Token': DATA.token,
      },
      body: JSON.stringify(body || {}),
    });
    let payload = {};
    try {
      payload = await res.json();
    } catch {
      payload = {};
    }
    if (!res.ok) {
      const err = new Error(payload.error || 'HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    return payload;
  }

  // ----------------------------------------------------------------- state
  const state = {
    mode: 'view',
    dirty: false,
    blocks: [],
    leading: '',
    nextUid: 1,
    activeUid: null,
    selectedImg: null,
    selectedLink: null,
    lastRange: null,
    uploadStore: {}, // id -> { id, name, data, previewRel }
    undoStack: [],
    redoStack: [],
    typingTimer: null,
    pendingTypingSnap: false,
    origLines: [],
    origFullText: (DATA.prefix || '') + (DATA.body || ''),
    hash: DATA.hash,
    lastSavedImages: [],
    diagnosticsOpen: false,
    headerObserver: null,
  };

  let origRootHtml = '';
  let toolbarEl = null;
  let fabEl = null;
  let tableBarEl = null;
  let imageOverlayEl = null;
  let imageBarEl = null;
  let linkPopoverEl = null;
  let footnotesEl = null;
  let diagDrawerEl = null;
  let toastContainer = null;

  // ----------------------------------------------------------------- toasts
  function showToast(msg, kind) {
    if (!toastContainer) {
      toastContainer = document.createElement('div');
      toastContainer.className = 'mde-ui mde-toast-wrap';
      document.body.appendChild(toastContainer);
    }
    const el = document.createElement('div');
    el.className = 'mde-toast mde-toast-' + (kind || 'info');
    el.textContent = msg;
    toastContainer.appendChild(el);
    setTimeout(() => {
      el.classList.add('mde-toast-hide');
      setTimeout(() => el.remove(), 300);
    }, kind === 'error' ? 5000 : 3200);
  }

  // ----------------------------------------------------------------- header offset
  function updateHeaderOffset() {
    const hdr = document.querySelector('.md-header');
    const h = hdr ? hdr.getBoundingClientRect().height : 0;
    document.documentElement.style.setProperty('--mde-top-offset', Math.round(h) + 'px');
  }

  // ----------------------------------------------------------------- modals
  function closeAllModals() {
    document.querySelectorAll('.mde-modal-backdrop').forEach((el) => el.remove());
  }

  function openModal(opts) {
    closeAllModals();
    const backdrop = document.createElement('div');
    backdrop.className = 'mde-ui mde-modal-backdrop';
    const modal = document.createElement('div');
    modal.className = 'mde-modal' + (opts.wide ? ' mde-modal-wide' : '');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');

    const header = document.createElement('div');
    header.className = 'mde-modal-header';
    const title = document.createElement('h3');
    title.className = 'mde-modal-title';
    title.textContent = opts.title || '';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'mde-icon-btn';
    closeBtn.textContent = '✕';
    closeBtn.title = '閉じる (Esc)';
    closeBtn.addEventListener('click', () => backdrop.remove());
    header.appendChild(title);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'mde-modal-body';
    if (typeof opts.body === 'string') body.innerHTML = opts.body;
    else if (opts.body) body.appendChild(opts.body);

    const footer = document.createElement('div');
    footer.className = 'mde-modal-footer';
    (opts.buttons || []).forEach((btnCfg) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mde-btn' + (btnCfg.primary ? ' mde-btn-primary' : btnCfg.danger ? ' mde-btn-danger' : '');
      b.textContent = btnCfg.label;
      b.addEventListener('click', () => btnCfg.onClick && btnCfg.onClick(backdrop, b));
      footer.appendChild(b);
    });

    modal.appendChild(header);
    modal.appendChild(body);
    if (opts.buttons && opts.buttons.length) modal.appendChild(footer);
    backdrop.appendChild(modal);
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) backdrop.remove();
    });
    document.body.appendChild(backdrop);
    return { backdrop, modal, body, footer, close: () => backdrop.remove() };
  }

  // ----------------------------------------------------------------- block model
  function splitRawTrailing(lines) {
    let end = lines.length;
    while (end > 0 && lines[end - 1].trim() === '') end--;
    return {
      content: lines.slice(0, end).join('\n'),
      trailingBlanks: lines.length - end,
    };
  }

  function createBlockFromMeta(meta, index) {
    const rawSlice = state.origLines.slice(meta.start, meta.end);
    const origRaw = rawSlice.join('\n');
    const { content, trailingBlanks } = splitRawTrailing(rawSlice);
    return {
      uid: state.nextUid++,
      id: index,
      kind: meta.kind,
      origStart: meta.start,
      origEnd: meta.end,
      origRaw,
      origContent: content,
      trailingBlanks,
      dirty: false,
      markdown: content,
      headingSuffix: meta.kind === 'heading' ? extractHeadingSuffix(content) : '',
      rawMode: false,
      el: null,
      bodyEl: null,
      lineBtn: null,
    };
  }

  function createNewBlock(kind, markdown, html) {
    const blk = {
      uid: state.nextUid++,
      id: null,
      kind,
      origStart: null,
      origEnd: null,
      origRaw: '',
      origContent: '',
      trailingBlanks: 1,
      dirty: true,
      markdown: markdown || '',
      headingSuffix: '',
      rawMode: false,
      el: null,
      bodyEl: null,
      lineBtn: null,
    };
    blk.el = buildBlockElement(blk, html);
    return blk;
  }

  function serializeBlockContent(blk) {
    if (!blk.dirty) return blk.origContent;
    if (VIRTUAL_KINDS.has(blk.kind) || blk.rawMode || blk.kind === 'fence' || blk.kind === 'tabs' || blk.kind === 'html') {
      return String(blk.markdown || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    }
    if (blk.bodyEl) {
      const md = converter.blockToMd(blk.bodyEl);
      return String(md || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
    }
    return String(blk.markdown || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  }

  function serializeBlockFull(blk, isLast, prevNeedsBlank) {
    if (!blk.dirty) return blk.origRaw;
    const content = serializeBlockContent(blk);
    if (content === '' && blk.kind !== 'paragraph') return '';
    if (isLast) {
      const endsWithNl = (DATA.body || '').endsWith('\n');
      return content + (endsWithNl ? '\n' : '');
    }
    const blanks = blk.trailingBlanks > 0 ? blk.trailingBlanks : prevNeedsBlank ? 1 : 0;
    return content + '\n'.repeat(blanks);
  }

  function assembleBody(forPreview) {
    if (!state.blocks.length) {
      return (DATA.body || '').endsWith('\n') ? '\n' : '';
    }
    const allClean = state.blocks.every((b, idx) => !b.dirty && b.id === idx && b.origStart != null) &&
      state.blocks.length === (DATA.blocks || []).length;
    if (allClean) {
      return DATA.body || '';
    }
    const parts = [];
    if (state.leading) parts.push(state.leading);
    state.blocks.forEach((b, idx) => {
      const isLast = idx === state.blocks.length - 1;
      const chunk = serializeBlockFull(b, isLast, true);
      if (chunk !== '' || !b.dirty) {
        parts.push(chunk);
      }
    });
    let text = parts.join('\n');
    // Normalize excessive blank lines only between newly modified boundaries if needed
    if (forPreview) {
      text = text.replace(/mde-upload:([A-Za-z0-9_-]+)/g, (m, id) => {
        const up = state.uploadStore[id];
        return up ? up.previewRel : m;
      });
    }
    return text;
  }

  function assembleFullText(forPreview) {
    return (DATA.prefix || '') + assembleBody(forPreview);
  }

  function computeBlockStartLine(blk) {
    const offset = Number(DATA.lineOffset) || 0;
    if (blk.origStart != null && !hasStructuralChangeBefore(blk)) {
      return offset + blk.origStart + 1;
    }
    let line = offset + 1;
    if (state.leading) line += state.leading.split('\n').length;
    for (const b of state.blocks) {
      if (b === blk) break;
      const chunk = serializeBlockFull(b, false, true);
      line += chunk.split('\n').length;
    }
    return line;
  }

  function hasStructuralChangeBefore(target) {
    for (let i = 0; i < state.blocks.length; i++) {
      const b = state.blocks[i];
      if (b === target) return false;
      if (b.dirty || b.id !== i) return true;
    }
    return false;
  }

  function updateLineBadges() {
    state.blocks.forEach((b) => {
      if (!b.lineBtn) return;
      const ln = computeBlockStartLine(b);
      b.lineBtn.textContent = 'L' + ln;
      b.lineBtn.title = '行 ' + ln + ' を VS Code で開く（右クリックでパス:行番号をコピー）';
    });
    updateActiveLineDisplay();
  }

  function getActiveBlock() {
    if (state.activeUid == null) return state.blocks.find((b) => !VIRTUAL_KINDS.has(b.kind)) || null;
    return state.blocks.find((b) => b.uid === state.activeUid) || null;
  }

  function markDirty(blk) {
    if (blk) {
      blk.dirty = true;
      if (blk.el) blk.el.classList.add('mde-block-dirty');
    }
    state.dirty = true;
    updateToolbarDirty();
    updateLineBadges();
  }

  function setDirtyFlag(val) {
    state.dirty = Boolean(val);
    updateToolbarDirty();
  }

  function updateToolbarDirty() {
    if (!toolbarEl) return;
    const dot = toolbarEl.querySelector('.mde-dirty-dot');
    const saveBtn = toolbarEl.querySelector('[data-action="save"]');
    if (dot) dot.classList.toggle('visible', state.dirty);
    if (saveBtn) saveBtn.classList.toggle('mde-btn-dirty', state.dirty);
  }

  // ----------------------------------------------------------------- undo/redo
  function snapshot() {
    return {
      activeUid: state.activeUid,
      dirty: state.dirty,
      blocks: state.blocks.map((b) => ({
        uid: b.uid,
        id: b.id,
        kind: b.kind,
        origStart: b.origStart,
        origEnd: b.origEnd,
        origRaw: b.origRaw,
        origContent: b.origContent,
        trailingBlanks: b.trailingBlanks,
        dirty: b.dirty,
        markdown: b.rawMode || VIRTUAL_KINDS.has(b.kind) || b.kind === 'fence' || b.kind === 'tabs' || b.kind === 'html'
          ? (b.rawTextarea ? b.rawTextarea.value : b.markdown)
          : b.markdown,
        headingSuffix: b.headingSuffix,
        rawMode: b.rawMode,
        html: b.bodyEl ? b.bodyEl.innerHTML : '',
      })),
    };
  }

  function pushUndo() {
    flushPendingTypingUndo();
    const snap = snapshot();
    const prev = state.undoStack[state.undoStack.length - 1];
    if (prev && JSON.stringify(prev.blocks) === JSON.stringify(snap.blocks)) return;
    state.undoStack.push(snap);
    if (state.undoStack.length > MAX_HISTORY) state.undoStack.shift();
    state.redoStack = [];
    updateUndoButtons();
  }

  function scheduleTypingUndo() {
    if (!state.pendingTypingSnap) {
      state.pendingTypingSnap = true;
      pushUndo();
    }
    clearTimeout(state.typingTimer);
    state.typingTimer = setTimeout(() => {
      state.pendingTypingSnap = false;
    }, 500);
  }

  function flushPendingTypingUndo() {
    clearTimeout(state.typingTimer);
    state.pendingTypingSnap = false;
  }

  function restoreSnapshot(snap) {
    hideOverlays();
    const container = getBlocksContainer();
    container.innerHTML = '';
    state.blocks = snap.blocks.map((s) => {
      const blk = {
        uid: s.uid,
        id: s.id,
        kind: s.kind,
        origStart: s.origStart,
        origEnd: s.origEnd,
        origRaw: s.origRaw,
        origContent: s.origContent,
        trailingBlanks: s.trailingBlanks,
        dirty: s.dirty,
        markdown: s.markdown,
        headingSuffix: s.headingSuffix,
        rawMode: s.rawMode,
        el: null,
        bodyEl: null,
        lineBtn: null,
        rawTextarea: null,
      };
      if (s.uid >= state.nextUid) state.nextUid = s.uid + 1;
      if (!VIRTUAL_KINDS.has(blk.kind)) {
        blk.el = buildBlockElement(blk, s.html);
        if (blk.rawMode) {
          enterRawMode(blk, true);
        }
        container.appendChild(blk.el);
      }
      return blk;
    });
    state.activeUid = snap.activeUid;
    state.dirty = snap.dirty;
    renderFootnotesSection();
    updateToolbarDirty();
    updateUndoButtons();
    updateLineBadges();
    updateToolbarState();
  }

  function undo() {
    flushPendingTypingUndo();
    if (!state.undoStack.length) {
      showToast('これ以上戻せません', 'info');
      return;
    }
    state.redoStack.push(snapshot());
    const snap = state.undoStack.pop();
    restoreSnapshot(snap);
  }

  function redo() {
    flushPendingTypingUndo();
    if (!state.redoStack.length) {
      showToast('やり直す操作がありません', 'info');
      return;
    }
    state.undoStack.push(snapshot());
    const snap = state.redoStack.pop();
    restoreSnapshot(snap);
  }

  function updateUndoButtons() {
    if (!toolbarEl) return;
    const u = toolbarEl.querySelector('[data-action="undo"]');
    const r = toolbarEl.querySelector('[data-action="redo"]');
    if (u) u.disabled = state.undoStack.length === 0;
    if (r) r.disabled = state.redoStack.length === 0;
  }

  // ----------------------------------------------------------------- block DOM
  function getBlocksContainer() {
    let c = rootEl.querySelector(':scope > .mde-blocks');
    if (!c) {
      c = document.createElement('div');
      c.className = 'mde-blocks';
      rootEl.appendChild(c);
    }
    return c;
  }

  function prepareEditableDom(blk, bodyEl) {
    // Strip permalink icons inside headings in edit mode
    bodyEl.querySelectorAll('a.headerlink').forEach((a) => a.remove());

    // Handle task-list checkboxes
    bodyEl.querySelectorAll('li.task-list-item input[type="checkbox"]').forEach((input) => {
      input.disabled = false;
      input.removeAttribute('disabled');
      input.contentEditable = 'false';
      const label = input.closest('label');
      if (label) label.contentEditable = 'false';
      if (!input.dataset.mdeBound) {
        input.dataset.mdeBound = '1';
        input.addEventListener('mousedown', () => {
          pushUndo();
        });
        input.addEventListener('change', () => {
          input.toggleAttribute('checked', input.checked);
          markDirty(blk);
        });
      }
    });

    // Make elements editable according to block kind
    if (blk.kind === 'paragraph' || blk.kind === 'heading' || blk.kind === 'list' || blk.kind === 'quote' || blk.kind === 'hr') {
      if (blk.kind !== 'hr') {
        bodyEl.contentEditable = 'true';
        bodyEl.spellcheck = false;
      }
    } else if (blk.kind === 'table') {
      bodyEl.contentEditable = 'false';
      bodyEl.querySelectorAll('th, td').forEach((cell) => {
        cell.contentEditable = 'true';
        cell.spellcheck = false;
      });
    } else if (blk.kind === 'admonition') {
      bodyEl.contentEditable = 'false';
      const details = bodyEl.querySelector(':scope > details');
      const adm = bodyEl.querySelector(':scope > div.admonition');
      const box = details || adm;
      if (details) {
        if (!details.hasAttribute('data-mde-open')) {
          details.setAttribute('data-mde-open', details.hasAttribute('open') ? 'true' : 'false');
        }
        details.open = true;
      }
      if (box) {
        Array.from(box.children).forEach((child) => {
          if (child.tagName === 'SUMMARY' || child.classList.contains('admonition-title')) {
            child.contentEditable = 'true';
            child.spellcheck = false;
          } else {
            child.contentEditable = 'true';
            child.spellcheck = false;
          }
        });
      }
      ensureAdmonitionBar(blk, bodyEl);
    } else if (blk.kind === 'fence') {
      bodyEl.contentEditable = 'false';
      ensureFenceBadge(blk, bodyEl);
    } else if (blk.kind === 'tabs' || blk.kind === 'html') {
      bodyEl.contentEditable = 'false';
    } else {
      bodyEl.contentEditable = 'true';
    }

    // Bind double-click for fence
    if (blk.kind === 'fence' && !bodyEl.dataset.mdeDbl) {
      bodyEl.dataset.mdeDbl = '1';
      bodyEl.addEventListener('dblclick', (e) => {
        e.preventDefault();
        openCodeModal(blk);
      });
    }

    // Track focus / input on block body
    if (!bodyEl.dataset.mdeInput) {
      bodyEl.dataset.mdeInput = '1';
      bodyEl.addEventListener('focusin', () => {
        setActiveBlock(blk);
      });
      bodyEl.addEventListener('input', (e) => {
        if (e.target && e.target.closest && e.target.closest('.mde-ui')) return;
        scheduleTypingUndo();
        markDirty(blk);
        updateToolbarState();
      });
      bodyEl.addEventListener('click', (e) => {
        handleBlockClick(blk, e);
      });
    }
  }

  function ensureFenceBadge(blk, bodyEl) {
    const existing = bodyEl.querySelector(':scope > .mde-fence-bar');
    if (existing) existing.remove();
    const bar = document.createElement('div');
    bar.className = 'mde-ui mde-fence-bar';
    bar.contentEditable = 'false';
    const info = parseFenceMarkdown(blk.dirty ? blk.markdown : blk.origContent);
    const label = document.createElement('span');
    label.className = 'mde-fence-label';
    label.textContent = (info.lang || 'code') + (info.title ? ' — ' + info.title : '');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mde-mini-btn';
    btn.textContent = 'コード編集';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openCodeModal(blk);
    });
    bar.appendChild(label);
    bar.appendChild(btn);
    bodyEl.insertBefore(bar, bodyEl.firstChild);
  }

  function ensureAdmonitionBar(blk, bodyEl) {
    const existing = bodyEl.querySelector(':scope > .mde-adm-bar');
    if (existing) existing.remove();
    const box = bodyEl.querySelector(':scope > div.admonition, :scope > details');
    if (!box) return;
    const isDetails = box.tagName === 'DETAILS';
    const classes = String(box.className || '').split(/\s+/).filter(Boolean);
    const skip = new Set(['admonition', 'details', 'inline', 'end']);
    const curType = classes.find((c) => !skip.has(c)) || 'note';
    const curStyle = isDetails
      ? (box.getAttribute('data-mde-open') === 'true' ? 'open' : 'closed')
      : 'fixed';

    const bar = document.createElement('div');
    bar.className = 'mde-ui mde-adm-bar';
    bar.contentEditable = 'false';

    const typeSel = document.createElement('select');
    typeSel.className = 'mde-mini-select';
    typeSel.title = '枠の種類';
    ADMONITION_TYPES.forEach((t) => {
      const opt = document.createElement('option');
      opt.value = t;
      opt.textContent = t;
      if (t === curType) opt.selected = true;
      typeSel.appendChild(opt);
    });
    typeSel.addEventListener('change', () => {
      pushUndo();
      const targetBox = bodyEl.querySelector(':scope > div.admonition, :scope > details');
      if (!targetBox) return;
      ADMONITION_TYPES.forEach((t) => targetBox.classList.remove(t));
      targetBox.classList.add(typeSel.value);
      markDirty(blk);
    });

    const styleSel = document.createElement('select');
    styleSel.className = 'mde-mini-select';
    styleSel.title = '表示形式';
    [
      { v: 'fixed', l: '常時表示 (!!!)' },
      { v: 'closed', l: '折りたたみ (???)' },
      { v: 'open', l: '展開済み (???+)' },
    ].forEach((o) => {
      const opt = document.createElement('option');
      opt.value = o.v;
      opt.textContent = o.l;
      if (o.v === curStyle) opt.selected = true;
      styleSel.appendChild(opt);
    });
    styleSel.addEventListener('change', async () => {
      pushUndo();
      const targetBox = bodyEl.querySelector(':scope > div.admonition, :scope > details');
      if (!targetBox) return;
      const newStyle = styleSel.value;
      if (newStyle === 'fixed' && targetBox.tagName === 'DETAILS') {
        const div = document.createElement('div');
        div.className = 'admonition ' + typeSel.value;
        const sum = targetBox.querySelector(':scope > summary');
        if (sum) {
          const p = document.createElement('p');
          p.className = 'admonition-title';
          p.innerHTML = sum.innerHTML;
          div.appendChild(p);
        }
        Array.from(targetBox.childNodes).forEach((c) => {
          if (c !== sum) div.appendChild(c);
        });
        targetBox.replaceWith(div);
      } else if (newStyle !== 'fixed' && targetBox.tagName !== 'DETAILS') {
        const det = document.createElement('details');
        det.className = typeSel.value;
        det.open = true;
        det.setAttribute('data-mde-open', newStyle === 'open' ? 'true' : 'false');
        const titleEl = targetBox.querySelector(':scope > p.admonition-title');
        const sum = document.createElement('summary');
        sum.innerHTML = titleEl ? titleEl.innerHTML : escapeHtml(typeSel.value);
        det.appendChild(sum);
        Array.from(targetBox.childNodes).forEach((c) => {
          if (c !== titleEl) det.appendChild(c);
        });
        targetBox.replaceWith(det);
      } else if (targetBox.tagName === 'DETAILS') {
        targetBox.setAttribute('data-mde-open', newStyle === 'open' ? 'true' : 'false');
        targetBox.open = true;
      }
      prepareEditableDom(blk, bodyEl);
      markDirty(blk);
    });

    bar.appendChild(typeSel);
    bar.appendChild(styleSel);
    bodyEl.insertBefore(bar, bodyEl.firstChild);
  }

  function buildBlockElement(blk, htmlOrNodes) {
    const wrap = document.createElement('div');
    wrap.className = 'mde-block' + (blk.dirty ? ' mde-block-dirty' : '');
    wrap.setAttribute('data-mde-id', String(blk.uid));
    wrap.setAttribute('data-mde-kind', blk.kind);

    const gutter = document.createElement('div');
    gutter.className = 'mde-ui mde-block-gutter';
    gutter.contentEditable = 'false';

    const lineBtn = document.createElement('button');
    lineBtn.type = 'button';
    lineBtn.className = 'mde-gutter-btn mde-line-badge';
    lineBtn.textContent = 'L1';
    lineBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const ln = computeBlockStartLine(blk);
      window.open(buildVsCodeUrl(DATA.absPath, ln), '_self');
    });
    lineBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ln = computeBlockStartLine(blk);
      const ref = (DATA.path || '') + ':' + ln;
      navigator.clipboard?.writeText(ref).then(
        () => showToast('コピーしました: ' + ref, 'success'),
        () => showToast(ref, 'info')
      );
    });
    blk.lineBtn = lineBtn;

    const mkBtn = (text, title, onClick, extraCls) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mde-gutter-btn' + (extraCls ? ' ' + extraCls : '');
      b.textContent = text;
      b.title = title;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        onClick();
      });
      return b;
    };

    gutter.appendChild(lineBtn);
    gutter.appendChild(mkBtn('↑', '上へ移動', () => moveBlock(blk, -1)));
    gutter.appendChild(mkBtn('↓', '下へ移動', () => moveBlock(blk, 1)));
    gutter.appendChild(mkBtn('+', '下に段落を追加', () => insertParagraphAfter(blk)));
    gutter.appendChild(mkBtn('MD', 'このブロックを Markdown で直接編集', () => toggleRawMode(blk), 'mde-gutter-md'));
    gutter.appendChild(mkBtn('✕', 'ブロックを削除', () => deleteBlock(blk), 'mde-gutter-del'));

    const bodyEl = document.createElement('div');
    bodyEl.className = 'mde-block-body';
    if (typeof htmlOrNodes === 'string') {
      bodyEl.innerHTML = htmlOrNodes;
    } else if (Array.isArray(htmlOrNodes)) {
      htmlOrNodes.forEach((n) => bodyEl.appendChild(n));
    }
    blk.bodyEl = bodyEl;
    blk.el = wrap;

    wrap.appendChild(gutter);
    wrap.appendChild(bodyEl);
    prepareEditableDom(blk, bodyEl);
    return wrap;
  }

  function setActiveBlock(blk) {
    if (state.activeUid === (blk && blk.uid)) return;
    document.querySelectorAll('.mde-block.mde-active').forEach((el) => el.classList.remove('mde-active'));
    state.activeUid = blk ? blk.uid : null;
    if (blk && blk.el) blk.el.classList.add('mde-active');
    updateActiveLineDisplay();
    updateTableToolbar();
  }

  function updateActiveLineDisplay() {
    if (!toolbarEl) return;
    const btn = toolbarEl.querySelector('[data-action="vscode-line"]');
    if (!btn) return;
    const blk = getActiveBlock();
    const ln = blk ? computeBlockStartLine(blk) : 1;
    btn.textContent = 'L' + ln;
    btn.title = (DATA.path || '') + ':' + ln + ' を VS Code で開く';
  }

  function moveBlock(blk, dir) {
    const idx = state.blocks.indexOf(blk);
    if (idx === -1) return;
    // Find nearest visible neighbor
    let target = idx + dir;
    while (target >= 0 && target < state.blocks.length && VIRTUAL_KINDS.has(state.blocks[target].kind)) {
      target += dir;
    }
    if (target < 0 || target >= state.blocks.length) return;
    pushUndo();
    const other = state.blocks[target];
    state.blocks[idx] = other;
    state.blocks[target] = blk;
    blk.dirty = true;
    other.dirty = true;
    const container = getBlocksContainer();
    if (dir < 0) container.insertBefore(blk.el, other.el);
    else container.insertBefore(other.el, blk.el);
    markDirty(blk);
    setActiveBlock(blk);
  }

  function deleteBlock(blk) {
    const idx = state.blocks.indexOf(blk);
    if (idx === -1) return;
    pushUndo();
    hideOverlays();
    state.blocks.splice(idx, 1);
    if (blk.el) blk.el.remove();
    // Ensure at least one visible block exists
    if (!state.blocks.some((b) => !VIRTUAL_KINDS.has(b.kind))) {
      const empty = createNewBlock('paragraph', '', '<p></p>');
      state.blocks.push(empty);
      getBlocksContainer().appendChild(empty.el);
    }
    markDirty(null);
    updateLineBadges();
  }

  function insertBlockAfter(refBlk, newBlk) {
    const container = getBlocksContainer();
    let idx = refBlk ? state.blocks.indexOf(refBlk) : state.blocks.length - 1;
    if (idx === -1) idx = state.blocks.length - 1;
    state.blocks.splice(idx + 1, 0, newBlk);
    if (refBlk && refBlk.el && refBlk.el.parentNode === container) {
      container.insertBefore(newBlk.el, refBlk.el.nextSibling);
    } else {
      container.appendChild(newBlk.el);
    }
    markDirty(newBlk);
    setActiveBlock(newBlk);
    return newBlk;
  }

  function insertParagraphAfter(refBlk) {
    pushUndo();
    const nb = createNewBlock('paragraph', '', '<p><br></p>');
    insertBlockAfter(refBlk, nb);
    focusEditableStart(nb.bodyEl.querySelector('p') || nb.bodyEl);
  }

  function focusEditableStart(el) {
    if (!el) return;
    el.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // ----------------------------------------------------------------- raw block mode
  function enterRawMode(blk, skipPush) {
    if (!skipPush) pushUndo();
    const currentMd = blk.rawTextarea ? blk.rawTextarea.value : serializeBlockContent(blk);
    blk.rawMode = true;
    blk.markdown = currentMd;
    blk.el.classList.add('mde-block-raw');
    blk.bodyEl.style.display = 'none';

    let wrap = blk.el.querySelector(':scope > .mde-raw-wrap');
    if (wrap) wrap.remove();
    wrap = document.createElement('div');
    wrap.className = 'mde-ui mde-raw-wrap';
    const ta = document.createElement('textarea');
    ta.className = 'mde-raw-ta';
    ta.value = currentMd;
    ta.rows = Math.max(3, Math.min(20, currentMd.split('\n').length + 1));
    ta.addEventListener('input', () => {
      blk.markdown = ta.value;
      markDirty(blk);
    });
    ta.addEventListener('keydown', (e) => {
      if (isIme(e)) return;
      if (e.key === 'Tab') {
        e.preventDefault();
        insertTextInTextarea(ta, '    ');
        blk.markdown = ta.value;
        markDirty(blk);
      }
    });
    blk.rawTextarea = ta;

    const actions = document.createElement('div');
    actions.className = 'mde-raw-actions';
    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'mde-btn mde-btn-primary mde-btn-sm';
    applyBtn.textContent = '適用してプレビュー';
    applyBtn.addEventListener('click', () => applyRawMode(blk));
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'mde-btn mde-btn-sm';
    cancelBtn.textContent = '閉じる';
    cancelBtn.addEventListener('click', () => exitRawMode(blk));
    actions.appendChild(applyBtn);
    actions.appendChild(cancelBtn);
    wrap.appendChild(ta);
    wrap.appendChild(actions);
    blk.el.appendChild(wrap);
    ta.focus();
  }

  async function applyRawMode(blk) {
    if (!blk.rawTextarea) return;
    const mdText = blk.rawTextarea.value;
    try {
      const res = await apiPost('/api/render', { markdown: mdText });
      pushUndo();
      blk.markdown = mdText;
      blk.dirty = true;
      blk.rawMode = false;
      blk.rawTextarea = null;
      const rawWrap = blk.el.querySelector(':scope > .mde-raw-wrap');
      if (rawWrap) rawWrap.remove();
      blk.el.classList.remove('mde-block-raw');
      blk.bodyEl.style.display = '';
      blk.bodyEl.innerHTML = res.html || '';
      rewriteRenderedUrls(blk.bodyEl);
      prepareEditableDom(blk, blk.bodyEl);
      runMermaidIfNeeded(blk.bodyEl);
      if (blk.kind === 'heading') {
        blk.headingSuffix = extractHeadingSuffix(mdText);
      }
      markDirty(blk);
      showToast('ブロックを更新しました', 'success');
    } catch (err) {
      showToast('変換エラー: ' + err.message, 'error');
    }
  }

  function exitRawMode(blk) {
    blk.rawMode = false;
    blk.rawTextarea = null;
    const rawWrap = blk.el.querySelector(':scope > .mde-raw-wrap');
    if (rawWrap) rawWrap.remove();
    blk.el.classList.remove('mde-block-raw');
    blk.bodyEl.style.display = '';
  }

  function toggleRawMode(blk) {
    if (blk.rawMode) applyRawMode(blk);
    else enterRawMode(blk, false);
  }

  function insertTextInTextarea(ta, text) {
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
    ta.selectionStart = ta.selectionEnd = start + text.length;
  }

  function runMermaidIfNeeded(container) {
    const nodes = container.querySelectorAll('pre.mermaid, .mermaid');
    if (!nodes.length || !window.mermaid) return;
    try {
      if (typeof window.mermaid.run === 'function') {
        window.mermaid.run({ nodes: Array.from(nodes) }).catch(() => {});
      } else if (typeof window.mermaid.init === 'function') {
        window.mermaid.init(undefined, nodes);
      }
    } catch {
      // Mermaid rendering is optional
    }
  }

  // ----------------------------------------------------------------- block click (links & images)
  function handleBlockClick(blk, e) {
    if (e.target.closest('.mde-ui')) return;
    setActiveBlock(blk);

    const img = e.target.closest('img');
    if (img && blk.bodyEl.contains(img)) {
      e.preventDefault();
      hideLinkPopover();
      selectImage(img, blk);
      return;
    }

    const a = e.target.closest('a');
    if (a && blk.bodyEl.contains(a) && !a.classList.contains('footnote-ref') && !a.classList.contains('headerlink')) {
      e.preventDefault();
      hideImageOverlay();
      showLinkPopover(a, blk);
      return;
    }

    hideImageOverlay();
    hideLinkPopover();
  }

  // ----------------------------------------------------------------- enter / exit edit mode
  function enterEditMode() {
    if (state.mode === 'edit') return;
    origRootHtml = rootEl.innerHTML;
    state.origLines = (DATA.body || '').split('\n');
    const blockMetas = DATA.blocks || [];
    state.leading = blockMetas.length && blockMetas[0].start > 0
      ? state.origLines.slice(0, blockMetas[0].start).join('\n')
      : '';

    // Split #mde-root childNodes by <!--mde:k--> Comment nodes
    const segments = [];
    let current = [];
    Array.from(rootEl.childNodes).forEach((node) => {
      if (node.nodeType === 8) {
        const m = /^mde:(\d+)$/.exec(node.nodeValue.trim());
        if (m) {
          segments.push(current);
          current = [];
          return;
        }
      }
      // Always detach Python-Markdown's end-of-doc <div class="footnote">
      if (node.nodeType === 1 && node.classList && node.classList.contains('footnote')) {
        return;
      }
      current.push(node);
    });
    segments.push(current);

    rootEl.innerHTML = '';
    rootEl.classList.add('mde-editing');
    const container = getBlocksContainer();
    state.blocks = [];
    state.undoStack = [];
    state.redoStack = [];
    state.dirty = false;

    if (!blockMetas.length) {
      const empty = createNewBlock('paragraph', '', '<p><br></p>');
      empty.dirty = false;
      state.blocks.push(empty);
      container.appendChild(empty.el);
    } else {
      blockMetas.forEach((meta, idx) => {
        const blk = createBlockFromMeta(meta, idx);
        state.blocks.push(blk);
        if (VIRTUAL_KINDS.has(blk.kind)) return;
        const nodes = segments[idx] || [];
        // Trim pure whitespace text nodes at boundaries
        while (nodes.length && nodes[0].nodeType === 3 && nodes[0].nodeValue.trim() === '') nodes.shift();
        while (nodes.length && nodes[nodes.length - 1].nodeType === 3 && nodes[nodes.length - 1].nodeValue.trim() === '') nodes.pop();
        const el = buildBlockElement(blk, nodes);
        container.appendChild(el);
      });
    }

    renderFootnotesSection();
    mountToolbar();
    updateHeaderOffset();
    if (fabEl) fabEl.style.display = 'none';
    state.mode = 'edit';
    document.body.classList.add('mde-mode-edit');
    updateLineBadges();
    updateToolbarDirty();
    updateUndoButtons();
    updateToolbarState();
    pushUndo(); // initial baseline? Keep stack empty so Undo starts after first edit.
    state.undoStack = [];
    updateUndoButtons();

    // Auto-select first editable block as active
    const firstVis = state.blocks.find((b) => !VIRTUAL_KINDS.has(b.kind));
    if (firstVis) setActiveBlock(firstVis);
  }

  function exitEditMode(force) {
    if (state.mode !== 'edit') return;
    if (!force && state.dirty) {
      if (!window.confirm('未保存の変更があります。編集モードを終了して変更を破棄しますか？')) {
        return;
      }
    }
    hideOverlays();
    if (diagDrawerEl) {
      diagDrawerEl.remove();
      diagDrawerEl = null;
      state.diagnosticsOpen = false;
    }
    if (toolbarEl) {
      toolbarEl.remove();
      toolbarEl = null;
    }
    rootEl.classList.remove('mde-editing');
    rootEl.innerHTML = origRootHtml;
    footnotesEl = null;
    state.mode = 'view';
    state.dirty = false;
    state.blocks = [];
    state.activeUid = null;
    document.body.classList.remove('mde-mode-edit');
    if (fabEl) fabEl.style.display = '';
    runMermaidIfNeeded(rootEl);
  }

  // ----------------------------------------------------------------- footnotes section
  function parseFootnoteBlock(raw) {
    const m = /^\[\^([^\]]+)\]:\s*([\s\S]*)$/.exec(String(raw || '').trim());
    if (!m) return { label: '?', body: String(raw || '').trim() };
    const label = m[1];
    const body = m[2].replace(/\n {4}/g, '\n').trim();
    return { label, body };
  }

  function nextFootnoteLabel() {
    const used = new Set();
    state.blocks.forEach((b) => {
      if (b.kind === 'footnote') {
        used.add(parseFootnoteBlock(b.dirty ? b.markdown : b.origContent).label);
      }
    });
    let n = 1;
    while (used.has(String(n))) n++;
    return String(n);
  }

  function renderFootnotesSection() {
    if (footnotesEl) footnotesEl.remove();
    const fnBlocks = state.blocks.filter((b) => b.kind === 'footnote');
    footnotesEl = document.createElement('div');
    footnotesEl.className = 'mde-ui mde-footnotes';
    footnotesEl.contentEditable = 'false';

    const hdr = document.createElement('div');
    hdr.className = 'mde-footnotes-hdr';
    const title = document.createElement('span');
    title.textContent = '脚注 (' + fnBlocks.length + ')';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'mde-btn mde-btn-sm';
    addBtn.textContent = '+ 脚注を追加';
    addBtn.addEventListener('click', () => openFootnoteModal(null));
    hdr.appendChild(title);
    hdr.appendChild(addBtn);
    footnotesEl.appendChild(hdr);

    if (fnBlocks.length) {
      const list = document.createElement('div');
      list.className = 'mde-footnotes-list';
      fnBlocks.forEach((blk) => {
        const { label, body } = parseFootnoteBlock(blk.dirty ? blk.markdown : blk.origContent);
        const row = document.createElement('div');
        row.className = 'mde-footnote-row';
        row.setAttribute('data-mde-fn-label', label);
        const badge = document.createElement('span');
        badge.className = 'mde-fn-badge';
        badge.textContent = '[^' + label + ']';
        const txt = document.createElement('span');
        txt.className = 'mde-fn-text';
        txt.textContent = body;
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'mde-mini-btn';
        editBtn.textContent = '編集';
        editBtn.addEventListener('click', () => openFootnoteModal(blk));
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'mde-mini-btn mde-mini-btn-danger';
        delBtn.textContent = '削除';
        delBtn.addEventListener('click', () => {
          pushUndo();
          const idx = state.blocks.indexOf(blk);
          if (idx !== -1) state.blocks.splice(idx, 1);
          // Remove matching inline refs
          rootEl.querySelectorAll('sup[data-mde-fn], sup').forEach((sup) => {
            const lbl = sup.getAttribute('data-mde-fn') || (sup.querySelector('a.footnote-ref')?.getAttribute('href') || '').replace(/^#fn:/, '');
            if (decodeURIComponent(lbl) === label) {
              const bEl = sup.closest('.mde-block');
              const owner = bEl && state.blocks.find((x) => String(x.uid) === bEl.getAttribute('data-mde-id'));
              sup.remove();
              if (owner) markDirty(owner);
            }
          });
          markDirty(null);
          renderFootnotesSection();
        });
        row.appendChild(badge);
        row.appendChild(txt);
        row.appendChild(editBtn);
        row.appendChild(delBtn);
        list.appendChild(row);
      });
      footnotesEl.appendChild(list);
    }

    rootEl.appendChild(footnotesEl);
  }

  // ----------------------------------------------------------------- ribbon toolbar
  function mountToolbar() {
    if (toolbarEl) toolbarEl.remove();
    toolbarEl = document.createElement('div');
    toolbarEl.id = 'mde-toolbar';
    toolbarEl.className = 'mde-ui mde-toolbar';

    toolbarEl.innerHTML =
      '<div class="mde-tb-row mde-tb-top">' +
        '<div class="mde-tb-group mde-tb-meta">' +
          '<span class="mde-dirty-dot" title="未保存の変更があります"></span>' +
          '<span class="mde-file-path" title="' + escapeAttr(DATA.absPath || DATA.path) + '">' + escapeHtml(DATA.path || '') + '</span>' +
          '<button type="button" class="mde-tb-btn mde-line-pill" data-action="vscode-line" title="VS Code で開く">L1</button>' +
          '<button type="button" class="mde-tb-btn" data-action="copy-loc" title="ファイルパス:行番号をコピー">📋</button>' +
        '</div>' +
        '<div class="mde-tb-group">' +
          '<button type="button" class="mde-tb-btn" data-action="undo" title="元に戻す (Ctrl+Z)">↶ 戻す</button>' +
          '<button type="button" class="mde-tb-btn" data-action="redo" title="やり直す (Ctrl+Y)">↷ やり直し</button>' +
          '<span class="mde-tb-sep"></span>' +
          '<button type="button" class="mde-tb-btn" data-action="diagnostics" title="見出し階層・リンク切れチェック">🔍 チェック <span class="mde-diag-badge" hidden>0</span></button>' +
          '<button type="button" class="mde-tb-btn" data-action="diff" title="保存前に Markdown 差分を確認">差分確認</button>' +
          (DATA.options && DATA.options.gitCommit ? '<button type="button" class="mde-tb-btn" data-action="git" title="Git コミット">Git</button>' : '') +
          '<button type="button" class="mde-tb-btn mde-btn-primary" data-action="save" title="Markdown ファイルに保存 (Ctrl+S)">保存</button>' +
          '<button type="button" class="mde-tb-btn" data-action="exit" title="編集モードを終了">終了</button>' +
        '</div>' +
      '</div>' +
      '<div class="mde-tb-row mde-tb-fmt">' +
        '<div class="mde-tb-group">' +
          '<select class="mde-tb-select" data-action="block-style" title="段落 / 見出しレベル">' +
            '<option value="P">段落</option>' +
            '<option value="H1">見出し 1 (H1)</option>' +
            '<option value="H2">見出し 2 (H2)</option>' +
            '<option value="H3">見出し 3 (H3)</option>' +
            '<option value="H4">見出し 4 (H4)</option>' +
            '<option value="H5">見出し 5 (H5)</option>' +
            '<option value="H6">見出し 6 (H6)</option>' +
          '</select>' +
          '<span class="mde-tb-sep"></span>' +
          '<button type="button" class="mde-tb-btn mde-fmt-btn" data-cmd="bold" title="太字 (Ctrl+B)"><b>B</b></button>' +
          '<button type="button" class="mde-tb-btn mde-fmt-btn" data-cmd="italic" title="斜体 (Ctrl+I)"><i>I</i></button>' +
          '<button type="button" class="mde-tb-btn mde-fmt-btn" data-cmd="strikeThrough" title="取り消し線 (Ctrl+Shift+X)"><s>S</s></button>' +
          '<button type="button" class="mde-tb-btn mde-fmt-btn" data-cmd="inlineCode" title="インラインコード (Ctrl+`)">&lt;/&gt;</button>' +
          '<button type="button" class="mde-tb-btn mde-fmt-btn" data-cmd="clearFormat" title="文字装飾を解除">Tₓ</button>' +
          '<span class="mde-tb-sep"></span>' +
          '<button type="button" class="mde-tb-btn" data-cmd="ul" title="箇条書きリスト">• リスト</button>' +
          '<button type="button" class="mde-tb-btn" data-cmd="ol" title="番号付きリスト">1. 番号</button>' +
          '<button type="button" class="mde-tb-btn" data-cmd="task" title="タスクリスト">☑ タスク</button>' +
          '<button type="button" class="mde-tb-btn" data-cmd="indent" title="字下げ (Tab)">⇥</button>' +
          '<button type="button" class="mde-tb-btn" data-cmd="outdent" title="字上げ (Shift+Tab)">⇤</button>' +
          '<span class="mde-tb-sep"></span>' +
          '<button type="button" class="mde-tb-btn" data-action="insert-link" title="リンク挿入/編集 (Ctrl+K)">🔗 リンク</button>' +
          '<button type="button" class="mde-tb-btn" data-action="insert-table" title="表を挿入">⊞ 表</button>' +
          '<button type="button" class="mde-tb-btn" data-action="insert-image" title="図・画像を挿入">🖼 図</button>' +
          '<button type="button" class="mde-tb-btn" data-action="insert-code" title="コードブロック / Mermaid を挿入">{ } コード</button>' +
          '<button type="button" class="mde-tb-btn" data-action="insert-admonition" title="強調ボックス (admonition) を挿入">▣ 枠</button>' +
          '<button type="button" class="mde-tb-btn" data-action="insert-footnote" title="脚注を挿入">[^] 脚注</button>' +
          '<button type="button" class="mde-tb-btn" data-action="insert-quote" title="引用を挿入">❝ 引用</button>' +
          '<button type="button" class="mde-tb-btn" data-action="insert-hr" title="区切り線を挿入">― 線</button>' +
        '</div>' +
      '</div>';

    // Prevent toolbar buttons from stealing selection focus
    toolbarEl.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) {
        e.preventDefault();
      }
    });

    toolbarEl.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn || btn.disabled) return;
      const action = btn.getAttribute('data-action');
      const cmd = btn.getAttribute('data-cmd');
      if (cmd) return runFormatCommand(cmd);
      if (!action) return;
      switch (action) {
        case 'vscode-line': {
          const blk = getActiveBlock();
          const ln = blk ? computeBlockStartLine(blk) : 1;
          window.open(buildVsCodeUrl(DATA.absPath, ln), '_self');
          break;
        }
        case 'copy-loc': {
          const blk = getActiveBlock();
          const ln = blk ? computeBlockStartLine(blk) : 1;
          const ref = (DATA.path || '') + ':' + ln;
          navigator.clipboard?.writeText(ref).then(
            () => showToast('コピーしました: ' + ref, 'success'),
            () => showToast(ref, 'info')
          );
          break;
        }
        case 'undo': undo(); break;
        case 'redo': redo(); break;
        case 'diagnostics': toggleDiagnosticsDrawer(); break;
        case 'diff': openSaveModal(); break;
        case 'save': openSaveModal(); break;
        case 'git': openGitModal(); break;
        case 'exit': exitEditMode(false); break;
        case 'insert-link': openLinkModal(null); break;
        case 'insert-table': openTablePicker(btn); break;
        case 'insert-image': openImageModal(null); break;
        case 'insert-code': openCodeModal(null); break;
        case 'insert-admonition': openAdmonitionModal(); break;
        case 'insert-footnote': openFootnoteModal(null); break;
        case 'insert-quote': insertQuoteBlock(); break;
        case 'insert-hr': insertHrBlock(); break;
      }
    });

    const styleSel = toolbarEl.querySelector('[data-action="block-style"]');
    styleSel.addEventListener('change', () => {
      convertActiveBlockStyle(styleSel.value);
    });

    document.body.appendChild(toolbarEl);
  }

  // ----------------------------------------------------------------- selection & commands
  function saveSelection() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (rootEl.contains(range.commonAncestorContainer)) {
      state.lastRange = range.cloneRange();
    }
  }

  function restoreSelection() {
    if (!state.lastRange) return false;
    try {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(state.lastRange);
      return true;
    } catch {
      return false;
    }
  }

  function blockForNode(node) {
    if (!node) return null;
    const el = node.nodeType === 1 ? node : node.parentElement;
    const wrap = el && el.closest && el.closest('.mde-block');
    if (!wrap) return null;
    return state.blocks.find((b) => String(b.uid) === wrap.getAttribute('data-mde-id')) || null;
  }

  function updateToolbarState() {
    if (!toolbarEl || state.mode !== 'edit') return;
    const sel = window.getSelection();
    const anchor = sel && sel.anchorNode;
    const blk = blockForNode(anchor) || getActiveBlock();
    if (blk && blk !== getActiveBlock()) setActiveBlock(blk);

    const styleSel = toolbarEl.querySelector('[data-action="block-style"]');
    if (styleSel && blk) {
      const h = blk.bodyEl && blk.bodyEl.querySelector('h1,h2,h3,h4,h5,h6');
      if (blk.kind === 'heading' && h) styleSel.value = h.tagName;
      else styleSel.value = 'P';
    }

    const q = (cmd) => {
      try {
        return document.queryCommandState(cmd);
      } catch {
        return false;
      }
    };
    const setActive = (cmd, on) => {
      const b = toolbarEl.querySelector('[data-cmd="' + cmd + '"]');
      if (b) b.classList.toggle('is-active', Boolean(on));
    };
    setActive('bold', q('bold'));
    setActive('italic', q('italic'));
    setActive('strikeThrough', q('strikeThrough'));

    const anchorEl = anchor && (anchor.nodeType === 1 ? anchor : anchor.parentElement);
    setActive('inlineCode', Boolean(anchorEl && anchorEl.closest('code')));
    setActive('ul', Boolean(anchorEl && anchorEl.closest('ul:not(.task-list)')));
    setActive('ol', Boolean(anchorEl && anchorEl.closest('ol')));
    setActive('task', Boolean(anchorEl && anchorEl.closest('ul.task-list')));
  }

  function runFormatCommand(cmd) {
    if (cmd === 'inlineCode') {
      toggleInlineCode();
      return;
    }
    if (cmd === 'clearFormat') {
      const blk = getActiveBlock();
      if (!blk) return;
      pushUndo();
      document.execCommand('removeFormat', false, null);
      const sel = window.getSelection();
      if (sel && sel.rangeCount) {
        const el = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
        const code = el && el.closest('code');
        if (code && blk.bodyEl.contains(code)) {
          const text = document.createTextNode(code.textContent);
          code.replaceWith(text);
        }
      }
      markDirty(blk);
      updateToolbarState();
      return;
    }
    if (cmd === 'ul' || cmd === 'ol' || cmd === 'task') {
      toggleListKind(cmd);
      return;
    }
    if (cmd === 'indent' || cmd === 'outdent') {
      const blk = getActiveBlock();
      if (!blk) return;
      pushUndo();
      document.execCommand(cmd, false, null);
      markDirty(blk);
      return;
    }
    // bold / italic / strikeThrough
    const blk = blockForNode(window.getSelection()?.anchorNode) || getActiveBlock();
    if (!blk || !blk.bodyEl) return;
    pushUndo();
    document.execCommand(cmd, false, null);
    markDirty(blk);
    updateToolbarState();
  }

  function toggleInlineCode() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const blk = blockForNode(range.commonAncestorContainer);
    if (!blk) return;
    pushUndo();
    const startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    const existing = startEl && startEl.closest('code');
    if (existing && blk.bodyEl.contains(existing)) {
      const tn = document.createTextNode(existing.textContent);
      existing.replaceWith(tn);
    } else if (!range.collapsed) {
      const code = document.createElement('code');
      code.textContent = range.toString();
      range.deleteContents();
      range.insertNode(code);
      range.setStartAfter(code);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      const code = document.createElement('code');
      code.textContent = 'code';
      range.insertNode(code);
      const r2 = document.createRange();
      r2.selectNodeContents(code);
      sel.removeAllRanges();
      sel.addRange(r2);
    }
    markDirty(blk);
    updateToolbarState();
  }

  function convertActiveBlockStyle(targetTag) {
    const blk = getActiveBlock();
    if (!blk || !blk.bodyEl) return;
    const tag = targetTag.toUpperCase();
    if (blk.kind !== 'paragraph' && blk.kind !== 'heading') {
      // Insert new heading/paragraph below if active block is complex
      pushUndo();
      const t = tag === 'P' ? 'p' : tag.toLowerCase();
      const newBlk = createNewBlock(tag === 'P' ? 'paragraph' : 'heading', '', '<' + t + '><br></' + t + '>');
      insertBlockAfter(blk, newBlk);
      focusEditableStart(newBlk.bodyEl.firstElementChild);
      return;
    }
    const cur = blk.bodyEl.querySelector('h1,h2,h3,h4,h5,h6,p');
    if (!cur || cur.tagName === tag) return;
    pushUndo();
    const next = document.createElement(tag.toLowerCase());
    next.innerHTML = cur.innerHTML;
    cur.replaceWith(next);
    blk.kind = tag === 'P' ? 'paragraph' : 'heading';
    blk.el.setAttribute('data-mde-kind', blk.kind);
    if (blk.kind !== 'heading') blk.headingSuffix = '';
    prepareEditableDom(blk, blk.bodyEl);
    markDirty(blk);
    focusEditableStart(next);
    updateToolbarState();
  }

  function makeTaskLi(text, checked) {
    const li = document.createElement('li');
    li.className = 'task-list-item';
    const label = document.createElement('label');
    label.className = 'task-list-control';
    label.contentEditable = 'false';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(checked);
    if (checked) input.setAttribute('checked', '');
    input.contentEditable = 'false';
    const ind = document.createElement('span');
    ind.className = 'task-list-indicator';
    label.appendChild(input);
    label.appendChild(ind);
    li.appendChild(label);
    li.appendChild(document.createTextNode(' ' + (text || '')));
    return li;
  }

  function toggleListKind(kind) {
    const blk = getActiveBlock();
    pushUndo();
    if (!blk || (blk.kind !== 'paragraph' && blk.kind !== 'list')) {
      const html = kind === 'ol'
        ? '<ol><li>項目</li></ol>'
        : kind === 'task'
          ? '<ul class="task-list"><li class="task-list-item"><label class="task-list-control" contenteditable="false"><input type="checkbox" contenteditable="false"><span class="task-list-indicator"></span></label> タスク</li></ul>'
          : '<ul><li>項目</li></ul>';
      const nb = createNewBlock('list', '', html);
      insertBlockAfter(blk, nb);
      focusEditableStart(nb.bodyEl.querySelector('li'));
      return;
    }

    if (blk.kind === 'paragraph') {
      const p = blk.bodyEl.querySelector('p');
      const content = p ? p.innerHTML : blk.bodyEl.innerHTML;
      const list = document.createElement(kind === 'ol' ? 'ol' : 'ul');
      if (kind === 'task') {
        list.className = 'task-list';
        const li = makeTaskLi('', false);
        li.innerHTML = li.querySelector('label').outerHTML + ' ' + content;
        list.appendChild(li);
      } else {
        const li = document.createElement('li');
        li.innerHTML = content || '<br>';
        list.appendChild(li);
      }
      blk.bodyEl.innerHTML = '';
      blk.bodyEl.appendChild(list);
      blk.kind = 'list';
      blk.el.setAttribute('data-mde-kind', 'list');
      prepareEditableDom(blk, blk.bodyEl);
      markDirty(blk);
      focusEditableStart(list.querySelector('li'));
      updateToolbarState();
      return;
    }

    // Existing list: toggle between ul / ol / task
    const list = blk.bodyEl.querySelector('ul, ol');
    if (!list) return;
    if (kind === 'task') {
      if (list.classList.contains('task-list')) {
        // Convert back to plain paragraph lines
        const texts = Array.from(list.querySelectorAll(':scope > li')).map((li) => {
          const clone = li.cloneNode(true);
          clone.querySelectorAll('label.task-list-control, input[type="checkbox"]').forEach((x) => x.remove());
          return clone.innerHTML.trim();
        });
        blk.bodyEl.innerHTML = '<p>' + texts.join('<br>') + '</p>';
        blk.kind = 'paragraph';
        blk.el.setAttribute('data-mde-kind', 'paragraph');
      } else {
        const newUl = document.createElement('ul');
        newUl.className = 'task-list';
        Array.from(list.querySelectorAll(':scope > li')).forEach((li) => {
          const nli = makeTaskLi('', false);
          nli.innerHTML = nli.querySelector('label').outerHTML + ' ' + li.innerHTML;
          newUl.appendChild(nli);
        });
        list.replaceWith(newUl);
      }
    } else {
      const targetTag = kind === 'ol' ? 'OL' : 'UL';
      if (list.tagName === targetTag && !list.classList.contains('task-list')) {
        const texts = Array.from(list.querySelectorAll(':scope > li')).map((li) => li.innerHTML.trim());
        blk.bodyEl.innerHTML = '<p>' + texts.join('<br>') + '</p>';
        blk.kind = 'paragraph';
        blk.el.setAttribute('data-mde-kind', 'paragraph');
      } else {
        const newList = document.createElement(targetTag.toLowerCase());
        Array.from(list.querySelectorAll(':scope > li')).forEach((li) => {
          const clone = li.cloneNode(true);
          clone.classList.remove('task-list-item');
          clone.querySelectorAll('label.task-list-control, input[type="checkbox"]').forEach((x) => x.remove());
          newList.appendChild(clone);
        });
        list.replaceWith(newList);
      }
    }
    prepareEditableDom(blk, blk.bodyEl);
    markDirty(blk);
    updateToolbarState();
  }

  function insertQuoteBlock() {
    pushUndo();
    const blk = createNewBlock('quote', '', '<blockquote><p>引用テキスト</p></blockquote>');
    insertBlockAfter(getActiveBlock(), blk);
    focusEditableStart(blk.bodyEl.querySelector('p'));
  }

  function insertHrBlock() {
    pushUndo();
    const blk = createNewBlock('hr', '---', '<hr>');
    insertBlockAfter(getActiveBlock(), blk);
  }

  // ----------------------------------------------------------------- table toolbar & editing
  function findActiveTableCell() {
    const sel = window.getSelection();
    if (!sel || !sel.anchorNode) return null;
    const el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
    const cell = el && el.closest && el.closest('td, th');
    if (!cell || !rootEl.contains(cell)) return null;
    if (cell.closest('.highlighttable')) return null;
    const table = cell.closest('table');
    if (!table) return null;
    return { cell, tr: cell.parentElement, table, blk: blockForNode(table) };
  }

  function updateTableToolbar() {
    const ctx = findActiveTableCell();
    if (!ctx || state.mode !== 'edit') {
      if (tableBarEl) tableBarEl.remove();
      tableBarEl = null;
      return;
    }
    if (!tableBarEl) {
      tableBarEl = document.createElement('div');
      tableBarEl.className = 'mde-ui mde-ctx-bar mde-table-bar';
      tableBarEl.contentEditable = 'false';
      const actions = [
        ['↑行追加', () => tableOp('addRowAbove')],
        ['↓行追加', () => tableOp('addRowBelow')],
        ['行削除', () => tableOp('delRow')],
        ['|', null],
        ['←列追加', () => tableOp('addColLeft')],
        ['→列追加', () => tableOp('addColRight')],
        ['列削除', () => tableOp('delCol')],
        ['|', null],
        ['左', () => tableOp('align', 'left')],
        ['中', () => tableOp('align', 'center')],
        ['右', () => tableOp('align', 'right')],
        ['|', null],
        ['表を削除', () => tableOp('delTable'), 'mde-mini-btn-danger'],
      ];
      actions.forEach(([label, fn, cls]) => {
        if (!fn) {
          const sep = document.createElement('span');
          sep.className = 'mde-tb-sep';
          tableBarEl.appendChild(sep);
          return;
        }
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mde-mini-btn' + (cls ? ' ' + cls : '');
        b.textContent = label;
        b.addEventListener('mousedown', (e) => e.preventDefault());
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          fn();
        });
        tableBarEl.appendChild(b);
      });
      document.body.appendChild(tableBarEl);
    }
    const rect = ctx.table.getBoundingClientRect();
    const topOffset = (toolbarEl ? toolbarEl.getBoundingClientRect().bottom : 0) + 4;
    tableBarEl.style.left = Math.max(8, Math.min(window.innerWidth - 460, rect.left)) + 'px';
    tableBarEl.style.top = Math.max(topOffset, rect.top - 36) + 'px';
  }

  function tableRows(table) {
    return Array.from(table.querySelectorAll('tr')).filter((tr) => tr.closest('table') === table);
  }

  function tableOp(op, arg) {
    const ctx = findActiveTableCell();
    if (!ctx) return;
    const { cell, tr, table, blk } = ctx;
    const rows = tableRows(table);
    const colIdx = Array.from(tr.children).indexOf(cell);
    const rowIdx = rows.indexOf(tr);
    pushUndo();

    if (op === 'delTable') {
      if (blk) deleteBlock(blk);
      return;
    }

    if (op === 'addRowAbove' || op === 'addRowBelow') {
      const colCount = Array.from(tr.children).length;
      const newTr = document.createElement('tr');
      for (let i = 0; i < colCount; i++) {
        const td = document.createElement('td');
        td.contentEditable = 'true';
        const refCell = rows[0].children[i];
        if (refCell && refCell.style.textAlign) td.style.textAlign = refCell.style.textAlign;
        td.innerHTML = '<br>';
        newTr.appendChild(td);
      }
      if (op === 'addRowAbove' && tr.parentElement.tagName === 'THEAD') {
        const tbody = table.querySelector('tbody') || table.appendChild(document.createElement('tbody'));
        tbody.insertBefore(newTr, tbody.firstChild);
      } else if (op === 'addRowAbove') {
        tr.parentElement.insertBefore(newTr, tr);
      } else if (tr.parentElement.tagName === 'THEAD') {
        const tbody = table.querySelector('tbody') || table.appendChild(document.createElement('tbody'));
        tbody.insertBefore(newTr, tbody.firstChild);
      } else {
        tr.parentElement.insertBefore(newTr, tr.nextSibling);
      }
      focusEditableStart(newTr.children[colIdx] || newTr.children[0]);
    } else if (op === 'delRow') {
      if (rows.length <= 1) {
        if (blk) deleteBlock(blk);
        return;
      }
      if (tr.parentElement.tagName === 'THEAD') {
        const tbody = table.querySelector('tbody');
        const nextRow = tbody && tbody.querySelector('tr');
        if (nextRow) {
          Array.from(nextRow.children).forEach((td) => {
            const th = document.createElement('th');
            th.innerHTML = td.innerHTML;
            th.style.textAlign = td.style.textAlign;
            th.contentEditable = 'true';
            td.replaceWith(th);
          });
          tr.parentElement.replaceChild(nextRow, tr);
        } else {
          tr.remove();
        }
      } else {
        tr.remove();
      }
    } else if (op === 'addColLeft' || op === 'addColRight') {
      rows.forEach((r) => {
        const tag = r.parentElement.tagName === 'THEAD' || (r.children[0] && r.children[0].tagName === 'TH') ? 'th' : 'td';
        const nc = document.createElement(tag);
        nc.contentEditable = 'true';
        nc.innerHTML = tag === 'th' ? '見出し' : '<br>';
        const ref = r.children[colIdx];
        if (op === 'addColLeft') r.insertBefore(nc, ref || null);
        else r.insertBefore(nc, ref ? ref.nextSibling : null);
      });
    } else if (op === 'delCol') {
      if (tr.children.length <= 1) {
        if (blk) deleteBlock(blk);
        return;
      }
      rows.forEach((r) => {
        if (r.children[colIdx]) r.children[colIdx].remove();
      });
    } else if (op === 'align') {
      rows.forEach((r) => {
        const c = r.children[colIdx];
        if (c) c.style.textAlign = arg;
      });
    }

    if (blk) markDirty(blk);
    updateTableToolbar();
  }

  function openTablePicker(anchorBtn) {
    document.querySelectorAll('.mde-table-picker').forEach((el) => el.remove());
    const pop = document.createElement('div');
    pop.className = 'mde-ui mde-table-picker';
    const rect = anchorBtn.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(window.innerWidth - 220, rect.left)) + 'px';
    pop.style.top = (rect.bottom + 4) + 'px';

    const label = document.createElement('div');
    label.className = 'mde-tp-label';
    label.textContent = '3 × 3 の表を挿入';
    const grid = document.createElement('div');
    grid.className = 'mde-tp-grid';
    const MAX_R = 6;
    const MAX_C = 6;
    const cells = [];
    const highlight = (hr, hc) => {
      label.textContent = hr + ' 行 × ' + hc + ' 列の表を挿入';
      cells.forEach(({ r, c, el }) => el.classList.toggle('is-on', r <= hr && c <= hc));
    };
    for (let r = 1; r <= MAX_R; r++) {
      for (let c = 1; c <= MAX_C; c++) {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'mde-tp-cell';
        el.addEventListener('mouseenter', () => highlight(r, c));
        el.addEventListener('click', () => {
          pop.remove();
          insertTable(r, c);
        });
        cells.push({ r, c, el });
        grid.appendChild(el);
      }
    }
    highlight(3, 3);
    pop.appendChild(label);
    pop.appendChild(grid);
    document.body.appendChild(pop);

    const onDocDown = (e) => {
      if (!pop.contains(e.target) && e.target !== anchorBtn) {
        pop.remove();
        document.removeEventListener('mousedown', onDocDown);
      }
    };
    setTimeout(() => document.addEventListener('mousedown', onDocDown), 0);
  }

  function insertTable(rows, cols) {
    pushUndo();
    const theadCells = Array.from({ length: cols }, (_, i) => '<th>列 ' + (i + 1) + '</th>').join('');
    const bodyRows = Array.from({ length: Math.max(1, rows - 1) }, () =>
      '<tr>' + Array.from({ length: cols }, () => '<td></td>').join('') + '</tr>'
    ).join('');
    const html = '<div class="md-typeset__scrollwrap"><div class="md-typeset__table"><table><thead><tr>' +
      theadCells + '</tr></thead><tbody>' + bodyRows + '</tbody></table></div></div>';
    const blk = createNewBlock('table', '', html);
    insertBlockAfter(getActiveBlock(), blk);
    const first = blk.bodyEl.querySelector('th, td');
    if (first) focusEditableStart(first);
  }

  // ----------------------------------------------------------------- image upload / resize / modal
  function registerUploadFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        const name = (file.name && file.name.trim()) ? file.name.trim() : 'image-' + Date.now() + '.png';
        const safeName = name.replace(/[\\/:*?"<>|\s]+/g, '-');
        const imgDir = (DATA.imageDir || 'images').replace(/^\/+|\/+$/g, '');
        const previewRel = relPath(posixDir(DATA.path || ''), imgDir + '/' + safeName);
        const up = { id, name: safeName, data: String(reader.result || ''), previewRel };
        state.uploadStore[id] = up;
        resolve(up);
      };
      reader.onerror = () => reject(new Error('画像の読み込みに失敗しました'));
      reader.readAsDataURL(file);
    });
  }

  async function insertImageFile(file) {
    try {
      const up = await registerUploadFile(file);
      const alt = up.name.replace(/\.[^.]+$/, '');
      insertImageElement({ src: up.data, uploadId: up.id, alt });
      showToast('画像を追加しました（保存時に docs/' + (DATA.imageDir || 'images') + '/ へ保存）', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function insertImageElement(cfg) {
    pushUndo();
    const img = document.createElement('img');
    img.src = cfg.src;
    img.alt = cfg.alt || '';
    if (cfg.uploadId) img.setAttribute('data-mde-upload', cfg.uploadId);
    if (cfg.width) {
      if (String(cfg.width).endsWith('%')) img.style.width = cfg.width;
      else img.setAttribute('width', String(parseInt(cfg.width, 10)));
    }
    const blk = getActiveBlock();
    if (blk && (blk.kind === 'paragraph' || blk.kind === 'list') && restoreSelection()) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && blk.bodyEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        const range = sel.getRangeAt(0);
        range.deleteContents();
        range.insertNode(img);
        range.setStartAfter(img);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        markDirty(blk);
        selectImage(img, blk);
        return;
      }
    }
    const nb = createNewBlock('paragraph', '', '<p></p>');
    nb.bodyEl.querySelector('p').appendChild(img);
    insertBlockAfter(blk, nb);
    selectImage(img, nb);
  }

  function selectImage(img, blk) {
    state.selectedImg = { img, blk };
    renderImageOverlay();
  }

  function hideImageOverlay() {
    state.selectedImg = null;
    if (imageOverlayEl) imageOverlayEl.remove();
    if (imageBarEl) imageBarEl.remove();
    imageOverlayEl = null;
    imageBarEl = null;
  }

  function renderImageOverlay() {
    if (!state.selectedImg || !state.selectedImg.img.isConnected) {
      hideImageOverlay();
      return;
    }
    const { img, blk } = state.selectedImg;
    if (!imageOverlayEl) {
      imageOverlayEl = document.createElement('div');
      imageOverlayEl.className = 'mde-ui mde-img-overlay';
      const badge = document.createElement('div');
      badge.className = 'mde-img-size-badge';
      imageOverlayEl.appendChild(badge);
      ['se', 'e'].forEach((dir) => {
        const h = document.createElement('div');
        h.className = 'mde-img-handle mde-img-handle-' + dir;
        h.addEventListener('mousedown', (e) => startImageResize(e, img, blk));
        imageOverlayEl.appendChild(h);
      });
      document.body.appendChild(imageOverlayEl);
    }
    if (!imageBarEl) {
      imageBarEl = document.createElement('div');
      imageBarEl.className = 'mde-ui mde-ctx-bar mde-img-bar';
      const setW = (val) => {
        pushUndo();
        img.removeAttribute('height');
        if (!val) {
          img.removeAttribute('width');
          img.style.width = '';
        } else if (String(val).endsWith('%')) {
          img.removeAttribute('width');
          img.style.width = val;
        } else {
          img.style.width = '';
          img.setAttribute('width', String(parseInt(val, 10)));
        }
        markDirty(blk);
        positionImageOverlay();
      };
      ['25%', '50%', '75%', '100%'].forEach((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'mde-mini-btn';
        b.textContent = p;
        b.addEventListener('click', () => setW(p));
        imageBarEl.appendChild(b);
      });
      const origB = document.createElement('button');
      origB.type = 'button';
      origB.className = 'mde-mini-btn';
      origB.textContent = '元サイズ';
      origB.addEventListener('click', () => setW(''));
      imageBarEl.appendChild(origB);

      const num = document.createElement('input');
      num.type = 'number';
      num.className = 'mde-mini-input';
      num.placeholder = 'px';
      num.min = '20';
      num.max = '4000';
      num.title = '幅 (px)';
      num.addEventListener('change', () => {
        const v = parseInt(num.value, 10);
        if (v >= 20) setW(v);
      });
      imageBarEl.appendChild(num);

      const editB = document.createElement('button');
      editB.type = 'button';
      editB.className = 'mde-mini-btn';
      editB.textContent = '編集';
      editB.addEventListener('click', () => openImageModal({ img, blk }));
      imageBarEl.appendChild(editB);

      const delB = document.createElement('button');
      delB.type = 'button';
      delB.className = 'mde-mini-btn mde-mini-btn-danger';
      delB.textContent = '図を削除';
      delB.addEventListener('click', () => {
        pushUndo();
        img.remove();
        markDirty(blk);
        hideImageOverlay();
      });
      imageBarEl.appendChild(delB);

      document.body.appendChild(imageBarEl);
    }
    positionImageOverlay();
  }

  function positionImageOverlay() {
    if (!state.selectedImg || !imageOverlayEl || !imageBarEl) return;
    const rect = state.selectedImg.img.getBoundingClientRect();
    imageOverlayEl.style.left = rect.left + 'px';
    imageOverlayEl.style.top = rect.top + 'px';
    imageOverlayEl.style.width = rect.width + 'px';
    imageOverlayEl.style.height = rect.height + 'px';
    const badge = imageOverlayEl.querySelector('.mde-img-size-badge');
    if (badge) badge.textContent = Math.round(rect.width) + ' × ' + Math.round(rect.height) + ' px';
    const num = imageBarEl.querySelector('input[type="number"]');
    if (num && document.activeElement !== num) num.value = String(Math.round(rect.width));
    const topOffset = (toolbarEl ? toolbarEl.getBoundingClientRect().bottom : 0) + 4;
    imageBarEl.style.left = Math.max(8, Math.min(window.innerWidth - 460, rect.left)) + 'px';
    imageBarEl.style.top = Math.max(topOffset, rect.top - 40) + 'px';
  }

  function startImageResize(e, img, blk) {
    e.preventDefault();
    e.stopPropagation();
    pushUndo();
    const startX = e.clientX;
    const startW = img.getBoundingClientRect().width;
    const onMove = (ev) => {
      const nextW = Math.max(32, Math.round(startW + (ev.clientX - startX)));
      img.style.width = '';
      img.removeAttribute('height');
      img.setAttribute('width', String(nextW));
      positionImageOverlay();
    };
    const onUp = () => {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      markDirty(blk);
      positionImageOverlay();
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function openImageModal(existing) {
    saveSelection();
    const wrap = document.createElement('div');
    const tabs = document.createElement('div');
    tabs.className = 'mde-tabs';
    const tabBtns = [
      { id: 'upload', label: 'ファイル選択 / D&D' },
      { id: 'gallery', label: '既存画像' },
      { id: 'url', label: 'URL 指定' },
    ];
    const panels = {};
    let activeTab = existing ? 'url' : 'upload';
    let selectedUpload = null;
    let selectedGalleryRel = null;

    const altInput = document.createElement('input');
    altInput.type = 'text';
    altInput.className = 'mde-input';
    altInput.placeholder = '画像の説明 (alt テキスト)';
    altInput.value = existing ? (existing.img.getAttribute('alt') || '') : '';

    const widthInput = document.createElement('input');
    widthInput.type = 'text';
    widthInput.className = 'mde-input';
    widthInput.placeholder = '例: 400 または 60%（空欄で元サイズ）';
    widthInput.value = existing
      ? (existing.img.style.width || existing.img.getAttribute('width') || '')
      : '';

    const urlInput = document.createElement('input');
    urlInput.type = 'text';
    urlInput.className = 'mde-input';
    urlInput.placeholder = 'https://... または ../images/sample.png';
    if (existing && !existing.img.getAttribute('data-mde-upload')) {
      urlInput.value = urlToMd(existing.img.getAttribute('src') || '', 'img');
    }

    // Upload panel
    const pUpload = document.createElement('div');
    pUpload.className = 'mde-tab-panel';
    const dropZone = document.createElement('div');
    dropZone.className = 'mde-dropzone';
    dropZone.textContent = 'ここに画像をドラッグ＆ドロップ、またはクリックして選択';
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.style.display = 'none';
    const preview = document.createElement('div');
    preview.className = 'mde-upload-preview';
    const handleFile = async (file) => {
      if (!file || !file.type.startsWith('image/')) return;
      selectedUpload = await registerUploadFile(file);
      if (!altInput.value) altInput.value = selectedUpload.name.replace(/\.[^.]+$/, '');
      preview.innerHTML = '<img src="' + escapeAttr(selectedUpload.data) + '" alt="preview"><div>' + escapeHtml(selectedUpload.name) + '</div>';
    };
    dropZone.addEventListener('click', () => fileInput.click());
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('is-over');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('is-over'));
    dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropZone.classList.remove('is-over');
      handleFile(e.dataTransfer.files[0]);
    });
    fileInput.addEventListener('change', () => handleFile(fileInput.files[0]));
    pUpload.appendChild(dropZone);
    pUpload.appendChild(fileInput);
    pUpload.appendChild(preview);
    panels.upload = pUpload;

    // Gallery panel
    const pGallery = document.createElement('div');
    pGallery.className = 'mde-tab-panel';
    pGallery.innerHTML = '<div class="mde-muted">読み込み中...</div>';
    panels.gallery = pGallery;

    // URL panel
    const pUrl = document.createElement('div');
    pUrl.className = 'mde-tab-panel';
    pUrl.innerHTML = '<label class="mde-label">画像 URL / 相対パス</label>';
    pUrl.appendChild(urlInput);
    panels.url = pUrl;

    const loadGallery = async () => {
      try {
        const res = await apiPost('/api/images', { pagePath: DATA.path });
        if (!res.images || !res.images.length) {
          pGallery.innerHTML = '<div class="mde-muted">docs/ 内に既存画像がありません。</div>';
          return;
        }
        const grid = document.createElement('div');
        grid.className = 'mde-gallery-grid';
        res.images.forEach((item) => {
          const card = document.createElement('button');
          card.type = 'button';
          card.className = 'mde-gallery-item';
          const src = mdToUrl(item.relPath, 'img');
          card.innerHTML = '<img src="' + escapeAttr(src) + '" alt="' + escapeAttr(item.name) + '"><span>' + escapeHtml(item.docPath) + '</span>';
          card.addEventListener('click', () => {
            grid.querySelectorAll('.mde-gallery-item').forEach((c) => c.classList.remove('is-selected'));
            card.classList.add('is-selected');
            selectedGalleryRel = item.relPath;
            if (!altInput.value) altInput.value = item.name.replace(/\.[^.]+$/, '');
          });
          grid.appendChild(card);
        });
        pGallery.innerHTML = '';
        pGallery.appendChild(grid);
      } catch (err) {
        pGallery.innerHTML = '<div class="mde-error">' + escapeHtml(err.message) + '</div>';
      }
    };

    const setTab = (id) => {
      activeTab = id;
      tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('is-active', b.dataset.tab === id));
      Object.keys(panels).forEach((k) => {
        panels[k].style.display = k === id ? '' : 'none';
      });
      if (id === 'gallery') loadGallery();
    };

    tabBtns.forEach((t) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'mde-tab-btn';
      b.dataset.tab = t.id;
      b.textContent = t.label;
      b.addEventListener('click', () => setTab(t.id));
      tabs.appendChild(b);
    });

    wrap.appendChild(tabs);
    wrap.appendChild(pUpload);
    wrap.appendChild(pGallery);
    wrap.appendChild(pUrl);

    const common = document.createElement('div');
    common.className = 'mde-form-grid';
    const altLbl = document.createElement('label');
    altLbl.className = 'mde-label';
    altLbl.textContent = '代替テキスト (alt)';
    const wLbl = document.createElement('label');
    wLbl.className = 'mde-label';
    wLbl.textContent = '幅 (px または %)';
    common.appendChild(altLbl);
    common.appendChild(altInput);
    common.appendChild(wLbl);
    common.appendChild(widthInput);
    wrap.appendChild(common);

    setTab(activeTab);

    openModal({
      title: existing ? '画像の編集' : '図・画像の挿入',
      body: wrap,
      buttons: [
        { label: 'キャンセル', onClick: (bd) => bd.remove() },
        {
          label: existing ? '更新' : '挿入',
          primary: true,
          onClick: (bd) => {
            const alt = altInput.value.trim();
            const widthVal = widthInput.value.trim();
            let src = '';
            let uploadId = null;
            if (activeTab === 'upload') {
              if (!selectedUpload) {
                showToast('画像ファイルを選択してください', 'error');
                return;
              }
              src = selectedUpload.data;
              uploadId = selectedUpload.id;
            } else if (activeTab === 'gallery') {
              if (!selectedGalleryRel) {
                showToast('画像を選択してください', 'error');
                return;
              }
              src = mdToUrl(selectedGalleryRel, 'img');
            } else {
              const raw = urlInput.value.trim();
              if (!raw) {
                showToast('画像 URL を入力してください', 'error');
                return;
              }
              src = isExternalOrSpecial(raw) ? raw : mdToUrl(raw, 'img');
            }

            if (existing) {
              pushUndo();
              existing.img.src = src;
              existing.img.alt = alt;
              if (uploadId) existing.img.setAttribute('data-mde-upload', uploadId);
              else existing.img.removeAttribute('data-mde-upload');
              existing.img.removeAttribute('height');
              if (!widthVal) {
                existing.img.removeAttribute('width');
                existing.img.style.width = '';
              } else if (widthVal.endsWith('%')) {
                existing.img.removeAttribute('width');
                existing.img.style.width = widthVal;
              } else {
                existing.img.style.width = '';
                existing.img.setAttribute('width', String(parseInt(widthVal, 10)));
              }
              markDirty(existing.blk);
              positionImageOverlay();
            } else {
              insertImageElement({ src, uploadId, alt, width: widthVal });
            }
            bd.remove();
          },
        },
      ],
    });
  }

  // ----------------------------------------------------------------- link popover & modal
  function showLinkPopover(a, blk) {
    hideLinkPopover();
    state.selectedLink = { a, blk };
    linkPopoverEl = document.createElement('div');
    linkPopoverEl.className = 'mde-ui mde-ctx-bar mde-link-popover';
    const target = urlToMd(a.getAttribute('href') || '', 'a');
    const span = document.createElement('span');
    span.className = 'mde-link-target';
    span.textContent = target;
    span.title = target;

    const editB = document.createElement('button');
    editB.type = 'button';
    editB.className = 'mde-mini-btn';
    editB.textContent = '編集';
    editB.addEventListener('click', () => {
      hideLinkPopover();
      openLinkModal({ a, blk });
    });

    const openB = document.createElement('button');
    openB.type = 'button';
    openB.className = 'mde-mini-btn';
    openB.textContent = '開く';
    openB.addEventListener('click', () => {
      window.open(a.href, '_blank', 'noopener,noreferrer');
    });

    const unlinkB = document.createElement('button');
    unlinkB.type = 'button';
    unlinkB.className = 'mde-mini-btn mde-mini-btn-danger';
    unlinkB.textContent = '解除';
    unlinkB.addEventListener('click', () => {
      pushUndo();
      while (a.firstChild) a.parentNode.insertBefore(a.firstChild, a);
      a.remove();
      markDirty(blk);
      hideLinkPopover();
    });

    linkPopoverEl.appendChild(span);
    linkPopoverEl.appendChild(editB);
    linkPopoverEl.appendChild(openB);
    linkPopoverEl.appendChild(unlinkB);
    document.body.appendChild(linkPopoverEl);

    const rect = a.getBoundingClientRect();
    linkPopoverEl.style.left = Math.max(8, Math.min(window.innerWidth - 360, rect.left)) + 'px';
    linkPopoverEl.style.top = (rect.bottom + 4) + 'px';
  }

  function hideLinkPopover() {
    state.selectedLink = null;
    if (linkPopoverEl) {
      linkPopoverEl.remove();
      linkPopoverEl = null;
    }
  }

  function openLinkModal(existing) {
    saveSelection();
    const curTarget = existing ? urlToMd(existing.a.getAttribute('href') || '', 'a') : '';
    const selText = existing
      ? existing.a.textContent
      : (state.lastRange ? state.lastRange.toString() : '');
    const curTitle = existing ? (existing.a.getAttribute('title') || '') : '';

    const wrap = document.createElement('div');
    wrap.className = 'mde-form';

    const textIn = document.createElement('input');
    textIn.type = 'text';
    textIn.className = 'mde-input';
    textIn.value = selText;
    textIn.placeholder = '表示テキスト';

    const modeSel = document.createElement('select');
    modeSel.className = 'mde-input';
    modeSel.innerHTML = '<option value="url">URL を直接入力</option><option value="page">サイト内ページから選択</option>';

    const urlIn = document.createElement('input');
    urlIn.type = 'text';
    urlIn.className = 'mde-input';
    urlIn.value = curTarget;
    urlIn.placeholder = 'https://example.com または #anchor';

    const pageWrap = document.createElement('div');
    pageWrap.style.display = 'none';
    const pageSel = document.createElement('select');
    pageSel.className = 'mde-input';
    const curDir = posixDir(DATA.path || '');
    Object.values(PAGES).sort().forEach((docPath) => {
      const opt = document.createElement('option');
      opt.value = relPath(curDir, docPath);
      opt.textContent = docPath;
      pageSel.appendChild(opt);
    });
    const anchorIn = document.createElement('input');
    anchorIn.type = 'text';
    anchorIn.className = 'mde-input';
    anchorIn.placeholder = 'アンカー（任意、例: section-id）';
    pageWrap.appendChild(pageSel);
    pageWrap.appendChild(anchorIn);

    const titleIn = document.createElement('input');
    titleIn.type = 'text';
    titleIn.className = 'mde-input';
    titleIn.value = curTitle;
    titleIn.placeholder = 'ツールチップ（任意）';

    modeSel.addEventListener('change', () => {
      const isPage = modeSel.value === 'page';
      urlIn.style.display = isPage ? 'none' : '';
      pageWrap.style.display = isPage ? 'flex' : 'none';
      pageWrap.style.flexDirection = 'column';
      pageWrap.style.gap = '6px';
    });

    const addField = (label, el) => {
      const l = document.createElement('label');
      l.className = 'mde-label';
      l.textContent = label;
      wrap.appendChild(l);
      wrap.appendChild(el);
    };
    addField('表示テキスト', textIn);
    addField('リンク先の種類', modeSel);
    addField('リンク先', urlIn);
    wrap.appendChild(pageWrap);
    addField('タイトル (任意)', titleIn);

    openModal({
      title: existing ? 'リンクの編集' : 'リンクの挿入',
      body: wrap,
      buttons: [
        { label: 'キャンセル', onClick: (bd) => bd.remove() },
        {
          label: existing ? '更新' : '挿入',
          primary: true,
          onClick: (bd) => {
            let mdHref = '';
            if (modeSel.value === 'page') {
              const anc = anchorIn.value.trim().replace(/^#/, '');
              mdHref = pageSel.value + (anc ? '#' + anc : '');
            } else {
              mdHref = urlIn.value.trim();
            }
            if (!mdHref) {
              showToast('リンク先を入力してください', 'error');
              return;
            }
            const href = isExternalOrSpecial(mdHref) ? mdHref : mdToUrl(mdHref, 'a');
            const label = textIn.value || mdHref;
            const title = titleIn.value.trim();
            if (existing) {
              pushUndo();
              existing.a.setAttribute('href', href);
              existing.a.textContent = label;
              if (title) existing.a.setAttribute('title', title);
              else existing.a.removeAttribute('title');
              markDirty(existing.blk);
            } else {
              const a = document.createElement('a');
              a.setAttribute('href', href);
              a.textContent = label;
              if (title) a.setAttribute('title', title);
              pushUndo();
              if (restoreSelection()) {
                const sel = window.getSelection();
                const range = sel.getRangeAt(0);
                const blk = blockForNode(range.commonAncestorContainer);
                if (blk) {
                  range.deleteContents();
                  range.insertNode(a);
                  range.setStartAfter(a);
                  range.collapse(true);
                  sel.removeAllRanges();
                  sel.addRange(range);
                  markDirty(blk);
                  bd.remove();
                  return;
                }
              }
              const nb = createNewBlock('paragraph', '', '<p></p>');
              nb.bodyEl.querySelector('p').appendChild(a);
              insertBlockAfter(getActiveBlock(), nb);
            }
            bd.remove();
          },
        },
      ],
    });
  }

  // ----------------------------------------------------------------- code block modal
  function parseFenceMarkdown(md) {
    const text = String(md || '').trim();
    const m = /^(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n?\1\s*$/.exec(text);
    if (!m) return { lang: 'python', title: '', linenums: '', code: text };
    const info = m[2].trim();
    const code = m[3];
    const langM = /^([\w+#.-]+)/.exec(info);
    const titleM = /title="([^"]*)"/.exec(info);
    const lnM = /linenums="([^"]*)"/.exec(info);
    return {
      lang: langM ? langM[1] : '',
      title: titleM ? titleM[1] : '',
      linenums: lnM ? lnM[1] : '',
      code,
    };
  }

  function buildFenceMarkdown(lang, title, linenums, code) {
    const cleanCode = String(code || '').replace(/\r\n/g, '\n').replace(/\n$/, '');
    const runs = cleanCode.match(/^`{3,}/gm) || [];
    const fence = '`'.repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
    const attrs = [];
    if (title) attrs.push('title="' + title.replace(/"/g, '\\"') + '"');
    if (linenums) attrs.push('linenums="' + linenums + '"');
    const info = (lang || '') + (attrs.length ? (lang ? ' ' : '') + attrs.join(' ') : '');
    return fence + info + '\n' + cleanCode + '\n' + fence;
  }

  function openCodeModal(existingBlk) {
    const parsed = existingBlk
      ? parseFenceMarkdown(existingBlk.dirty ? existingBlk.markdown : existingBlk.origContent)
      : { lang: 'python', title: '', linenums: '', code: '' };

    const wrap = document.createElement('div');
    wrap.className = 'mde-form';
    const row = document.createElement('div');
    row.className = 'mde-form-row';

    const langIn = document.createElement('input');
    langIn.type = 'text';
    langIn.className = 'mde-input';
    langIn.value = parsed.lang;
    langIn.placeholder = '例: python, bash, mermaid';
    langIn.setAttribute('list', 'mde-lang-list');
    const dl = document.createElement('datalist');
    dl.id = 'mde-lang-list';
    ['python', 'javascript', 'typescript', 'bash', 'powershell', 'yaml', 'json', 'markdown', 'html', 'css', 'sql', 'mermaid', 'text'].forEach((l) => {
      const o = document.createElement('option');
      o.value = l;
      dl.appendChild(o);
    });

    const titleIn = document.createElement('input');
    titleIn.type = 'text';
    titleIn.className = 'mde-input';
    titleIn.value = parsed.title;
    titleIn.placeholder = 'タイトル（任意）';

    const lnIn = document.createElement('input');
    lnIn.type = 'text';
    lnIn.className = 'mde-input';
    lnIn.value = parsed.linenums;
    lnIn.placeholder = '開始行（例: 1）';

    const mkField = (lbl, el) => {
      const g = document.createElement('div');
      g.className = 'mde-field';
      const l = document.createElement('label');
      l.className = 'mde-label';
      l.textContent = lbl;
      g.appendChild(l);
      g.appendChild(el);
      return g;
    };
    row.appendChild(mkField('言語', langIn));
    row.appendChild(mkField('タイトル (任意)', titleIn));
    row.appendChild(mkField('行番号開始 (任意)', lnIn));
    wrap.appendChild(row);
    wrap.appendChild(dl);

    const ta = document.createElement('textarea');
    ta.className = 'mde-code-ta';
    ta.value = parsed.code;
    ta.rows = 12;
    ta.placeholder = 'コードを入力...';
    ta.addEventListener('keydown', (e) => {
      if (isIme(e)) return;
      if (e.key === 'Tab') {
        e.preventDefault();
        insertTextInTextarea(ta, '    ');
      }
    });
    wrap.appendChild(ta);

    openModal({
      title: existingBlk ? 'コードブロックの編集' : 'コードブロック / Mermaid の挿入',
      wide: true,
      body: wrap,
      buttons: [
        { label: 'キャンセル', onClick: (bd) => bd.remove() },
        {
          label: existingBlk ? '更新' : '挿入',
          primary: true,
          onClick: async (bd) => {
            const md = buildFenceMarkdown(langIn.value.trim(), titleIn.value.trim(), lnIn.value.trim(), ta.value);
            try {
              const res = await apiPost('/api/render', { markdown: md });
              pushUndo();
              if (existingBlk) {
                existingBlk.markdown = md;
                existingBlk.dirty = true;
                existingBlk.bodyEl.innerHTML = res.html || '';
                rewriteRenderedUrls(existingBlk.bodyEl);
                prepareEditableDom(existingBlk, existingBlk.bodyEl);
                runMermaidIfNeeded(existingBlk.bodyEl);
                markDirty(existingBlk);
              } else {
                const nb = createNewBlock('fence', md, res.html || '');
                rewriteRenderedUrls(nb.bodyEl);
                insertBlockAfter(getActiveBlock(), nb);
                runMermaidIfNeeded(nb.bodyEl);
              }
              bd.remove();
            } catch (err) {
              showToast('レンダリングに失敗しました: ' + err.message, 'error');
            }
          },
        },
      ],
    });
  }

  // ----------------------------------------------------------------- admonition modal
  function openAdmonitionModal() {
    const wrap = document.createElement('div');
    wrap.className = 'mde-form';
    const typeSel = document.createElement('select');
    typeSel.className = 'mde-input';
    ADMONITION_TYPES.forEach((t) => {
      const o = document.createElement('option');
      o.value = t;
      o.textContent = t;
      typeSel.appendChild(o);
    });
    const styleSel = document.createElement('select');
    styleSel.className = 'mde-input';
    styleSel.innerHTML =
      '<option value="!!!">常時表示 (!!!)</option>' +
      '<option value="???">折りたたみ (???)</option>' +
      '<option value="???+">展開済み (???+)</option>';
    const titleIn = document.createElement('input');
    titleIn.type = 'text';
    titleIn.className = 'mde-input';
    titleIn.placeholder = 'タイトル（例: 補足）';
    const bodyTa = document.createElement('textarea');
    bodyTa.className = 'mde-input';
    bodyTa.rows = 4;
    bodyTa.placeholder = '本文を入力...';

    const addF = (lbl, el) => {
      const l = document.createElement('label');
      l.className = 'mde-label';
      l.textContent = lbl;
      wrap.appendChild(l);
      wrap.appendChild(el);
    };
    addF('種類', typeSel);
    addF('表示形式', styleSel);
    addF('タイトル', titleIn);
    addF('本文', bodyTa);

    openModal({
      title: '強調ボックス (admonition) の挿入',
      body: wrap,
      buttons: [
        { label: 'キャンセル', onClick: (bd) => bd.remove() },
        {
          label: '挿入',
          primary: true,
          onClick: async (bd) => {
            const titlePart = titleIn.value.trim() ? ' "' + titleIn.value.trim().replace(/"/g, '\\"') + '"' : '';
            const body = (bodyTa.value || '本文').split('\n').map((l) => '    ' + l).join('\n');
            const md = styleSel.value + ' ' + typeSel.value + titlePart + '\n' + body;
            try {
              const res = await apiPost('/api/render', { markdown: md });
              pushUndo();
              const nb = createNewBlock('admonition', md, res.html || '');
              rewriteRenderedUrls(nb.bodyEl);
              insertBlockAfter(getActiveBlock(), nb);
              bd.remove();
            } catch (err) {
              showToast('挿入に失敗しました: ' + err.message, 'error');
            }
          },
        },
      ],
    });
  }

  // ----------------------------------------------------------------- footnote modal
  function openFootnoteModal(existingBlk) {
    saveSelection();
    const cur = existingBlk ? parseFootnoteBlock(existingBlk.dirty ? existingBlk.markdown : existingBlk.origContent) : null;
    const wrap = document.createElement('div');
    wrap.className = 'mde-form';
    const labelIn = document.createElement('input');
    labelIn.type = 'text';
    labelIn.className = 'mde-input';
    labelIn.value = cur ? cur.label : nextFootnoteLabel();
    if (cur) labelIn.readOnly = true;
    const bodyTa = document.createElement('textarea');
    bodyTa.className = 'mde-input';
    bodyTa.rows = 3;
    bodyTa.value = cur ? cur.body : '';
    bodyTa.placeholder = '脚注の説明テキスト...';

    const l1 = document.createElement('label');
    l1.className = 'mde-label';
    l1.textContent = '脚注 ID';
    const l2 = document.createElement('label');
    l2.className = 'mde-label';
    l2.textContent = '内容';
    wrap.appendChild(l1);
    wrap.appendChild(labelIn);
    wrap.appendChild(l2);
    wrap.appendChild(bodyTa);

    openModal({
      title: existingBlk ? '脚注の編集' : '脚注の挿入',
      body: wrap,
      buttons: [
        { label: 'キャンセル', onClick: (bd) => bd.remove() },
        {
          label: existingBlk ? '更新' : '挿入',
          primary: true,
          onClick: (bd) => {
            const label = labelIn.value.trim().replace(/[\s\[\]^]/g, '-');
            const bodyText = bodyTa.value.trim();
            if (!label || !bodyText) {
              showToast('脚注 ID と内容を入力してください', 'error');
              return;
            }
            const md = '[^' + label + ']: ' + bodyText.replace(/\n/g, '\n    ');
            pushUndo();
            if (existingBlk) {
              existingBlk.markdown = md;
              markDirty(existingBlk);
            } else {
              // Insert inline ref
              const sup = document.createElement('sup');
              sup.setAttribute('data-mde-fn', label);
              const a = document.createElement('a');
              a.className = 'footnote-ref';
              a.href = '#fn:' + encodeURIComponent(label);
              a.textContent = label;
              sup.appendChild(a);
              if (restoreSelection()) {
                const sel = window.getSelection();
                const range = sel.getRangeAt(0);
                const blk = blockForNode(range.commonAncestorContainer);
                if (blk) {
                  range.collapse(false);
                  range.insertNode(sup);
                  range.setStartAfter(sup);
                  range.collapse(true);
                  sel.removeAllRanges();
                  sel.addRange(range);
                  markDirty(blk);
                }
              }
              const fnBlk = {
                uid: state.nextUid++,
                id: null,
                kind: 'footnote',
                origStart: null,
                origEnd: null,
                origRaw: '',
                origContent: '',
                trailingBlanks: 1,
                dirty: true,
                markdown: md,
                headingSuffix: '',
                rawMode: false,
                el: null,
                bodyEl: null,
                lineBtn: null,
              };
              state.blocks.push(fnBlk);
              markDirty(fnBlk);
            }
            renderFootnotesSection();
            bd.remove();
          },
        },
      ],
    });
  }

  // ----------------------------------------------------------------- diagnostics checker
  function runLocalDiagnostics() {
    const issues = [];
    const blocks = getBlocksContainer();
    const headings = Array.from(blocks.querySelectorAll('.mde-block-body h1, .mde-block-body h2, .mde-block-body h3, .mde-block-body h4, .mde-block-body h5, .mde-block-body h6'));
    const h1s = headings.filter((h) => h.tagName === 'H1');
    if (h1s.length === 0) {
      issues.push({ severity: 'warn', kind: 'heading', msg: 'H1 見出しがありません。', el: null });
    } else if (h1s.length > 1) {
      h1s.slice(1).forEach((h) => issues.push({ severity: 'warn', kind: 'heading', msg: 'H1 見出しが複数あります: ' + h.textContent.trim(), el: h }));
    }
    let prevLv = 0;
    const seenHeadings = new Set();
    headings.forEach((h) => {
      const lv = Number(h.tagName[1]);
      const txt = h.textContent.replace(/¶$/, '').trim();
      if (!txt) {
        issues.push({ severity: 'error', kind: 'heading', msg: '空の見出し (H' + lv + ') があります。', el: h });
      } else if (seenHeadings.has(txt)) {
        issues.push({ severity: 'warn', kind: 'heading', msg: '見出しが重複しています: ' + txt, el: h });
      } else {
        seenHeadings.add(txt);
      }
      if (prevLv > 0 && lv > prevLv + 1) {
        issues.push({ severity: 'warn', kind: 'heading', msg: '見出し階層が飛んでいます (H' + prevLv + ' → H' + lv + '): ' + txt, el: h });
      }
      prevLv = lv;
    });

    // Collect valid anchor IDs on page
    const validIds = new Set();
    rootEl.querySelectorAll('[id]').forEach((el) => validIds.add(el.id));
    state.blocks.forEach((b) => {
      if (b.kind === 'footnote') {
        const { label } = parseFootnoteBlock(b.dirty ? b.markdown : b.origContent);
        validIds.add('fn:' + label);
        validIds.add('fn:' + encodeURIComponent(label));
      }
    });

    const internalChecks = [];
    const externalUrls = new Set();

    blocks.querySelectorAll('.mde-block-body a').forEach((a) => {
      if (!a.hasAttribute('href')) return;
      if (a.closest('.highlight, .linenos, pre, .mde-ui')) return;
      if (a.classList.contains('headerlink') || a.classList.contains('footnote-ref') || a.classList.contains('footnote-backref')) return;
      const href = (a.getAttribute('href') || '').trim();
      if (!href) {
        issues.push({ severity: 'error', kind: 'link', msg: '空のリンクがあります: ' + (a.textContent.trim() || '(無題)'), el: a });
        return;
      }
      if (href.startsWith('#')) {
        const id = decodeURIComponent(href.slice(1));
        if (id && !validIds.has(id) && !validIds.has(href.slice(1))) {
          issues.push({ severity: 'error', kind: 'link', msg: 'ページ内アンカーが見つかりません: ' + href, el: a });
        }
        return;
      }
      if (/^https?:\/\//i.test(href)) {
        externalUrls.add(href);
        return;
      }
      if (/^(mailto:|tel:|javascript:)/i.test(href)) return;
      const mdTarget = urlToMd(href, 'a');
      const targetDoc = posixJoin(posixDir(DATA.path || ''), mdTarget.split(/[?#]/)[0]);
      if (Object.prototype.hasOwnProperty.call(DOC_TO_PAGE_URL, targetDoc)) return;
      if (!mdTarget.startsWith('#')) internalChecks.push({ el: a, url: a.href, label: mdTarget });
    });

    blocks.querySelectorAll('.mde-block-body img').forEach((img) => {
      const src = (img.getAttribute('src') || '').trim();
      if (!src) {
        issues.push({ severity: 'error', kind: 'image', msg: '画像の src が空です。', el: img });
        return;
      }
      if (src.startsWith('data:') || img.getAttribute('data-mde-upload')) return;
      if (img.complete && img.naturalWidth > 0) return;
      if (/^https?:\/\//i.test(src)) {
        externalUrls.add(src);
        return;
      }
      internalChecks.push({ el: img, url: img.src, label: urlToMd(src, 'img') });
    });

    return { issues, internalChecks, externalUrls: Array.from(externalUrls) };
  }

  async function toggleDiagnosticsDrawer() {
    if (state.diagnosticsOpen && diagDrawerEl) {
      diagDrawerEl.remove();
      diagDrawerEl = null;
      state.diagnosticsOpen = false;
      return;
    }
    state.diagnosticsOpen = true;
    diagDrawerEl = document.createElement('div');
    diagDrawerEl.className = 'mde-ui mde-diag-drawer';
    diagDrawerEl.innerHTML =
      '<div class="mde-diag-header">' +
        '<strong>品質チェック（見出し階層・リンク）</strong>' +
        '<div>' +
          '<button type="button" class="mde-mini-btn" data-act="recheck">再チェック</button> ' +
          (DATA.options && DATA.options.externalLinkCheck ? '<button type="button" class="mde-mini-btn" data-act="ext">外部リンク検証</button> ' : '') +
          '<button type="button" class="mde-icon-btn" data-act="close">✕</button>' +
        '</div>' +
      '</div>' +
      '<div class="mde-diag-body">チェック中...</div>';
    document.body.appendChild(diagDrawerEl);

    const runAndRender = async (checkExternal) => {
      const body = diagDrawerEl.querySelector('.mde-diag-body');
      body.innerHTML = '<div class="mde-muted">検査中...</div>';
      const { issues, internalChecks, externalUrls } = runLocalDiagnostics();

      // HEAD-check internal links & images (with GET fallback for 403/405)
      await Promise.all(internalChecks.map(async (item) => {
        try {
          let resp = await fetch(item.url, { method: 'HEAD' });
          if (resp.status === 403 || resp.status === 405) {
            resp = await fetch(item.url, { method: 'GET' });
          }
          if (!resp.ok) {
            issues.push({ severity: 'error', kind: 'link', msg: 'リンク先が見つかりません (HTTP ' + resp.status + '): ' + item.label, el: item.el });
          }
        } catch {
          issues.push({ severity: 'error', kind: 'link', msg: 'リンク先に接続できません: ' + item.label, el: item.el });
        }
      }));

      if (checkExternal && externalUrls.length) {
        try {
          const res = await apiPost('/api/check-urls', { urls: externalUrls });
          const results = res.results || {};
          externalUrls.forEach((u) => {
            const st = results[u];
            if (typeof st === 'number' && st >= 200 && st < 400) return;
            issues.push({ severity: 'warn', kind: 'external', msg: '外部URLを確認してください (' + st + '): ' + u, el: null });
          });
        } catch (err) {
          issues.push({ severity: 'warn', kind: 'external', msg: '外部リンク検証エラー: ' + err.message, el: null });
        }
      }

      const badge = toolbarEl && toolbarEl.querySelector('.mde-diag-badge');
      if (badge) {
        badge.textContent = String(issues.length);
        badge.hidden = issues.length === 0;
      }

      if (!issues.length) {
        body.innerHTML = '<div class="mde-diag-ok">問題は見つかりませんでした ✅</div>';
        return;
      }
      body.innerHTML = '';
      issues.forEach((iss) => {
        const row = document.createElement('div');
        row.className = 'mde-diag-item mde-diag-' + iss.severity;
        row.innerHTML = '<span class="mde-diag-sev">' + (iss.severity === 'error' ? 'エラー' : '警告') + '</span><span>' + escapeHtml(iss.msg) + '</span>';
        if (iss.el) {
          row.classList.add('mde-diag-clickable');
          row.addEventListener('click', () => {
            iss.el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            iss.el.classList.add('mde-flash');
            setTimeout(() => iss.el.classList.remove('mde-flash'), 1600);
          });
        }
        body.appendChild(row);
      });
    };

    diagDrawerEl.querySelector('[data-act="close"]').addEventListener('click', () => toggleDiagnosticsDrawer());
    diagDrawerEl.querySelector('[data-act="recheck"]').addEventListener('click', () => runAndRender(false));
    const extBtn = diagDrawerEl.querySelector('[data-act="ext"]');
    if (extBtn) extBtn.addEventListener('click', () => runAndRender(true));

    await runAndRender(false);
  }

  // ----------------------------------------------------------------- diff preview & save modal
  function collectUsedUploads(markdownText) {
    const ids = new Set();
    const re = /mde-upload:([A-Za-z0-9_-]+)/g;
    let m;
    while ((m = re.exec(markdownText)) !== null) ids.add(m[1]);
    return Array.from(ids).map((id) => state.uploadStore[id]).filter(Boolean);
  }

  function openSaveModal(onSavedCallback) {
    const rawMd = assembleFullText(false);
    const previewMd = assembleFullText(true);
    const uploads = collectUsedUploads(rawMd);

    const wrap = document.createElement('div');
    const tabs = document.createElement('div');
    tabs.className = 'mde-tabs';
    const bDiff = document.createElement('button');
    bDiff.type = 'button';
    bDiff.className = 'mde-tab-btn is-active';
    bDiff.textContent = '差分プレビュー';
    const bFull = document.createElement('button');
    bFull.type = 'button';
    bFull.className = 'mde-tab-btn';
    bFull.textContent = 'Markdown 全文（直接編集可）';
    tabs.appendChild(bDiff);
    tabs.appendChild(bFull);
    wrap.appendChild(tabs);

    if (uploads.length) {
      const upBox = document.createElement('div');
      upBox.className = 'mde-upload-summary';
      upBox.textContent = '保存される画像 (' + uploads.length + '件): ' + uploads.map((u) => 'docs/' + (DATA.imageDir || 'images') + '/' + u.name).join(', ');
      wrap.appendChild(upBox);
    }

    const diffPanel = document.createElement('div');
    diffPanel.className = 'mde-tab-panel';
    diffPanel.innerHTML = window.MdeDiff.renderUnifiedHtml(state.origFullText, previewMd, 3);

    const fullPanel = document.createElement('div');
    fullPanel.className = 'mde-tab-panel';
    fullPanel.style.display = 'none';
    const fullTa = document.createElement('textarea');
    fullTa.className = 'mde-code-ta';
    fullTa.rows = 18;
    fullTa.value = rawMd;
    fullPanel.appendChild(fullTa);

    let fullEdited = false;
    fullTa.addEventListener('input', () => {
      fullEdited = true;
    });

    bDiff.addEventListener('click', () => {
      bDiff.classList.add('is-active');
      bFull.classList.remove('is-active');
      diffPanel.style.display = '';
      fullPanel.style.display = 'none';
      if (fullEdited) {
        const preview = fullTa.value.replace(/mde-upload:([A-Za-z0-9_-]+)/g, (m, id) => (state.uploadStore[id] ? state.uploadStore[id].previewRel : m));
        diffPanel.innerHTML = window.MdeDiff.renderUnifiedHtml(state.origFullText, preview, 3);
      }
    });
    bFull.addEventListener('click', () => {
      bFull.classList.add('is-active');
      bDiff.classList.remove('is-active');
      diffPanel.style.display = 'none';
      fullPanel.style.display = '';
    });

    const reopenLabel = document.createElement('label');
    reopenLabel.className = 'mde-check-inline';
    const reopenCb = document.createElement('input');
    reopenCb.type = 'checkbox';
    reopenLabel.appendChild(reopenCb);
    reopenLabel.appendChild(document.createTextNode(' 保存後も編集モードを続ける'));

    wrap.appendChild(diffPanel);
    wrap.appendChild(fullPanel);
    wrap.appendChild(reopenLabel);

    openModal({
      title: '差分確認・保存 (' + (DATA.path || '') + ')',
      wide: true,
      body: wrap,
      buttons: [
        { label: 'キャンセル', onClick: (bd) => bd.remove() },
        {
          label: '保存して反映',
          primary: true,
          onClick: async (bd, btn) => {
            const finalText = fullEdited ? fullTa.value : rawMd;
            const usedUploads = collectUsedUploads(finalText);
            btn.disabled = true;
            btn.textContent = '保存中...';
            try {
              const res = await apiPost('/api/save', {
                path: DATA.path,
                hash: state.hash,
                content: finalText,
                uploads: usedUploads.map((u) => ({ id: u.id, name: u.name, data: u.data })),
              });
              state.hash = res.hash;
              state.lastSavedImages = res.images || [];
              setDirtyFlag(false);
              if (onSavedCallback) {
                bd.remove();
                onSavedCallback(res);
                return;
              }
              try {
                sessionStorage.setItem(TOAST_KEY, '保存しました: ' + res.path + (res.images && res.images.length ? ' (画像 ' + res.images.length + '件)' : ''));
                if (reopenCb.checked) sessionStorage.setItem(REOPEN_KEY, '1');
              } catch {
                // ignore storage errors
              }
              bd.remove();
              showToast('保存しました。リロードしています...', 'success');
              setTimeout(() => window.location.reload(), 1500);
            } catch (err) {
              btn.disabled = false;
              btn.textContent = '保存して反映';
              showToast('保存失敗: ' + err.message, 'error');
            }
          },
        },
      ],
    });
  }

  // ----------------------------------------------------------------- Git commit modal
  async function openGitModal() {
    const wrap = document.createElement('div');
    wrap.className = 'mde-form';
    wrap.innerHTML = '<div class="mde-muted">Git 状態を確認中...</div>';
    const modal = openModal({
      title: 'Git コミット',
      body: wrap,
      buttons: [
        { label: '閉じる', onClick: (bd) => bd.remove() },
        {
          label: 'コミット実行',
          primary: true,
          onClick: async (bd, btn) => {
            const msgIn = wrap.querySelector('.mde-git-msg');
            const message = msgIn ? msgIn.value.trim() : '';
            const paths = Array.from(wrap.querySelectorAll('.mde-git-file:checked')).map((cb) => cb.value);
            if (!paths.length) {
              showToast('コミットするファイルを選択してください', 'error');
              return;
            }
            if (!message) {
              showToast('コミットメッセージを入力してください', 'error');
              return;
            }
            btn.disabled = true;
            try {
              const res = await apiPost('/api/git/commit', { message, paths });
              bd.remove();
              showToast('コミットしました: ' + (res.output.split('\n')[0] || message), 'success');
            } catch (err) {
              btn.disabled = false;
              showToast('コミット失敗: ' + err.message, 'error');
            }
          },
        },
      ],
    });

    try {
      const status = await apiPost('/api/git/status', { pagePath: DATA.path });
      wrap.innerHTML = '';
      if (state.dirty) {
        const warn = document.createElement('div');
        warn.className = 'mde-warn-banner';
        warn.innerHTML = '<span>未保存の変更があります。先に保存することをおすすめします。</span> ';
        const saveFirst = document.createElement('button');
        saveFirst.type = 'button';
        saveFirst.className = 'mde-btn mde-btn-sm mde-btn-primary';
        saveFirst.textContent = '先に保存する';
        saveFirst.addEventListener('click', () => {
          modal.close();
          openSaveModal(() => openGitModal());
        });
        warn.appendChild(saveFirst);
        wrap.appendChild(warn);
      }

      const br = document.createElement('div');
      br.className = 'mde-git-branch';
      br.textContent = 'ブランチ: ' + (status.branch || '(unknown)');
      wrap.appendChild(br);

      if (!status.files || !status.files.length) {
        const empty = document.createElement('div');
        empty.className = 'mde-muted';
        empty.textContent = 'docs/ 配下にコミット対象の変更はありません。';
        wrap.appendChild(empty);
      } else {
        const list = document.createElement('div');
        list.className = 'mde-git-files';
        const recentRepoImages = new Set(state.lastSavedImages.map((p) => (status.docsRel ? status.docsRel + '/' + p : p)));
        status.files.forEach((f) => {
          const lbl = document.createElement('label');
          lbl.className = 'mde-git-file-row';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.className = 'mde-git-file';
          cb.value = f.path;
          if (f.path === status.currentRepoPath || recentRepoImages.has(f.path)) {
            cb.checked = true;
          }
          const st = document.createElement('span');
          st.className = 'mde-git-st';
          st.textContent = f.status.trim() || 'M';
          const p = document.createElement('span');
          p.textContent = f.path;
          lbl.appendChild(cb);
          lbl.appendChild(st);
          lbl.appendChild(p);
          list.appendChild(lbl);
        });
        wrap.appendChild(list);
      }

      const mLbl = document.createElement('label');
      mLbl.className = 'mde-label';
      mLbl.textContent = 'コミットメッセージ';
      const msgIn = document.createElement('input');
      msgIn.type = 'text';
      msgIn.className = 'mde-input mde-git-msg';
      msgIn.placeholder = '例: docs: ' + (DATA.path || 'ドキュメント') + ' を更新';
      wrap.appendChild(mLbl);
      wrap.appendChild(msgIn);
    } catch (err) {
      wrap.innerHTML = '<div class="mde-error">' + escapeHtml(err.message) + '</div>';
    }
  }

  // ----------------------------------------------------------------- overlays cleanup
  function hideOverlays() {
    hideImageOverlay();
    hideLinkPopover();
    if (tableBarEl) {
      tableBarEl.remove();
      tableBarEl = null;
    }
    document.querySelectorAll('.mde-table-picker').forEach((el) => el.remove());
  }

  // ----------------------------------------------------------------- global keyboard / paste / drop
  document.addEventListener('keydown', (e) => {
    if (isIme(e)) return;

    if (e.key === 'Escape') {
      if (document.querySelector('.mde-modal-backdrop')) {
        closeAllModals();
        e.preventDefault();
      } else if (state.selectedImg || state.selectedLink) {
        hideImageOverlay();
        hideLinkPopover();
      }
      return;
    }

    // Ctrl+E toggles edit mode
    if (isMod(e) && !e.shiftKey && e.key.toLowerCase() === 'e') {
      e.preventDefault();
      if (state.mode === 'view') enterEditMode();
      else exitEditMode(false);
      return;
    }

    if (state.mode !== 'edit') return;
    if (document.querySelector('.mde-modal-backdrop')) return;

    if (isMod(e) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      openSaveModal();
      return;
    }

    // If an image is selected and Delete/Backspace is pressed outside inputs
    if (state.selectedImg && (e.key === 'Delete' || e.key === 'Backspace')) {
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
        e.preventDefault();
        pushUndo();
        const { img, blk } = state.selectedImg;
        img.remove();
        markDirty(blk);
        hideImageOverlay();
        return;
      }
    }

    const activeTag = (document.activeElement && document.activeElement.tagName) || '';
    if (activeTag === 'TEXTAREA' || activeTag === 'INPUT' || activeTag === 'SELECT') return;

    if (isMod(e) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo();
      return;
    }
    if ((isMod(e) && e.key.toLowerCase() === 'y') || (isMod(e) && e.shiftKey && e.key.toLowerCase() === 'z')) {
      e.preventDefault();
      redo();
      return;
    }
    if (isMod(e) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openLinkModal(null);
      return;
    }
    if (isMod(e) && e.key === '`') {
      e.preventDefault();
      toggleInlineCode();
      return;
    }
    if (isMod(e) && e.shiftKey && e.key.toLowerCase() === 'x') {
      e.preventDefault();
      runFormatCommand('strikeThrough');
      return;
    }

    // Table Tab / Enter handling
    const tCtx = findActiveTableCell();
    if (tCtx) {
      if (e.key === 'Tab') {
        e.preventDefault();
        const allCells = [];
        tableRows(tCtx.table).forEach((r) => Array.from(r.children).forEach((c) => allCells.push(c)));
        const idx = allCells.indexOf(tCtx.cell);
        if (e.shiftKey) {
          if (idx > 0) focusEditableStart(allCells[idx - 1]);
        } else if (idx < allCells.length - 1) {
          focusEditableStart(allCells[idx + 1]);
        } else {
          tableOp('addRowBelow');
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        document.execCommand('insertLineBreak', false, null);
        if (tCtx.blk) markDirty(tCtx.blk);
        return;
      }
    }

    // Enter inside headings splits to paragraph below
    const sel = window.getSelection();
    if (e.key === 'Enter' && !e.shiftKey && sel && sel.rangeCount) {
      const node = sel.anchorNode;
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      const blk = blockForNode(node);
      if (blk && blk.kind === 'heading') {
        const h = el && el.closest('h1,h2,h3,h4,h5,h6');
        if (h && blk.bodyEl.contains(h)) {
          e.preventDefault();
          pushUndo();
          const range = sel.getRangeAt(0);
          const afterRange = document.createRange();
          afterRange.selectNodeContents(h);
          afterRange.setStart(range.endContainer, range.endOffset);
          const tail = afterRange.extractContents();
          const p = document.createElement('p');
          p.appendChild(tail);
          if (!p.textContent && !p.querySelector('img')) p.innerHTML = '<br>';
          const nb = createNewBlock('paragraph', '', '');
          nb.bodyEl.appendChild(p);
          markDirty(blk);
          insertBlockAfter(blk, nb);
          focusEditableStart(p);
          return;
        }
      }

      // Enter inside task list item
      const taskLi = el && el.closest && el.closest('li.task-list-item');
      if (taskLi && blk && blk.kind === 'list') {
        e.preventDefault();
        pushUndo();
        const clone = taskLi.cloneNode(true);
        clone.querySelectorAll('label.task-list-control, input[type="checkbox"]').forEach((x) => x.remove());
        if (!clone.textContent.trim()) {
          // Exit task list to paragraph
          const ul = taskLi.closest('ul');
          taskLi.remove();
          if (ul && !ul.querySelector('li')) {
            const p = document.createElement('p');
            p.innerHTML = '<br>';
            blk.bodyEl.innerHTML = '';
            blk.bodyEl.appendChild(p);
            blk.kind = 'paragraph';
            blk.el.setAttribute('data-mde-kind', 'paragraph');
            prepareEditableDom(blk, blk.bodyEl);
            markDirty(blk);
            focusEditableStart(p);
          } else {
            const nb = createNewBlock('paragraph', '', '<p><br></p>');
            markDirty(blk);
            insertBlockAfter(blk, nb);
            focusEditableStart(nb.bodyEl.querySelector('p'));
          }
          return;
        }
        const newLi = makeTaskLi('', false);
        taskLi.parentNode.insertBefore(newLi, taskLi.nextSibling);
        prepareEditableDom(blk, blk.bodyEl);
        markDirty(blk);
        const r = document.createRange();
        r.selectNodeContents(newLi);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
        return;
      }
    }

    // Tab / Shift+Tab inside list
    if (e.key === 'Tab' && sel && sel.rangeCount) {
      const node = sel.anchorNode;
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      const li = el && el.closest && el.closest('li');
      const blk = blockForNode(node);
      if (li && blk && blk.kind === 'list') {
        e.preventDefault();
        pushUndo();
        document.execCommand(e.shiftKey ? 'outdent' : 'indent', false, null);
        markDirty(blk);
        return;
      }
    }
  });

  document.addEventListener('selectionchange', () => {
    if (state.mode !== 'edit') return;
    saveSelection();
    updateToolbarState();
    updateTableToolbar();
  });

  document.addEventListener('paste', (e) => {
    if (state.mode !== 'edit') return;
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          insertImageFile(file);
          return;
        }
      }
    }
  });

  rootEl.addEventListener('dragover', (e) => {
    if (state.mode !== 'edit') return;
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
      e.preventDefault();
      rootEl.classList.add('mde-drop-active');
    }
  });
  rootEl.addEventListener('dragleave', (e) => {
    if (e.target === rootEl) rootEl.classList.remove('mde-drop-active');
  });
  rootEl.addEventListener('drop', (e) => {
    rootEl.classList.remove('mde-drop-active');
    if (state.mode !== 'edit') return;
    const files = e.dataTransfer && e.dataTransfer.files;
    if (!files || !files.length) return;
    const imgFile = Array.from(files).find((f) => f.type.startsWith('image/'));
    if (imgFile) {
      e.preventDefault();
      insertImageFile(imgFile);
    }
  });

  window.addEventListener('scroll', () => {
    if (state.mode === 'edit') {
      updateTableToolbar();
      positionImageOverlay();
    }
  }, { passive: true });
  window.addEventListener('resize', () => {
    updateHeaderOffset();
    if (state.mode === 'edit') {
      updateTableToolbar();
      positionImageOverlay();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (state.mode === 'edit' && state.dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  // ----------------------------------------------------------------- View-mode FAB
  function mountFab() {
    fabEl = document.createElement('div');
    fabEl.id = 'mde-fab';
    fabEl.className = 'mde-ui mde-fab';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'mde-fab-btn mde-fab-primary';
    editBtn.textContent = '✏️ 編集';
    editBtn.title = 'このページを編集 (Ctrl+E)';
    editBtn.addEventListener('click', () => enterEditMode());
    fabEl.appendChild(editBtn);

    const vsBtn = document.createElement('a');
    vsBtn.className = 'mde-fab-btn';
    vsBtn.href = buildVsCodeUrl(DATA.absPath, 1);
    vsBtn.textContent = 'VS Code';
    vsBtn.title = (DATA.path || '') + ' を VS Code で開く';
    fabEl.appendChild(vsBtn);

    if (DATA.options && DATA.options.gitCommit) {
      const gitBtn = document.createElement('button');
      gitBtn.type = 'button';
      gitBtn.className = 'mde-fab-btn';
      gitBtn.textContent = 'Git';
      gitBtn.title = 'docs/ の変更を Git コミット';
      gitBtn.addEventListener('click', () => openGitModal());
      fabEl.appendChild(gitBtn);
    }

    document.body.appendChild(fabEl);
  }

  mountFab();

  // Restore post-save toast / reopen edit mode
  try {
    const savedMsg = sessionStorage.getItem(TOAST_KEY);
    if (savedMsg) {
      sessionStorage.removeItem(TOAST_KEY);
      showToast(savedMsg, 'success');
    }
    if (sessionStorage.getItem(REOPEN_KEY) === '1') {
      sessionStorage.removeItem(REOPEN_KEY);
      setTimeout(() => enterEditMode(), 80);
    }
  } catch {
    // ignore storage errors
  }
})();
