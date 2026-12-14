'use strict';
/*
 * Daytrail - private Obsidian plugin.
 *
 * Storage format (inside the daily note of each date, in the folder you pick):
 *   - 09:00 A jot                      -> jot
 *   - [ ] 09:00 A task                 -> open task   ([x] when done)
 *   <tab>- a sub jot                   -> child of the jot above
 * Inline #tags and [[links]] are plain markdown. "#reviewed" and "#later" are
 * the two markers the plugin itself writes (Review tab and Now/Later tray).
 */
const obsidian = require('obsidian');
const { Plugin, ItemView, PluginSettingTab, Setting, Notice, TFile, TFolder, normalizePath } = obsidian;

const VIEW_TYPE = 'daytrail-view';
const DEFAULT_SETTINGS = {
  folder: '',
  dateFormat: 'YYYY-MM-DD',
  heading: '',
  streamDays: 7,
  taskDays: 30,
  createMissing: true,
  collapsed: {},
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const HIDDEN_TAGS = new Set(['reviewed', 'later', 'highlight']);

/* ------------------------------------------------------------------ dates */

const pad = (n) => String(n).padStart(2, '0');
const dateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - y0) / 86400000 + 1) / 7);
}

const FMT_TOKENS = /\[([^\]]*)\]|YYYY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|mm/g;

function formatDate(d, fmt) {
  if (typeof window.moment === 'function') return window.moment(d).format(fmt);
  return fmt.replace(FMT_TOKENS, (tok, lit) => {
    if (lit !== undefined) return lit;
    switch (tok) {
      case 'YYYY': return String(d.getFullYear());
      case 'MMMM': return MONTHS_LONG[d.getMonth()];
      case 'MMM': return MONTHS[d.getMonth()];
      case 'MM': return pad(d.getMonth() + 1);
      case 'M': return String(d.getMonth() + 1);
      case 'DD': return pad(d.getDate());
      case 'D': return String(d.getDate());
      case 'dddd': return WEEKDAYS_LONG[d.getDay()];
      case 'ddd': return WEEKDAYS[d.getDay()];
      case 'HH': return pad(d.getHours());
      case 'mm': return pad(d.getMinutes());
    }
    return tok;
  });
}

function parseDateByFormat(str, fmt) {
  if (typeof window.moment === 'function') {
    const m = window.moment(str, fmt, true);
    return m.isValid() ? m.toDate() : null;
  }
  // Minimal fallback: numeric YYYY / MM / M / DD / D tokens only.
  const order = [];
  let re = '';
  let last = 0;
  for (const m of fmt.matchAll(FMT_TOKENS)) {
    re += escapeRe(fmt.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) re += escapeRe(m[1]);
    else if (m[0] === 'YYYY') { re += '(\\d{4})'; order.push('y'); }
    else if (m[0] === 'MM') { re += '(\\d{2})'; order.push('m'); }
    else if (m[0] === 'M') { re += '(\\d{1,2})'; order.push('m'); }
    else if (m[0] === 'DD') { re += '(\\d{2})'; order.push('d'); }
    else if (m[0] === 'D') { re += '(\\d{1,2})'; order.push('d'); }
    else return null;
  }
  re += escapeRe(fmt.slice(last));
  const mt = new RegExp('^' + re + '$').exec(str);
  if (!mt) return null;
  const v = {};
  order.forEach((k, i) => { v[k] = parseInt(mt[i + 1], 10); });
  if (!v.y || !v.m || !v.d) return null;
  const out = new Date(v.y, v.m - 1, v.d);
  return out.getMonth() === v.m - 1 ? out : null;
}

function dayLabel(date, today) {
  const diff = Math.round((startOfDay(today) - startOfDay(date)) / 86400000);
  const md = `${MONTHS[date.getMonth()]} ${date.getDate()}`;
  return (diff === 0 ? 'Today · ' : diff === 1 ? 'Yesterday · ' : '') + md;
}

/* ---------------------------------------------------------------- parsing */

const ENTRY_RE = /^([-*+])\s+(?:\[([ xX])\]\s+)?(\d{1,2}:\d{2})\s+(.*)$/;
const CHILD_RE = /^(\s+)([-*+])\s+(?:\[([ xX])\]\s+)?(.*)$/;
const TAG_RE = /(?<=^|\s)#([^\s#.,;:!?()\[\]{}"']+)/gu;
const WEB_URL_RE = /https?:\/\/[^\s<>()]+/i;

function tagsOf(text) {
  const out = [];
  for (const m of text.matchAll(TAG_RE)) if (!/^\d+$/.test(m[1])) out.push(m[1]);
  return out;
}
const hasTag = (text, tag) => tagsOf(text).some((t) => t.toLowerCase() === tag.toLowerCase());

function parseNote(text, date) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const key = dateKey(date);
  const entries = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = ENTRY_RE.exec(line);
    if (m) {
      const [h, mi] = m[3].split(':');
      cur = {
        id: `${key}#${i}`,
        date,
        dateKey: key,
        line: i,
        end: i + 1,
        raw: line,
        bullet: m[1],
        task: m[2] === undefined ? null : m[2] === ' ' ? 'open' : 'done',
        timeRaw: m[3],
        time: `${pad(+h)}:${mi}`,
        text: m[4],
        children: [],
      };
      cur.reviewed = hasTag(cur.text, 'reviewed');
      cur.later = hasTag(cur.text, 'later');
      cur.highlighted = hasTag(cur.text, 'highlight');
      entries.push(cur);
      continue;
    }
    if (cur) {
      const c = CHILD_RE.exec(line);
      if (c) {
        cur.children.push({ line: i, indent: c[1], bullet: c[2], check: c[3] === undefined ? null : c[3], text: c[4] });
        cur.end = i + 1;
        continue;
      }
    }
    cur = null;
  }
  return { entries, lines, eol };
}

function entryLine(e, text, task = e.task) {
  const box = task ? `[${task === 'done' ? 'x' : ' '}] ` : '';
  return `${e.bullet} ${box}${e.timeRaw} ${text}`;
}

function relocate(note, entry) {
  return (
    note.entries.find((e) => e.line === entry.line && e.raw === entry.raw) ||
    note.entries.find((e) => e.raw === entry.raw)
  );
}

function insertLines(data, out, heading) {
  const eol = data.includes('\r\n') ? '\r\n' : '\n';
  const lines = data.length ? data.split(/\r?\n/) : [];
  const trimEnd = () => { while (lines.length && lines[lines.length - 1].trim() === '') lines.pop(); };
  const needsGap = () => {
    const last = lines[lines.length - 1];
    return last !== undefined && last.trim() !== '' && !/^\s*[-*+]\s/.test(last);
  };
  heading = (heading || '').trim();
  if (!heading) {
    trimEnd();
    if (needsGap()) lines.push('');
    lines.push(...out);
    return lines.join(eol) + eol;
  }
  const norm = /^#{1,6}\s/.test(heading) ? heading : '## ' + heading;
  const level = /^#+/.exec(norm)[0].length;
  const idx = lines.findIndex((l) => l.trim().toLowerCase() === norm.toLowerCase());
  if (idx < 0) {
    trimEnd();
    if (lines.length) lines.push('');
    lines.push(norm, ...out);
    return lines.join(eol) + eol;
  }
  let end = lines.length;
  for (let i = idx + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s/.exec(lines[i]);
    if (m && m[1].length <= level) { end = i; break; }
  }
  let at = end;
  while (at > idx + 1 && lines[at - 1].trim() === '') at--;
  lines.splice(at, 0, ...out);
  return lines.join(eol);
}

/* ------------------------------------------------------------------- store */

class Store {
  constructor(plugin) {
    this.plugin = plugin;
    this.cache = new Map();
  }
  get app() { return this.plugin.app; }
  get s() { return this.plugin.settings; }

