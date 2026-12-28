/* Minimal in-browser stand-in for the parts of the Obsidian API that Daytrail uses. Dev harness only. */
(function () {
  const OB = {};
  OB.hooks = { showNote() {}, toast() {} };

  OB.normalizePath = (p) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');

  class TAbstractFile { constructor(path) { this.path = path; this.name = path.split('/').pop(); } }
  class TFile extends TAbstractFile {
    constructor(path, stat) {
      super(path);
      this.extension = this.name.includes('.') ? this.name.split('.').pop() : '';
      this.basename = this.name.replace(/\.[^.]+$/, '');
      this.stat = stat;
    }
  }
  class TFolder extends TAbstractFile { constructor(path) { super(path); this.children = []; } }
  OB.TAbstractFile = TAbstractFile; OB.TFile = TFile; OB.TFolder = TFolder;

  class Vault {
    constructor() {
      this.data = new Map(); this.objs = new Map(); this.folders = new Map(); this.listeners = {};
      this.root = new TFolder('');
      this.folders.set('', this.root);
    }
    _persist() {
      const o = {};
      this.data.forEach((v, k) => { o[k] = v; });
      localStorage.setItem('dt-mock-vault', JSON.stringify(o));
    }
    _ensureFolders(path) {
      const parts = path.split('/'); parts.pop();
      let cur = '';
      let parent = this.root;
      for (const p of parts) {
        cur = cur ? cur + '/' + p : p;
        let folder = this.folders.get(cur);
        if (!folder) {
          folder = new TFolder(cur);
          this.folders.set(cur, folder);
        }
        if (!parent.children.includes(folder)) parent.children.push(folder);
        parent = folder;
      }
      return parent;
    }
    load(obj) {
      Object.entries(obj).forEach(([path, v]) => {
        this.data.set(path, v);
        const parent = this._ensureFolders(path);
        const file = new TFile(path, { mtime: v.mtime, ctime: v.ctime, size: v.content.length });
        this.objs.set(path, file);
        parent.children.push(file);
      });
    }
    getAbstractFileByPath(p) { return this.objs.get(p) || this.folders.get(p) || null; }
    getRoot() { return this.root; }
    getMarkdownFiles() { return [...this.objs.values()].filter((f) => f.extension === 'md'); }
    getAllLoadedFiles() { return [...this.folders.values(), ...this.objs.values()]; }
    async read(f) { return this.data.get(f.path).content; }
    async cachedRead(f) { return this.read(f); }
    async process(f, fn) {
      const rec = this.data.get(f.path);
      const next = fn(rec.content);
      if (next !== rec.content) {
        rec.content = next; rec.mtime = Date.now(); f.stat.mtime = rec.mtime; f.stat.size = next.length;
        this._persist(); this._emit('modify', f);
      }
      return next;
    }
    async create(path, content) {
      const parent = this._ensureFolders(path);
      const now = Date.now();
      this.data.set(path, { content, mtime: now, ctime: now });
      const f = new TFile(path, { mtime: now, ctime: now, size: content.length });
      this.objs.set(path, f); parent.children.push(f); this._persist(); this._emit('create', f);
      return f;
    }
    async createFolder(path) {
      const parts = path.split('/');
      let cur = '';
      let parent = this.root;
      for (const part of parts) {
        cur = cur ? cur + '/' + part : part;
        let folder = this.folders.get(cur);
        if (!folder) {
          folder = new TFolder(cur);
          this.folders.set(cur, folder);
        }
        if (!parent.children.includes(folder)) parent.children.push(folder);
        parent = folder;
      }
      return parent;
    }
    on(name, cb) { (this.listeners[name] = this.listeners[name] || []).push(cb); return { name, cb }; }
    offref(ref) { const l = this.listeners[ref.name] || []; const i = l.indexOf(ref.cb); if (i >= 0) l.splice(i, 1); }
    _emit(name, ...args) { (this.listeners[name] || []).slice().forEach((cb) => cb(...args)); }
  }

  class MetadataCache {
    constructor(vault) { this.vault = vault; }
    getTags() {
      const out = {};
      this.vault.data.forEach((v) => {
        for (const m of v.content.matchAll(/(?<=^|\s)#([^\s#.,;:!?()\[\]{}"']*[^\d\s#.,;:!?()\[\]{}"'][^\s#.,;:!?()\[\]{}"']*)/gu)) {
          out['#' + m[1]] = (out['#' + m[1]] || 0) + 1;
        }
      });
      return out;
    }
    getFirstLinkpathDest(link) {
      const l = link.toLowerCase().replace(/\.md$/, '');
      return this.vault.getMarkdownFiles().find((f) => f.basename.toLowerCase() === l || f.path.toLowerCase().replace(/\.md$/, '') === l) || null;
    }
  }

  class Workspace {
    constructor(app) { this.app = app; this.leaves = []; this.views = {}; }
    getLeavesOfType(type) { return this.leaves.filter((l) => l.view && l.view.getViewType() === type); }
    getLeaf(newLeaf) {
      const ws = this;
      if (newLeaf) {
        const leaf = {
          app: ws.app,
          containerEl: document.getElementById('pane'),
          view: null,
          async setViewState(st) {
            const make = ws.views[st.type];
            leaf.containerEl.replaceChildren();
            leaf.view = make(leaf);
            ws.leaves.push(leaf);
            await leaf.view.onOpen();
          },
        };
        return leaf;
      }
      return { openFile: async (file, state) => OB.hooks.showNote(file, state && state.eState && state.eState.line) };
    }
    revealLeaf() {}
    openLinkText(link) {
      const file = this.app.metadataCache.getFirstLinkpathDest(link.split('#')[0]);
      OB.hooks.showNote(file, null, link);
    }
  }

  class App {
    constructor() {
      this.vault = new Vault();
      this.metadataCache = new MetadataCache(this.vault);
      this.workspace = new Workspace(this);
      this.commands = [];
      this.settingTabs = [];
    }
  }
  OB.App = App;

  class Component {
    constructor() { this._ev = []; this._iv = []; }
    registerEvent(ref) { this._ev.push(ref); }
    registerInterval(id) { this._iv.push(id); return id; }
  }
  class ItemView extends Component {
    constructor(leaf) {
      super();
      this.leaf = leaf; this.app = leaf.app; this.containerEl = leaf.containerEl;
      this.contentEl = document.createElement('div');
      this.contentEl.className = 'view-content';
      this.containerEl.append(this.contentEl);
    }
  }
  OB.ItemView = ItemView;

  class Plugin extends Component {
    constructor(app, manifest) { super(); this.app = app; this.manifest = manifest; }
    async loadData() { const s = localStorage.getItem('dt-mock-data'); return s ? JSON.parse(s) : null; }
    async saveData(d) { localStorage.setItem('dt-mock-data', JSON.stringify(d)); }
    registerView(type, make) { this.app.workspace.views[type] = make; }
    addRibbonIcon(icon, title, cb) { this.app.ribbon = (this.app.ribbon || []).concat({ icon, title, cb }); }
    addCommand(c) { this.app.commands.push(c); }
    addSettingTab(t) { this.app.settingTabs.push(t); }
  }
  OB.Plugin = Plugin;

  class PluginSettingTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = document.createElement('div'); }
  }
  OB.PluginSettingTab = PluginSettingTab;

  class Setting {
    constructor(container) {
      this.settingEl = document.createElement('div'); this.settingEl.className = 'setting-item';
      this.infoEl = document.createElement('div'); this.infoEl.className = 'setting-item-info';
      this.nameEl = document.createElement('div'); this.nameEl.className = 'setting-item-name';
      this.descEl = document.createElement('div'); this.descEl.className = 'setting-item-description';
      this.controlEl = document.createElement('div'); this.controlEl.className = 'setting-item-control';
      this.infoEl.append(this.nameEl, this.descEl);
      this.settingEl.append(this.infoEl, this.controlEl);
      container.append(this.settingEl);
    }
    setName(t) { this.nameEl.textContent = t; return this; }
    setDesc(t) { this.descEl.textContent = t; return this; }
    setHeading() { this.settingEl.classList.add('setting-item-heading'); return this; }
    addText(cb) {
      const el = document.createElement('input'); el.type = 'text'; this.controlEl.append(el);
      const c = { inputEl: el, setPlaceholder(p) { el.placeholder = p; return c; }, setValue(v) { el.value = v; return c; }, onChange(fn) { el.addEventListener('input', () => fn(el.value)); return c; } };
      cb(c); return this;
    }
    addDropdown(cb) {
      const el = document.createElement('select'); el.className = 'dropdown'; this.controlEl.append(el);
      const c = { addOption(v, l) { const o = document.createElement('option'); o.value = v; o.textContent = l; el.append(o); return c; }, setValue(v) { el.value = v; return c; }, onChange(fn) { el.addEventListener('change', () => fn(el.value)); return c; } };
      cb(c); return this;
    }
    addToggle(cb) {
      const wrap = document.createElement('div'); wrap.className = 'checkbox-container';
      const el = document.createElement('input'); el.type = 'checkbox'; wrap.append(el);
      wrap.addEventListener('click', (e) => { if (e.target !== el) el.click(); });
      this.controlEl.append(wrap);
      const sync = () => wrap.classList.toggle('is-enabled', el.checked);
      const c = { setValue(v) { el.checked = !!v; sync(); return c; }, onChange(fn) { el.addEventListener('change', () => { sync(); fn(el.checked); }); return c; } };
      cb(c); return this;
    }
    addSlider(cb) {
      const el = document.createElement('input'); el.type = 'range'; this.controlEl.append(el);
      const out = document.createElement('span'); out.className = 'slider-val'; this.controlEl.append(out);
      const c = { setLimits(a, b, s) { el.min = a; el.max = b; el.step = s; return c; }, setValue(v) { el.value = v; out.textContent = v; return c; }, setDynamicTooltip() { return c; }, onChange(fn) { el.addEventListener('input', () => { out.textContent = el.value; fn(+el.value); }); return c; } };
      cb(c); return this;
    }
    addButton(cb) {
      const el = document.createElement('button'); this.controlEl.append(el);
      const c = { setButtonText(t) { el.textContent = t; return c; }, onClick(fn) { el.addEventListener('click', fn); return c; } };
      cb(c); return this;
    }
  }
  OB.Setting = Setting;

  class Notice { constructor(msg) { OB.hooks.toast(msg); } }
  OB.Notice = Notice;

  OB.Platform = {
    get isMobile() { return window.matchMedia('(pointer: coarse)').matches || window.innerWidth < 600; },
  };

  window.__OBSIDIAN__ = OB;
})();