  folderPrefix() {
    const f = normalizePath(this.s.folder || '/');
    return f === '' || f === '/' ? '' : f + '/';
  }
  pathFor(date) { return normalizePath(this.folderPrefix() + formatDate(date, this.s.dateFormat) + '.md'); }
  getFile(date) {
    const f = this.app.vault.getAbstractFileByPath(this.pathFor(date));
    return f instanceof TFile ? f : null;
  }
  inFolder(path) { return path.endsWith('.md') && path.startsWith(this.folderPrefix()); }
  dateOfPath(path) {
    if (!this.inFolder(path)) return null;
    return parseDateByFormat(path.slice(this.folderPrefix().length, -3), this.s.dateFormat);
  }
  invalidate(path) { if (path) this.cache.delete(path); else this.cache.clear(); }

  async entriesFor(date) {
    const file = this.getFile(date);
    return file ? this.entriesOfFile(file, date) : [];
  }
  async entriesOfFile(file, date) {
    let c = this.cache.get(file.path);
    if (!c) {
      const text = await this.app.vault.read(file);
      c = { entries: parseNote(text, date).entries };
      this.cache.set(file.path, c);
    }
    return c.entries;
  }
  async scanAll() {
    const out = [];
    const folderPath = normalizePath(this.s.folder || '');
    const folder = folderPath ? this.app.vault.getAbstractFileByPath(folderPath) : this.app.vault.getRoot();
    if (!(folder instanceof TFolder)) return out;
    const visit = async (dir, recursive) => {
      for (const child of dir.children) {
        if (child instanceof TFolder) {
          if (recursive) await visit(child, true);
          continue;
        }
        if (!(child instanceof TFile) || child.extension !== 'md') continue;
        const d = this.dateOfPath(child.path);
        if (d) out.push({ date: d, key: dateKey(d), entries: await this.entriesOfFile(child, d) });
      }
    };
    await visit(folder, !!folderPath);
    out.sort((a, b) => b.key.localeCompare(a.key));
    return out;
  }

  /* ---- writing ---- */

  async ensureFolder(dir) {
    let cur = '';
    for (const part of dir.split('/')) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(cur)) await this.app.vault.createFolder(cur);
    }
  }
  async initialContent(date, path) {
    try {
      const opts = this.app.internalPlugins?.getPluginById?.('daily-notes')?.instance?.options;
      let tp = opts?.template;
      if (!tp) return '';
      tp = normalizePath(tp);
      if (!tp.endsWith('.md')) tp += '.md';
      const f = this.app.vault.getAbstractFileByPath(tp);
      if (!(f instanceof TFile)) return '';
      const raw = await this.app.vault.read(f);
      const title = path.split('/').pop().replace(/\.md$/, '');
      return raw
        .replace(/{{\s*date\s*(?::([^}]+?))?\s*}}/gi, (_, fmt) => formatDate(date, (fmt || 'YYYY-MM-DD').trim()))
        .replace(/{{\s*time\s*(?::([^}]+?))?\s*}}/gi, (_, fmt) => formatDate(new Date(), (fmt || 'HH:mm').trim()))
        .replace(/{{\s*title\s*}}/gi, title);
    } catch (e) {
      return '';
    }
  }
  async ensureFile(date) {
    const ex = this.getFile(date);
    if (ex) return ex;
    if (!this.s.createMissing) throw new Error('There is no daily note for that date and creating notes is turned off in the Daytrail settings.');
    const path = this.pathFor(date);
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    if (dir) await this.ensureFolder(dir);
    return this.app.vault.create(path, await this.initialContent(date, path));
  }

  async addJot(rawText, { task = false, tag = null, date = new Date() } = {}) {
    const parts = rawText.split(/\r?\n/).map((l) => l.trim());
    let first = parts.shift() || '';
    const rest = parts.filter(Boolean);
    if (!first) return;
    if (tag && !hasTag(first, tag)) first += ` #${tag}`;
    const out = [`- ${task ? '[ ] ' : ''}${hhmm(date)} ${first}`, ...rest.map((r) => `\t- ${r}`)];
    const file = await this.ensureFile(date);
    await this.app.vault.process(file, (data) => insertLines(data, out, this.s.heading));
    this.invalidate(file.path);
  }

  async updateEntries(entries, mutator) {
    if (!entries.length) return true;
    const file = this.getFile(entries[0].date);
    if (!file) return false;
    let ok = true;
    await this.app.vault.process(file, (data) => {
      const note = parseNote(data, entries[0].date);
      const hits = entries.map((e) => relocate(note, e));
      if (hits.some((h) => !h)) { ok = false; return data; }
      hits.sort((a, b) => b.line - a.line).forEach((hit) => mutator(note.lines, hit));
      return note.lines.join(note.eol);
    });
    this.invalidate(file.path);
    if (!ok) new Notice('Daytrail: that jot changed on disk, refreshing.');
    return ok;
  }
  updateEntry(entry, mutator) { return this.updateEntries([entry], mutator); }

  setText(entry, text) {
    return this.updateEntry(entry, (lines, hit) => { lines[hit.line] = entryLine(hit, text); });
  }
  setTask(entry, state) {
    return this.updateEntry(entry, (lines, hit) => { lines[hit.line] = entryLine(hit, hit.text, state); });
  }
  deleteEntry(entry) {
    return this.updateEntry(entry, (lines, hit) => { lines.splice(hit.line, hit.end - hit.line); });
  }
  setTag(entries, tag, on) {
    return this.updateEntries(entries, (lines, hit) => {
      let t = hit.text;
      const has = hasTag(t, tag);
      if (on && !has) t = `${t} #${tag}`;
      if (!on && has) t = t.replace(new RegExp(`(^|\\s)#${escapeRe(tag)}(?=$|[\\s.,;:!?)])`, 'i'), '').trim();
      lines[hit.line] = entryLine(hit, t);
    });
  }
  addChild(entry, text) {
    return this.updateEntry(entry, (lines, hit) => {
      const indent = hit.children[0] ? hit.children[0].indent : '\t';
      lines.splice(hit.end, 0, `${indent}- ${text}`);
    });
  }
  editChild(entry, child, text) {
    return this.updateEntry(entry, (lines, hit) => {
      const c = hit.children.find((x) => x.line === child.line && x.text === child.text);
      if (!c) return;
      lines[c.line] = `${c.indent}${c.bullet} ${c.check !== null ? `[${c.check}] ` : ''}${text}`;
    });
  }
  deleteChild(entry, child) {
    return this.updateEntry(entry, (lines, hit) => {
      const c = hit.children.find((x) => x.line === child.line && x.text === child.text);
      if (c) lines.splice(c.line, 1);
    });
  }
}

/* -------------------------------------------------------------------- dom */

function h(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

const ICONS = {
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M9 13h6M9 17h6"/>',
  ext: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  star: '<path d="m12 3 2.7 5.5 6.1.9-4.4 4.3 1 6.1-5.4-2.9-5.4 2.9 1-6.1-4.4-4.3 6.1-.9L12 3z"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  chev: '<path d="m6 9 6 6 6-6"/>',
  chevUp: '<path d="m18 15-6-6-6 6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  hash: '<path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18"/>',
  enter: '<path d="M20 4v7a4 4 0 0 1-4 4H4"/><path d="m9 10-5 5 5 5"/>',
  later: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  now: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
};

function svg(inner, attrs) {
  const doc = new DOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg" ${attrs}>${inner}</svg>`,
    'image/svg+xml'
  );
  return document.importNode(doc.documentElement, true);
}

function icon(name, cls) {
  const s = h('span', 'dt-icon' + (cls ? ' ' + cls : ''));
  s.append(svg(ICONS[name], 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"'));
  return s;
}

function caret(open) {
  const s = h('span', 'dt-caret' + (open ? ' is-open' : ''));
  s.append(svg('<path d="M2.5 1.5v7l5.5-3.5z" fill="currentColor"/>', 'viewBox="0 0 10 10"'));
  return s;
}

function button(cls, title, child, onClick) {
  const b = h('button', cls);
  b.type = 'button';
  if (title) b.setAttribute('aria-label', title), (b.title = title);
  if (child) b.append(child);
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

/* "sure?" two-step click for destructive buttons */
function confirmClick(btn, fn) {
  let armed = null;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (armed) { clearTimeout(armed); armed = null; btn.classList.remove('is-armed'); fn(); return; }
    btn.classList.add('is-armed');
    armed = setTimeout(() => { armed = null; btn.classList.remove('is-armed'); }, 2500);
  });
}

function seg(options, active, onChange, cls) {
  const wrap = h('div', 'dt-seg' + (cls ? ' ' + cls : ''));
  options.forEach((o) => {
    const b = h('button', 'dt-seg-btn' + (o.id === active ? ' is-active' : ''));
    b.type = 'button';
    b.append(document.createTextNode(o.label));
    if (o.count != null) b.append(h('span', 'dt-seg-count', String(o.count)));
    b.addEventListener('click', () => onChange(o.id));
    wrap.append(b);
  });
  return wrap;
}

/* ------------------------------------------------ [[link]] and #tag suggest */

class SuggestPopup {
  constructor(plugin, ta) {
    this.plugin = plugin;
    this.ta = ta;
    this.items = [];
    this.sel = 0;
    this.ctx = null;
    this.el = null;
    this.onInput = () => this.update();
    this.onKey = (e) => this.key(e);
    this.onBlur = () => this.close();
    this.onNav = (e) => { if (e.type === 'click' || ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) this.update(); };
    ta.addEventListener('input', this.onInput);
    ta.addEventListener('keydown', this.onKey);
    ta.addEventListener('blur', this.onBlur);
    ta.addEventListener('click', this.onNav);
    ta.addEventListener('keyup', this.onNav);
  }
  isOpen() { return !!this.el; }
  destroy() {
    const ta = this.ta;
    ta.removeEventListener('input', this.onInput);
    ta.removeEventListener('keydown', this.onKey);
    ta.removeEventListener('blur', this.onBlur);
    ta.removeEventListener('click', this.onNav);
    ta.removeEventListener('keyup', this.onNav);
    this.close();
  }
  close() {
    if (this.el) { this.el.remove(); this.el = null; }
  }
  context() {
    const ta = this.ta;
    const pos = ta.selectionStart;
    if (pos !== ta.selectionEnd) return null;
    const before = ta.value.slice(0, pos);
    let m = /\[\[([^\[\]\n|]*)$/.exec(before);
    if (m) return { type: 'link', query: m[1], start: pos - m[0].length, end: pos };
    m = /(?:^|\s)#([^\s#.,;:!?()\[\]{}"']*)$/.exec(before);
    if (m) return { type: 'tag', query: m[1], start: pos - m[1].length - 1, end: pos };
    return null;
  }
  update() {
    const ctx = this.context();
    if (!ctx) return this.close();
    this.ctx = ctx;
    this.items = ctx.type === 'link' ? this.linkItems(ctx.query) : this.tagItems(ctx.query);
    if (!this.items.length && ctx.type === 'tag') return this.close();
    this.sel = 0;
    this.render();
  }
  linkItems(q) {
    const files = this.plugin.app.vault.getMarkdownFiles();
    const basenameCounts = new Map();
    files.forEach((f) => basenameCounts.set(f.basename, (basenameCounts.get(f.basename) || 0) + 1));
    const ql = q.trim().toLowerCase();
    const words = ql.split(/\s+/).filter(Boolean);
    const scored = [];
    for (const f of files) {
      const name = f.basename.toLowerCase();
      const path = f.path.toLowerCase();
      let s;
      if (!ql) s = 5;
      else if (name === ql) s = 0;
      else if (name.startsWith(ql)) s = 1;
      else if (name.includes(ql)) s = 2;
      else if (words.every((w) => path.includes(w))) s = 3;
      else if (ql.length < 3) continue;
      else {
        let i = 0;
        for (const ch of name) if (ch === ql[i]) i++;
        if (i === ql.length) s = 4;
        else continue;
      }
      scored.push({ f, s });
    }
    scored.sort((a, b) => a.s - b.s || (a.s === 5 ? b.f.stat.mtime - a.f.stat.mtime : a.f.basename.length - b.f.basename.length));
    return scored.slice(0, 8).map(({ f }) => ({
      kind: 'link',
      file: f,
      duplicate: basenameCounts.get(f.basename) > 1,
      label: f.basename,
      sub: f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '',
    }));
  }
  tagItems(q) {
    const tags = this.plugin.app.metadataCache.getTags ? this.plugin.app.metadataCache.getTags() : {};
    const ql = q.toLowerCase();
    return Object.entries(tags)
      .map(([t, n]) => ({ kind: 'tag', label: t.replace(/^#/, ''), n }))
      .filter((t) => !HIDDEN_TAGS.has(t.label) && t.label.toLowerCase().includes(ql) && t.label.toLowerCase() !== ql)
      .sort((a, b) => b.n - a.n)
      .slice(0, 8);
  }
  key(e) {
    if (!this.el || e.isComposing) return;
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    const n = this.items.length;
    if (e.key === 'ArrowDown') { stop(); this.sel = n ? (this.sel + 1) % n : 0; this.render(); }
    else if (e.key === 'ArrowUp') { stop(); this.sel = n ? (this.sel - 1 + n) % n : 0; this.render(); }
    else if ((e.key === 'Enter' || e.key === 'Tab') && n) { stop(); this.choose(this.items[this.sel]); }
    else if (e.key === 'Escape') { stop(); this.close(); }
  }
  choose(item) {
    const { ta, ctx } = this;
    const v = ta.value;
    let ins;
    let end = ctx.end;
    if (ctx.type === 'link') {
      ins = `[[${item.duplicate ? item.file.path.replace(/\.md$/, '') : item.label}]]`;
      if (v.slice(end, end + 2) === ']]') end += 2;
    } else {
      ins = `#${item.label} `;
    }
    ta.value = v.slice(0, ctx.start) + ins + v.slice(end);
    const pos = ctx.start + ins.length;
    ta.setSelectionRange(pos, pos);
    this.close();
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  render() {
    if (!this.el) {
      this.el = h('div', 'dt-suggest');
      document.body.append(this.el);
    }
    const el = this.el;
    el.replaceChildren();
    const head = h('div', 'dt-suggest-head', this.ctx.type === 'link' ? 'Link to note' : 'Tags');
    el.append(head);
    if (!this.items.length) el.append(h('div', 'dt-suggest-empty', 'No matching notes'));
    this.items.forEach((it, i) => {
      const row = h('div', 'dt-suggest-item' + (i === this.sel ? ' is-sel' : ''));
      row.append(it.kind === 'link' ? icon('file') : icon('hash'));
      row.append(h('span', 'dt-suggest-label', it.label));
      if (it.kind === 'link' && it.sub) row.append(h('span', 'dt-suggest-sub', it.sub));
      if (it.kind === 'tag') row.append(h('span', 'dt-suggest-sub', String(it.n)));
      row.addEventListener('mousedown', (e) => { e.preventDefault(); this.choose(it); });
      row.addEventListener('mousemove', () => {
        if (this.sel !== i) { this.sel = i; el.querySelectorAll('.dt-suggest-item').forEach((r, j) => r.classList.toggle('is-sel', j === i)); }
      });
      el.append(row);
    });
    el.append(h('div', 'dt-suggest-foot', '↑↓ navigate   ↵ select   esc close'));
    const r = this.ta.getBoundingClientRect();
    el.style.left = Math.max(8, r.left) + 'px';
    el.style.width = Math.min(Math.max(r.width, 300), 460) + 'px';
    let top = r.bottom + 4;
    if (top + el.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - el.offsetHeight - 4);
    el.style.top = top + 'px';
    const sel = el.querySelector('.is-sel');
    if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
  }
}

/* ------------------------------------------------------------------- view */

const RICH_RE = /\[\[([^\]\n]+?)\]\]|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])|(?<=^|\s)#([^\s#.,;:!?()\[\]{}"']+)/gu;

class DaytrailView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.tab = 'today';
    this.trayTab = 'now';
    this.trayExpanded = false;
    this.trayCollapsed = false;
    this.reviewRange = '7';
    this.reviewFilter = 'todo';
    this.searchOpen = false;
    this.searchQuery = '';
    this.draft = { text: '', task: false };
    this.editing = 0;
    this.pending = false;
    this.token = 0;
    this.suggests = new Set();
    this.reopenAdd = null;
    this.lastDay = dateKey(new Date());
    this.headerKey = null;
  }
  get store() { return this.plugin.store; }
  get settings() { return this.plugin.settings; }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Daytrail'; }
  getIcon() { return 'notebook-pen'; }

  async onOpen() {
    this.contentEl.classList.add('daytrail-view');
    const wrap = h('div', 'dt-wrap');
    this.headerEl = h('div', 'dt-top');
    this.bodyEl = h('div', 'dt-body');
    wrap.append(this.headerEl, this.bodyEl);
    this.contentEl.replaceChildren(wrap);
    this.registerInterval(window.setInterval(() => this.tick(), 15000));
    await this.refresh();
  }
  async onClose() {
    clearTimeout(this._t);
    this.destroySuggests();
  }

  tick() {
    const now = new Date();
    if (this.timeEl && this.timeEl.isConnected) this.timeEl.textContent = hhmm(now);
    if (dateKey(now) !== this.lastDay) {
      this.lastDay = dateKey(now);
      this.headerKey = null;
      this.refresh();
    }
  }

  focusComposer() {
    this.setTab('today');
    setTimeout(() => this.composerTa && this.composerTa.focus(), 50);
  }

  setTab(tab) {
    if (this.tab === tab) return;
    this.tab = tab;
    this.headerKey = null;
    this.refresh();
  }

  scheduleRefresh() {
    clearTimeout(this._t);
    this._t = setTimeout(() => this.refresh(), 200);
  }

  async refresh() {
    // safety net: an editor that vanished without closing must not freeze the view
    if (this.editing > 0 && !this.bodyEl.querySelector('.dt-edit')) this.editing = 0;
    if (this.editing > 0) { this.pending = true; return; }
    this.pending = false;
    const my = ++this.token;
    let data;
    try {
      data = await this.loadData();
    } catch (e) {
      console.error('Daytrail', e);
      data = { today: new Date(), error: e };
    }
    if (my !== this.token || this.editing > 0) { if (this.editing > 0) this.pending = true; return; }
    this.renderAll(data);
  }

  async loadData() {
    const st = this.store;
    const s = this.settings;
    const today = new Date();
    const out = { today, todayPath: st.pathFor(today), todayFile: st.getFile(today) };
    const dayAt = async (i) => {
      const d = addDays(today, -i);
      return { date: d, key: dateKey(d), ago: i, entries: await st.entriesFor(d) };
    };
    if (this.tab === 'today') {
      out.days = [];
      for (let i = 0; i < s.streamDays; i++) out.days.push(await dayAt(i));
      out.tasks = [];
      for (let i = 0; i < s.taskDays; i++) {
        const entries = i < out.days.length ? out.days[i].entries : (await dayAt(i)).entries;
        entries.forEach((e) => { if (e.task === 'open') out.tasks.push(e); });
      }
      out.tasks.sort((a, b) => b.dateKey.localeCompare(a.dateKey) || b.time.localeCompare(a.time));
    } else if (this.tab === 'review') {
      const offsets = this.reviewRange === '1' ? [1] : Array.from({ length: +this.reviewRange }, (_, i) => i);
      out.days = [];
      for (const i of offsets) out.days.push(await dayAt(i));
    } else {
      out.all = await st.scanAll();
    }
    return out;
  }

  /* ---- rendering ---- */

  destroySuggests() {
    this.suggests.forEach((s) => s.destroy());
    this.suggests.clear();
  }
  attachSuggest(ta) {
    const sg = new SuggestPopup(this.plugin, ta);
    this.suggests.add(sg);
    return sg;
  }

  renderAll(data) {
    this.data = data;
    const key = [this.tab, this.searchOpen, data.todayPath, !!data.todayFile, dateKey(data.today)].join('|');
    if (key !== this.headerKey) {
      this.headerKey = key;
      this.buildHeader();
    }
    this.renderBody();
  }

  buildHeader() {
    const d = this.data;
    const today = d.today;
    const top = this.headerEl;
    top.replaceChildren();

    const head = h('header', 'dt-head');
    const left = h('div', 'dt-head-left');
    left.append(h('h1', 'dt-title', `Today · ${MONTHS[today.getMonth()]} ${today.getDate()}`));
    left.append(h('span', 'dt-meta', `${WEEKDAYS[today.getDay()]} · Week ${isoWeek(today)} · ${d.todayPath}`));
    head.append(left);

    const right = h('div', 'dt-head-right');
    if (this.searchOpen) {
      const box = h('div', 'dt-search is-open');
      box.append(icon('search'));
      const input = h('input', 'dt-search-input');
      input.type = 'text';
      input.placeholder = 'Search jots, #tags, [[links]]';
      input.value = this.searchQuery;
      let t;
      input.addEventListener('input', () => {
        this.searchQuery = input.value;
        clearTimeout(t);
        t = setTimeout(() => this.renderBody(), 120);
      });
      input.addEventListener('keydown', (e) => { if (e.key === 'Escape') this.closeSearch(); });
      box.append(input, button('dt-search-x', 'Close search', icon('x'), () => this.closeSearch()));
      right.append(box);
      this.searchInput = input;
      setTimeout(() => input.focus(), 0);
    } else {
      right.append(button('dt-pill dt-pill-search', 'Search', null, () => this.openSearch()));
      right.firstChild.append(icon('search'), h('span', null, 'Search'));
    }
    const raw = button('dt-pill dt-pill-mono', 'Open the raw daily note', null, () => this.plugin.openNote(this.data.todayFile));
    raw.append(h('span', null, '{ } .md'));
    right.append(raw);
    head.append(right);
    top.append(head);

    const tabs = seg(
      [{ id: 'today', label: 'Today' }, { id: 'links', label: 'Links' }, { id: 'review', label: 'Review' }, { id: 'overview', label: 'Overview' }],
      this.tab,
      (id) => { this.closeSearch(true); this.setTab(id); },
      'dt-tabs'
    );
    top.append(tabs);
  }

  openSearch(query) {
    this.searchOpen = true;
    if (query != null) this.searchQuery = query;
    this.headerKey = null;
    this.refresh();
  }
  closeSearch(silent) {
    if (!this.searchOpen) return;
    this.searchOpen = false;
    this.searchQuery = '';
    this.headerKey = null;
    if (!silent) this.refresh();
  }

  renderBody() {
    const body = this.bodyEl;
    const scroll = this.contentEl.scrollTop;
    const hadFocus = this.composerTa && document.activeElement === this.composerTa;
    const sel = hadFocus ? [this.composerTa.selectionStart, this.composerTa.selectionEnd] : null;
    this.destroySuggests();
    body.replaceChildren();
    this.entryIndex = new Map();
    this.composerTa = null;

    if (this.data.error) {
      body.append(h('div', 'dt-empty', 'Daytrail could not read your notes: ' + this.data.error.message));
      return;
    }
    if (this.searchOpen && this.searchQuery.trim()) {
      this.buildSearch(body);
      return;
    }
    if (this.tab === 'today') {
      this.buildComposer(body);
      this.buildTray(body, this.data.tasks);
      this.buildStream(body, this.data.days);
    } else if (this.tab === 'links') {
      this.buildLinks(body);
    } else if (this.tab === 'review') {
      this.buildReview(body);
    } else this.buildOverview(body);

    this.contentEl.scrollTop = scroll;
    if (this.reopenAdd) {
      const id = this.reopenAdd;
      this.reopenAdd = null;
      const row = body.querySelector(`.dt-entry[data-id="${id}"]`);
      const entry = this.entryIndex.get(id);
      if (row && entry) {
        this.addChildInput(row.querySelector('.dt-main'), entry);
        return;
      }
    }
    if (this.composerTa && (hadFocus || this.focusAfter)) {
      this.composerTa.focus();
      if (sel) this.composerTa.setSelectionRange(sel[0], sel[1]);
      this.focusAfter = false;
    }
  }

  sectionHead(title, sub) {
    const head = h('div', 'dt-sec-head');
    head.append(h('span', 'dt-sec-title', title));
    if (sub) head.append(h('span', 'dt-sec-sub', sub));
    return head;
  }

  /* ---- composer ---- */

  buildComposer(parent) {
    const sec = h('section', 'dt-sec dt-sec-jot');
    const head = this.sectionHead('Jot it down', 'Write it down first, sort it later');
    head.append(h('span', 'dt-spacer'));
    const hint = h('span', 'dt-hint');
    hint.append(icon('enter'), document.createTextNode(' Enter to log'));
    head.append(hint);
    sec.append(head);

    const card = h('div', 'dt-composer');
    const ta = h('textarea', 'dt-composer-input');
    ta.placeholder = 'What are you doing? Capture a moment, thought, or task';
    ta.rows = 2;
    ta.value = this.draft.text;
    this.composerTa = ta;
    this.attachSuggest(ta);
    ta.addEventListener('input', () => { this.draft.text = ta.value; });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submitDraft();
      }
    });
    card.append(ta);

    const foot = h('div', 'dt-composer-foot');
    const todo = h('button', 'dt-pill dt-pill-sm' + (this.draft.task ? ' is-on' : ''));
    todo.type = 'button';
    todo.append(h('span', 'dt-pill-ring'), document.createTextNode('To do'));
    todo.addEventListener('click', () => {
      this.draft.task = !this.draft.task;
      todo.classList.toggle('is-on', this.draft.task);
      ta.focus();
    });
    foot.append(todo, h('span', 'dt-spacer'));
    const clock = h('span', 'dt-clock');
    clock.append(h('span', 'dt-clock-dot'));
    this.timeEl = h('span', 'dt-clock-time', hhmm(new Date()));
    clock.append(this.timeEl);
    const log = h('button', 'dt-pill dt-pill-sm dt-log');
    log.type = 'button';
    log.append(document.createTextNode('Log'), icon('enter'));
    log.addEventListener('click', () => this.submitDraft());
    foot.append(clock, log);
    card.append(foot);
    sec.append(card);
    parent.append(sec);
  }

  async submitDraft() {
    const text = (this.composerTa ? this.composerTa.value : this.draft.text).trim();
    if (!text) return;
    try {
      await this.store.addJot(text, { task: this.draft.task });
    } catch (e) {
      new Notice('Daytrail: ' + e.message);
      return;
    }
    this.draft = { text: '', task: this.draft.task };
    this.focusAfter = true;
    await this.refresh();
  }

  /* ---- to-do tray ---- */

  buildTray(parent, tasks) {
    const now = tasks.filter((t) => !t.later);
    const later = tasks.filter((t) => t.later);
    const sec = h('section', 'dt-sec dt-sec-tray');
    const head = h('div', 'dt-sec-head');
    const toggle = h('button', 'dt-sec-toggle');
    toggle.type = 'button';
    toggle.append(caret(!this.trayCollapsed), h('span', 'dt-sec-title', 'To-do tray'));
    toggle.addEventListener('click', () => { this.trayCollapsed = !this.trayCollapsed; this.renderBody(); });
    head.append(toggle, h('span', 'dt-sec-count', String(tasks.length)), h('span', 'dt-sec-sub', 'Yet to happen'), h('span', 'dt-spacer'));
    head.append(seg(
      [{ id: 'now', label: 'Now', count: now.length }, { id: 'later', label: 'Later', count: later.length }],
      this.trayTab,
      (id) => { this.trayTab = id; this.trayExpanded = false; this.renderBody(); },
      'dt-seg-sm'
    ));
    sec.append(head);
    if (!this.trayCollapsed) {
      const list = this.trayTab === 'now' ? now : later;
      const card = h('div', 'dt-tray');
      if (!list.length) {
        card.append(h('div', 'dt-tray-empty', this.trayTab === 'now' ? 'Nothing on your plate right now.' : 'Nothing parked for later.'));
      }
      const limit = this.trayExpanded ? list.length : 3;
      list.slice(0, limit).forEach((t) => card.append(this.buildTask(t)));
      if (list.length > 3) {
        const more = h('button', 'dt-more');
        more.type = 'button';
        more.append(document.createTextNode(this.trayExpanded ? 'Show less' : `Show ${list.length - 3} more`), icon(this.trayExpanded ? 'chevUp' : 'chev'));
        more.addEventListener('click', () => { this.trayExpanded = !this.trayExpanded; this.renderBody(); });
        card.append(more);
      }
      sec.append(card);
    }
    parent.append(sec);
  }

  buildTask(t) {
    const row = h('div', 'dt-task');
    const ring = button('dt-ring', 'Mark done', icon('check'), async () => {
      row.classList.add('is-done');
      ring.classList.add('is-on');
      await new Promise((r) => setTimeout(r, 280));
      await this.store.setTask(t, 'done');
      this.refresh();
    });
    const text = h('span', 'dt-text');
    this.renderRich(text, t.text);
    this.makeEditable(text, t);
    const logged = h('span', 'dt-logged', `(logged ${t.dateKey.slice(5)})`);
    const acts = h('span', 'dt-actions');
    const move = button('dt-act', t.later ? 'Move to Now' : 'Move to Later', icon(t.later ? 'now' : 'later'), async () => {
      await this.store.setTag([t], 'later', !t.later);
      this.refresh();
    });
    const highlight = button('dt-act' + (t.highlighted ? ' is-highlighted' : ''), t.highlighted ? 'Remove highlight' : 'Highlight', icon('star'), async () => {
      await this.store.setTag([t], 'highlight', !t.highlighted);
      this.refresh();
    });
    const del = button('dt-act', 'Delete', icon('x'));
    confirmClick(del, async () => { await this.store.deleteEntry(t); this.refresh(); });
    acts.append(move, highlight, del);
    row.append(ring, text, logged, acts);
    return row;
  }

  /* ---- stream ---- */

  buildStream(parent, days) {
    const total = days.reduce((n, d) => n + d.entries.length, 0);
    const sec = h('section', 'dt-sec dt-sec-stream');
    const head = this.sectionHead('Stream', 'What happened');
    head.append(h('span', 'dt-rule'), h('span', 'dt-sec-meta', `${total} ${total === 1 ? 'entry' : 'entries'} · ${days.length} days`));
    sec.append(head);
    days.forEach((day) => {
      if (day.ago > 0 && !day.entries.length) return;
      sec.append(this.buildDay(day, {}));
    });
    parent.append(sec);
  }

  buildDay(day, opts) {
    const wrap = h('div', 'dt-day');
    const open = this.isExpanded(day);
    const head = h('div', 'dt-day-head');
    const toggle = h('button', 'dt-day-toggle');
    toggle.type = 'button';
    toggle.append(caret(open), h('span', 'dt-day-title', dayLabel(day.date, this.data.today)), h('span', 'dt-day-wd', WEEKDAYS[day.date.getDay()]));
    toggle.addEventListener('click', () => {
      this.settings.collapsed[day.key] = open;
      this.plugin.saveSettings();
      this.renderBody();
    });
    head.append(toggle, h('span', 'dt-rule'));
    if (opts.extra) head.append(opts.extra);
    const n = (opts.entries || day.entries).length;
    head.append(h('span', 'dt-sec-meta', `${n} ${n === 1 ? 'entry' : 'entries'}`));
    wrap.append(head);
    if (open) {
      const list = h('div', 'dt-entries');
      const entries = opts.entries || day.entries;
      if (!entries.length) list.append(h('div', 'dt-day-empty', day.ago === 0 ? 'Nothing logged yet today.' : 'Nothing logged.'));
      entries.forEach((e) => this.buildEntry(list, e, opts));
      wrap.append(list);
    }
    return wrap;
  }

  isExpanded(day) {
    const v = this.settings.collapsed[day.key];
    if (v !== undefined) return !v;
    return day.ago <= 1;
  }

  buildEntry(parent, e, opts = {}) {
    const row = h('div', 'dt-entry');
    if (e.task) row.classList.add('is-task');
    if (e.task === 'done') row.classList.add('is-done');
    if (e.reviewed) row.classList.add('is-reviewed');
    if (e.highlighted) row.classList.add('is-highlighted');
    row.append(h('div', 'dt-time', e.time));

    const mark = h('div', 'dt-mark');
    if (opts.review) {
      const b = button('dt-check' + (e.reviewed ? ' is-on' : ''), e.reviewed ? 'Mark as not reviewed' : 'Mark as reviewed', icon('check'), async () => {
        b.classList.toggle('is-on');
        await this.store.setTag([e], 'reviewed', !e.reviewed);
        this.refresh();
      });
      mark.append(b);
    } else if (e.task) {
      const b = button('dt-ring' + (e.task === 'done' ? ' is-on' : ''), e.task === 'done' ? 'Mark as open' : 'Mark done', icon('check'), async () => {
        b.classList.toggle('is-on');
        await this.store.setTask(e, e.task === 'done' ? 'open' : 'done');
        this.refresh();
      });
      mark.append(b);
    } else {
      mark.append(h('span', 'dt-dot'));
    }
    row.append(mark);

    const main = h('div', 'dt-main');
    const line = h('div', 'dt-line');
    const text = h('div', 'dt-text');
    this.renderRich(text, e.text);
    this.makeEditable(text, e);
    const acts = h('div', 'dt-actions');
    acts.append(button('dt-act', 'Add sub jot', icon('plus'), () => this.addChildInput(main, e)));
    acts.append(button('dt-act' + (e.highlighted ? ' is-highlighted' : ''), e.highlighted ? 'Remove highlight' : 'Highlight', icon('star'), async () => {
      await this.store.setTag([e], 'highlight', !e.highlighted);
      this.refresh();
    }));
    const del = button('dt-act', 'Delete', icon('x'));
    confirmClick(del, async () => { await this.store.deleteEntry(e); this.refresh(); });
    acts.append(del);
    line.append(text, acts);
    main.append(line);

    if (e.children.length) {
      const box = h('div', 'dt-children');
      e.children.forEach((c) => box.append(this.buildChild(e, c)));
      main.append(box);
    }
    row.append(main);
    row.dataset.id = e.id;
    this.entryIndex.set(e.id, e);
    parent.append(row);
  }

  buildChild(e, c) {
    const row = h('div', 'dt-child');
    row.append(h('span', 'dt-bullet'));
    const text = h('span', 'dt-child-text');
    this.renderRich(text, c.text);
    this.makeEditable(text, e, c);
    const del = button('dt-act', 'Delete sub jot', icon('x'));
    confirmClick(del, async () => { await this.store.deleteChild(e, c); this.refresh(); });
    row.append(text, del);
    return row;
  }

  addChildInput(main, e) {
    let box = main.querySelector('.dt-children');
    if (!box) { box = h('div', 'dt-children'); main.append(box); }
    if (box.querySelector('.dt-child.is-adding')) return;
    const row = h('div', 'dt-child is-adding');
    row.append(h('span', 'dt-bullet'));
    const host = h('span', 'dt-child-text');
    row.append(host);
    box.append(row);
    this.editInline(host, '', {
      placeholder: 'Add a sub jot',
      again: e.id,
      save: (v) => (v ? this.store.addChild(e, v) : null),
      cancel: () => { row.remove(); if (!box.children.length) box.remove(); },
    });
  }

  makeEditable(textEl, e, child) {
    textEl.classList.add('is-editable');
    textEl.addEventListener('click', (ev) => {
      if (ev.target.closest('a, .dt-tag') || textEl.querySelector('textarea')) return;
      const value = child ? child.text : e.text;
      this.editInline(textEl, value, {
        save: (v) => {
          if (child) return v ? this.store.editChild(e, child, v) : this.store.deleteChild(e, child);
          return v ? this.store.setText(e, v) : null;
        },
        cancel: () => { textEl.replaceChildren(); this.renderRich(textEl, value); },
      });
    });
  }

  editInline(host, value, o) {
    this.editing++;
    const ta = h('textarea', 'dt-edit');
    ta.value = value;
    ta.rows = 1;
    if (o.placeholder) ta.placeholder = o.placeholder;
    const prev = Array.from(host.childNodes);
    host.classList.add('is-editing');
    host.replaceChildren(ta);
    const fit = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; };
    ta.addEventListener('input', fit);
    const sg = this.attachSuggest(ta);
    let done = false;
    const finish = async (save, viaEnter) => {
      if (done) return;
      done = true;
      host.classList.remove('is-editing');
      sg.destroy();
      this.suggests.delete(sg);
      this.editing--;
      const v = ta.value.replace(/\s*\n\s*/g, ' ').trim();
      if (save && v !== value.trim()) {
        host.replaceChildren();
        if (v) this.renderRich(host, v);
        if (viaEnter && o.again && v) this.reopenAdd = o.again;
        try { await o.save(v); } catch (err) { new Notice('Daytrail: ' + err.message); }
        if (viaEnter) this.refresh(); else this.scheduleRefresh();
      } else {
        if (o.cancel) o.cancel(); else host.replaceChildren(...prev);
        if (this.editing === 0 && this.pending) this.scheduleRefresh();
      }
    };
    ta.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(true, true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
    ta.addEventListener('blur', () => setTimeout(() => finish(true, false), 0));
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    fit();
  }

  /* ---- rich text ---- */

  renderRich(parent, text) {
    let last = 0;
    for (const m of text.matchAll(RICH_RE)) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      last = m.index + m[0].length;
      if (m[1]) {
        const [target, alias] = m[1].split('|');
        const path = target.split('#')[0];
        const a = h('a', 'dt-link');
        a.append(icon('file'), h('span', null, (alias || target).trim()));
        const dest = this.app.metadataCache.getFirstLinkpathDest ? this.app.metadataCache.getFirstLinkpathDest(path, '') : true;
        if (!dest) a.classList.add('is-unresolved');
        a.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); this.plugin.openLink(target, ev.metaKey || ev.ctrlKey); });
        parent.append(a);
      } else if (m[2] || m[4]) {
        const url = m[3] || m[4];
        const a = h('a', 'dt-link dt-url');
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener';
        a.append(h('span', null, m[2] || url), icon('ext'));
        a.addEventListener('click', (ev) => ev.stopPropagation());
        parent.append(a);
      } else if (m[5] !== undefined) {
        if (/^\d+$/.test(m[5])) parent.append(document.createTextNode(m[0]));
        else if (!HIDDEN_TAGS.has(m[5].toLowerCase())) {
          const t = h('span', 'dt-tag', '#' + m[5]);
          t.addEventListener('click', (ev) => { ev.stopPropagation(); this.openSearch('#' + m[5]); });
          parent.append(t);
        }
      }
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }

  /* ---- review ---- */

  buildReview(parent) {
    const days = this.data.days;
    const all = days.flatMap((d) => d.entries);
    const todo = all.filter((e) => !e.reviewed);
    const done = all.filter((e) => e.reviewed);
    const highlights = all.filter((e) => e.highlighted);
    const sec = h('section', 'dt-sec');
    const head = this.sectionHead('Review', 'Go over what happened, then tick it off');
    head.append(h('span', 'dt-spacer'));
    head.append(seg(
      [{ id: 'todo', label: 'To review', count: todo.length }, { id: 'done', label: 'Reviewed', count: done.length }, { id: 'highlights', label: 'Highlights', count: highlights.length }],
      this.reviewFilter,
      (id) => { this.reviewFilter = id; this.renderBody(); },
      'dt-seg-sm'
    ));
    sec.append(head);

    const bar = h('div', 'dt-review-bar');
    bar.append(seg(
      [{ id: '1', label: 'Yesterday' }, { id: '7', label: '7 days' }, { id: '30', label: '30 days' }],
      this.reviewRange,
      (id) => { this.reviewRange = id; this.refresh(); },
      'dt-seg-sm'
    ));
    bar.append(h('span', 'dt-spacer'));
    const list = this.reviewFilter === 'todo' ? todo : this.reviewFilter === 'done' ? done : highlights;
    if (list.length) {
      const on = this.reviewFilter === 'todo' || (this.reviewFilter === 'highlights' && list.some((e) => !e.reviewed));
      const all = button('dt-pill dt-pill-sm', null, null, async () => {
        await this.markMany(list, on);
      });
      all.append(icon('check'), document.createTextNode(on ? 'Mark all reviewed' : 'Unmark all'));
      bar.append(all);
    }
    sec.append(bar);

    let shown = 0;
    days.forEach((day) => {
      const entries = day.entries.filter((e) => (
        this.reviewFilter === 'todo' ? !e.reviewed :
        this.reviewFilter === 'done' ? e.reviewed : e.highlighted
      ));
      if (!entries.length) return;
      shown++;
      const on = this.reviewFilter === 'todo' || (this.reviewFilter === 'highlights' && entries.some((e) => !e.reviewed));
      const dayBtn = button('dt-link-btn', null, null, () => this.markMany(entries, on));
      dayBtn.textContent = on ? 'Mark day reviewed' : 'Unmark day';
      sec.append(this.buildDay(day, { review: true, entries, extra: dayBtn }));
    });
    if (!shown) {
      const empty = h('div', 'dt-empty');
      const title = this.reviewFilter === 'todo' ? 'All caught up' : this.reviewFilter === 'done' ? 'Nothing reviewed yet' : 'No highlights yet';
      const sub = this.reviewFilter === 'todo' ? 'Nothing left to review in this range.' : this.reviewFilter === 'done' ? 'Tick entries in the To review list and they land here.' : 'Highlight important jots from Today or the stream to collect them here.';
      empty.append(h('div', 'dt-empty-title', title));
      empty.append(h('div', 'dt-empty-sub', sub));
      sec.append(empty);
    }
    parent.append(sec);
  }

  async markMany(entries, on) {
    const byDay = new Map();
    entries.forEach((e) => { if (!byDay.has(e.dateKey)) byDay.set(e.dateKey, []); byDay.get(e.dateKey).push(e); });
    for (const list of byDay.values()) await this.store.setTag(list, 'reviewed', on);
    this.refresh();
  }

  /* ------------------------------------------------------------- web links */

  buildLinks(parent) {
    const days = this.data.all
      .map((day) => ({
        ...day,
        ago: Math.round((startOfDay(this.data.today) - startOfDay(day.date)) / 86400000),
        entries: day.entries.filter((e) => WEB_URL_RE.test(e.text) || e.children.some((c) => WEB_URL_RE.test(c.text))),
      }))
      .filter((day) => day.entries.length);
    const sec = h('section', 'dt-sec');
    const total = days.reduce((n, day) => n + day.entries.length, 0);
    sec.append(this.sectionHead('Links', `${total} jots with web links`));
    if (!days.length) {
      const empty = h('div', 'dt-empty');
      empty.append(
        h('div', 'dt-empty-title', 'No web links yet'),
        h('div', 'dt-empty-sub', 'Add a URL such as https://example.com to any jot and it will appear here.')
      );
      sec.append(empty);
    } else {
      days.forEach((day) => sec.append(this.buildDay(day, { entries: day.entries })));
    }
    parent.append(sec);
  }

  /* ---- overview ---- */

  buildOverview(parent) {
    const all = this.data.all;
    const today = startOfDay(new Date());
    const from30 = dateKey(addDays(today, -29));
    const recent = all.filter((d) => d.key >= from30);
    const entries = recent.flatMap((d) => d.entries);
    const open = all.flatMap((d) => d.entries).filter((e) => e.task === 'open').length;
    const doneN = entries.filter((e) => e.task === 'done').length;
    const rev = entries.length ? Math.round((entries.filter((e) => e.reviewed).length / entries.length) * 100) : 0;

    const sec = h('section', 'dt-sec');
    const head = this.sectionHead('Overview', 'The last 30 days');
    sec.append(head);
    const grid = h('div', 'dt-stats');
    [['Entries', entries.length], ['Open tasks', open], ['Tasks done', doneN], ['Reviewed', rev + '%']].forEach(([label, v]) => {
      const c = h('div', 'dt-stat');
      c.append(h('div', 'dt-stat-n', String(v)), h('div', 'dt-stat-l', label));
      grid.append(c);
    });
    sec.append(grid);

    const byKey = new Map(all.map((d) => [d.key, d.entries.length]));
    const days = Array.from({ length: 14 }, (_, i) => addDays(today, i - 13));
    const max = Math.max(1, ...days.map((d) => byKey.get(dateKey(d)) || 0));
    const chartHead = h('div', 'dt-sec-head');
    chartHead.append(h('span', 'dt-sec-title', 'Activity'), h('span', 'dt-sec-sub', 'Entries per day, last 14 days'));
    sec.append(chartHead);
    const chart = h('div', 'dt-bars');
    days.forEach((d) => {
      const n = byKey.get(dateKey(d)) || 0;
      const col = h('div', 'dt-bar-col');
      const bar = h('div', 'dt-bar');
      bar.style.height = Math.max(n ? 6 : 2, (n / max) * 64) + 'px';
      bar.title = `${MONTHS[d.getMonth()]} ${d.getDate()}: ${n}`;
      col.append(h('div', 'dt-bar-n', n ? String(n) : ''), bar, h('div', 'dt-bar-l', WEEKDAYS[d.getDay()].slice(0, 1)));
      chart.append(col);
    });
    sec.append(chart);

    const tagCount = new Map();
    const linkCount = new Map();
    entries.forEach((e) => {
      [e.text, ...e.children.map((c) => c.text)].forEach((t) => {
        tagsOf(t).forEach((x) => { if (!HIDDEN_TAGS.has(x.toLowerCase())) tagCount.set(x, (tagCount.get(x) || 0) + 1); });
        for (const m of t.matchAll(/\[\[([^\]|#]+)/g)) linkCount.set(m[1].trim(), (linkCount.get(m[1].trim()) || 0) + 1);
      });
    });
    const cols = h('div', 'dt-two');
    const top = (title, map, hashed) => {
      const box = h('div', 'dt-top-box');
      box.append(h('div', 'dt-top-title', title));
      const rows = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
      if (!rows.length) box.append(h('div', 'dt-top-empty', 'Nothing yet'));
      rows.forEach(([k, n]) => {
        const r = h('div', 'dt-top-row');
        const label = h('span', hashed ? 'dt-tag' : 'dt-link-plain', (hashed ? '#' : '') + k);
        label.addEventListener('click', () => this.openSearch(hashed ? '#' + k : `[[${k}]]`));
        r.append(label, h('span', 'dt-top-n', String(n)));
        box.append(r);
      });
      return box;
    };
    cols.append(top('Top tags', tagCount, true), top('Most linked notes', linkCount, false));
    sec.append(cols);
    parent.append(sec);
  }

  /* ---- search ---- */

  async buildSearch(parent) {
    const q = this.searchQuery.trim();
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const sec = h('section', 'dt-sec');
    parent.append(sec);
    const all = await this.store.scanAll();
    if (this.searchQuery.trim() !== q || !parent.isConnected) return;
    const hits = [];
    for (const d of all) {
      for (const e of d.entries) {
        const hay = [e.text, ...e.children.map((c) => c.text)].join('\n').toLowerCase();
        if (words.every((w) => hay.includes(w))) hits.push({ d, e });
      }
    }
    const head = this.sectionHead('Search', `“${q}”`);
    head.append(h('span', 'dt-rule'), h('span', 'dt-sec-meta', `${hits.length} ${hits.length === 1 ? 'match' : 'matches'}`));
    sec.append(head);
    if (!hits.length) {
      const empty = h('div', 'dt-empty');
      empty.append(h('div', 'dt-empty-title', 'No matches'));
      sec.append(empty);
      return;
    }
    const list = h('div', 'dt-results');
    hits.slice(0, 80).forEach(({ d, e }) => {
      const row = h('button', 'dt-result');
      row.type = 'button';
      row.append(h('span', 'dt-result-when', `${d.key.slice(5)} · ${e.time}`));
      const body = h('span', 'dt-result-body');
      const t = h('span', 'dt-result-text');
      this.renderRich(t, e.text);
      body.append(t);
      const child = e.children.find((c) => words.some((w) => c.text.toLowerCase().includes(w)));
      if (child && !words.every((w) => e.text.toLowerCase().includes(w))) {
        const c = h('span', 'dt-result-child');
        this.renderRich(c, child.text);
        body.append(c);
      }
      row.append(body);
      row.addEventListener('click', (ev) => {
        if (ev.target.closest('a, .dt-tag')) return;
        this.plugin.openNoteAt(d.date, e.line);
      });
      list.append(row);
    });
    sec.append(list);
  }
}

/* ---------------------------------------------------------------- settings */

class DaytrailSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    const p = this.plugin;
    containerEl.replaceChildren();

    new Setting(containerEl).setName('Daytrail').setHeading();

    const folders = [];
    const visitFolders = (folder) => {
      for (const child of folder.children) {
        if (!(child instanceof TFolder)) continue;
        folders.push(child.path);
        visitFolders(child);
      }
    };
    visitFolders(this.app.vault.getRoot());
    folders.sort((a, b) => a.localeCompare(b));
    if (p.settings.folder && !folders.includes(p.settings.folder)) folders.unshift(p.settings.folder);

    new Setting(containerEl)
      .setName('Daily notes folder')
      .setDesc('Jots and tasks are read from and written to the daily note of each date inside this folder. Pick the folder your Daily notes plugin uses.')
      .addDropdown((d) => {
        d.addOption('', '/ (vault root)');
        folders.forEach((f) => d.addOption(f, f));
        d.setValue(p.settings.folder).onChange(async (v) => {
          p.settings.folder = v;
          await p.saveSettings();
          preview();
        });
      });

    let previewEl;
    const preview = () => {
      if (previewEl) previewEl.textContent = `Today's note: ${p.store.pathFor(new Date())}`;
    };

    new Setting(containerEl)
      .setName('Date format')
      .setDesc('File name of a daily note. Must match your Daily notes plugin format.')
      .addText((t) =>
        t.setPlaceholder('YYYY-MM-DD').setValue(p.settings.dateFormat).onChange(async (v) => {
          p.settings.dateFormat = v.trim() || 'YYYY-MM-DD';
          await p.saveSettings();
          preview();
        })
      );

    const pv = new Setting(containerEl).setName('Resolved path');
    previewEl = pv.descEl;
    preview();

    new Setting(containerEl)
      .setName('Use the Daily notes plugin settings')
      .setDesc('Copy folder and date format from the core Daily notes plugin.')
      .addButton((b) =>
        b.setButtonText('Copy settings').onClick(async () => {
          const opts = this.app.internalPlugins?.getPluginById?.('daily-notes')?.instance?.options;
          if (!opts) { new Notice('Daytrail: the Daily notes plugin is not available.'); return; }
          p.settings.folder = normalizePath(opts.folder || '/').replace(/^\/$/, '');
          p.settings.dateFormat = opts.format || 'YYYY-MM-DD';
          await p.saveSettings();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName('Write under heading')
      .setDesc('Optional. New jots go at the end of this section, for example "## Jots". Leave empty to append at the end of the note.')
      .addText((t) =>
        t.setPlaceholder('## Jots').setValue(p.settings.heading).onChange(async (v) => {
          p.settings.heading = v;
          await p.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('Create the daily note when missing')
      .setDesc('If today has no note yet, create it (using the Daily notes template when one is set).')
      .addToggle((t) =>
        t.setValue(p.settings.createMissing).onChange(async (v) => {
          p.settings.createMissing = v;
          await p.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('Days in the stream')
      .addSlider((s) =>
        s.setLimits(3, 30, 1).setValue(p.settings.streamDays).setDynamicTooltip().onChange(async (v) => {
          p.settings.streamDays = v;
          await p.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('Look back for open tasks')
      .setDesc('How many days of daily notes are scanned for unfinished tasks.')
      .addSlider((s) =>
        s.setLimits(7, 120, 1).setValue(p.settings.taskDays).setDynamicTooltip().onChange(async (v) => {
          p.settings.taskDays = v;
          await p.saveSettings();
        })
      );

    const fmt = containerEl.createDiv ? containerEl.createDiv() : h('div');
    if (!fmt.parentNode) containerEl.append(fmt);
    fmt.className = 'setting-item-description';
    fmt.style.marginTop = '16px';
    fmt.textContent = 'Format written to your notes:  - 09:00 a jot   |   - [ ] 09:00 a task   |   (tab)- a sub jot';
  }
}

/* ------------------------------------------------------------------ plugin */

class DaytrailPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!this.settings.collapsed) this.settings.collapsed = {};
    this.store = new Store(this);

    this.registerView(VIEW_TYPE, (leaf) => new DaytrailView(leaf, this));
    this.addRibbonIcon('notebook-pen', 'Open Daytrail', () => this.activateView());
    this.addCommand({ id: 'open-daytrail', name: 'Open Daytrail', callback: () => this.activateView() });
    this.addCommand({
      id: 'quick-jot',
      name: 'Quick jot (focus the jot box)',
      callback: async () => { const v = await this.activateView(); if (v) v.focusComposer(); },
    });
    this.addSettingTab(new DaytrailSettingTab(this.app, this));

    ['modify', 'create', 'delete'].forEach((ev) =>
      this.registerEvent(this.app.vault.on(ev, (f) => this.onVaultChange(f && f.path)))
    );
    this.registerEvent(this.app.vault.on('rename', (f, old) => { this.store.invalidate(); this.onVaultChange(f && f.path, true); }));
  }

  onVaultChange(path, force) {
    if (!path) return;
    if (!force && !this.store.inFolder(path)) return;
    this.store.invalidate(path);
    this.eachView((v) => v.scheduleRefresh());
  }
  eachView(fn) {
    this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach((l) => l.view && fn(l.view));
  }

  async saveSettings() { await this.saveData(this.settings); }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf(true);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
    return leaf.view;
  }

  openLink(target, newLeaf) { this.app.workspace.openLinkText(target, '', !!newLeaf); }
  openNote(file) {
    if (!file) { new Notice('Daytrail: there is no note for today yet. Log a jot first.'); return; }
    this.app.workspace.getLeaf(false).openFile(file);
  }
  openNoteAt(date, line) {
    const file = this.store.getFile(date);
    if (file) this.app.workspace.getLeaf(false).openFile(file, { eState: { line } });
  }
}

module.exports = DaytrailPlugin;
