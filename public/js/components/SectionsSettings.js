/**
 * Settings -> Sections tab (fork-specific).
 * Lists sections, edits rules/items, and imports/exports the declarative config.
 * Uses Sections.api (see Sections.js) and never window.alert/confirm/prompt.
 */
(function (root) {
    const TARGETS = [['group', 'Group name'], ['channel', 'Channel name']];
    const OPS = [['contains', 'contains'], ['starts_with', 'starts with'], ['ends_with', 'ends with'],
        ['equals', 'equals'], ['regex', 'regex']];

    const esc = s => (root.Sections ? root.Sections.esc(s) : String(s ?? ''));
    const S = () => root.Sections.api;

    const view = {
        el: null,
        sections: [],
        editing: null,       // {id, name, rules, items}
        previewHtml: '',
        previewTimer: null,
        previewSeq: 0,
        confirmDeleteId: null,
        error: '',
        message: '',
        configText: '',
        configPreview: '',
        configValid: false,

        async show() {
            this.el = root.document.getElementById('sections-settings-root');
            if (!this.el) return;
            if (!this.bound) { this.bound = true; this.bind(); }
            await this.reload();
        },

        async reload() {
            try {
                this.sections = await S().list();
                this.error = '';
            } catch (err) { this.error = err.message; }
            this.render();
        },

        async afterMutation() {
            await root.Sections.changed(); // refreshes sidebar/guide
            await this.reload();
        },

        // ---------- rendering ----------

        render() {
            if (!this.el) return;
            this.el.innerHTML = `
              <div class="settings-section">
                <h3>Sections</h3>
                <p class="hint">Sections appear at the top of the Live TV sidebar and can filter the Guide. Groups not fully
                  included in a section are collected under "Other".</p>
                ${this.error ? `<div class="sections-error">${esc(this.error)}</div>` : ''}
                ${this.message ? `<div class="sections-message">${esc(this.message)}</div>` : ''}
                <div class="sections-create">
                  <input type="text" class="form-input" id="sections-new-name" maxlength="64" placeholder="New section name">
                  <button class="btn btn-sm btn-primary" data-act="create">Create</button>
                </div>
                ${this.renderList()}
              </div>
              ${this.editing ? this.renderEditor() : ''}
              ${this.renderConfig()}`;
        },

        renderList() {
            if (!this.sections.length) return '<p class="hint">No sections yet.</p>';
            const sibs = s => this.sections.filter(x => (x.parentId ?? null) === (s.parentId ?? null));
            return `<div class="sections-list">${this.sections.map(s => { const sb = sibs(s), i = sb.indexOf(s); return `
              <div class="sections-row ${s.parentId != null ? 'child' : ''} ${this.editing?.id === s.id ? 'active' : ''}" data-id="${s.id}">
                <span class="sections-row-name">${esc(s.name)}${s.parentId == null && s.name.trim().toLowerCase() === 'favorites' ? ' <small class="hint">(shown as Favorites)</small>' : ''}</span>
                <span class="sections-row-counts">${s.counts.groups} groups, ${s.counts.channels} channels</span>
                <span class="sections-row-actions">
                  <button class="btn btn-sm btn-ghost" data-act="up" ${i === 0 ? 'disabled' : ''} title="Move up">&uarr;</button>
                  <button class="btn btn-sm btn-ghost" data-act="down" ${i === sb.length - 1 ? 'disabled' : ''} title="Move down">&darr;</button>
                  <button class="btn btn-sm btn-secondary" data-act="edit">Edit</button>
                  ${this.confirmDeleteId === s.id ? this.deleteConfirmHtml(s)
        : '<button class="btn btn-sm btn-danger" data-act="delete">Delete</button>'}
                </span>
              </div>`; }).join('')}</div>`;
        },

        deleteConfirmHtml(s) {
            const n = (s.childIds || []).length;
            if (!n) return '<button class="btn btn-sm btn-danger" data-act="delete-confirm">Confirm delete</button><button class="btn btn-sm btn-ghost" data-act="delete-cancel">Cancel</button>';
            return `<button class="btn btn-sm btn-danger" data-act="delete-cascade">Delete with ${n} subsection${n === 1 ? '' : 's'}</button>`
                + '<button class="btn btn-sm btn-secondary" data-act="delete-confirm">Delete only this</button>'
                + '<button class="btn btn-sm btn-ghost" data-act="delete-cancel">Cancel</button>';
        },

        ruleRow(r, i) {
            const opts = (list, cur) => list.map(([v, l]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${l}</option>`).join('');
            return `<div class="sections-rule" data-i="${i}">
              <select data-f="target" class="source-select">${opts(TARGETS, r.target)}</select>
              <select data-f="op" class="source-select">${opts(OPS, r.op)}</select>
              <input type="text" data-f="value" class="form-input" maxlength="200" value="${esc(r.value)}" placeholder="text or regex">
              <label class="sections-exclude"><input type="checkbox" data-f="exclude" ${r.exclude ? 'checked' : ''}> exclude</label>
              <button class="btn btn-sm btn-ghost" data-act="rule-remove" title="Remove rule">&times;</button>
            </div>`;
        },

        renderEditor() {
            const e = this.editing;
            const items = e.items.map((it, i) => `
              <div class="sections-item ${it.stale ? 'stale' : ''}" data-i="${i}">
                <span class="sections-item-type">${it.exclude ? 'exclude ' : ''}${esc(it.itemType)}</span>
                <span class="sections-item-name">${it.name ? esc(it.name) : esc(`${it.sourceId}:${it.itemId}`)}</span>
                ${it.stale ? '<span class="sections-stale">stale</span>' : ''}
                <button class="btn btn-sm btn-ghost" data-act="item-remove" title="Remove">&times;</button>
              </div>`).join('');
            return `<div class="settings-section sections-editor">
              <h3>Edit section</h3>
              <div class="sections-create">
                <input type="text" class="form-input" id="sections-edit-name" maxlength="64" value="${esc(e.name)}">
              </div>
              <div class="sections-parent">
                <label for="sections-edit-parent">Parent</label>
                <select id="sections-edit-parent" class="source-select" ${e.hasChildren ? 'disabled title="This section has subsections"' : ''}>
                  <option value="">None (top level)</option>
                  ${this.sections.filter(x => x.parentId == null && x.id !== e.id).map(x =>
        `<option value="${x.id}" ${x.id === e.parentId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
                </select>
              </div>
              <h4>Rules</h4>
              <p class="hint">Rules match group or channel names (case-insensitive). Excludes always win.</p>
              <div id="sections-rules">${e.rules.map((r, i) => this.ruleRow(r, i)).join('')}</div>
              <button class="btn btn-sm btn-secondary" data-act="rule-add">Add rule</button>
              <div class="sections-preview" id="sections-preview">${this.previewHtml}</div>
              <h4>Manual items</h4>
              <div id="sections-items">${items || '<p class="hint">None. Right-click a group or channel in Live TV and choose "Add to section".</p>'}</div>
              <div class="sections-editor-actions">
                <button class="btn btn-sm btn-primary" data-act="save">Save</button>
                <button class="btn btn-sm btn-ghost" data-act="close">Close</button>
              </div>
            </div>`;
        },

        renderConfig() {
            return `<div class="settings-section sections-config">
              <h3>Export / Import</h3>
              <p class="hint">The full configuration as JSON. Importing replaces all sections; preview it first.</p>
              <textarea id="sections-config-text" class="form-input" rows="10" spellcheck="false">${esc(this.configText)}</textarea>
              <div class="sections-editor-actions">
                <button class="btn btn-sm btn-secondary" data-act="cfg-export">Export current</button>
                <button class="btn btn-sm btn-secondary" data-act="cfg-preview">Preview import</button>
                <button class="btn btn-sm btn-primary" data-act="cfg-apply" ${this.configValid ? '' : 'disabled'}>Apply import</button>
              </div>
              <div class="sections-preview">${this.configPreview}</div>
            </div>`;
        },

        // ---------- behaviour ----------

        bind() {
            this.el.addEventListener('click', e => {
                const btn = e.target.closest('[data-act]');
                if (btn) this.act(btn.dataset.act, btn).catch(err => this.fail(err));
            });
            this.el.addEventListener('input', e => this.onInput(e));
            this.el.addEventListener('change', e => this.onInput(e));
            this.el.addEventListener('keydown', e => {
                if (e.key === 'Enter' && e.target.id === 'sections-new-name') this.act('create').catch(err => this.fail(err));
            });
        },

        fail(err) { this.error = err.message; this.message = ''; this.render(); },

        onInput(e) {
            const t = e.target;
            if (t.id === 'sections-config-text') {
                this.configText = t.value;
                if (this.configValid) { this.configValid = false; this.el.querySelector('[data-act="cfg-apply"]').disabled = true; }
                return;
            }
            if (t.id === 'sections-edit-name') { this.editing.name = t.value; return; }
            if (t.id === 'sections-edit-parent') { this.editing.parentId = t.value ? Number(t.value) : null; return; }
            const row = t.closest('.sections-rule');
            if (row && t.dataset.f) {
                const r = this.editing.rules[Number(row.dataset.i)];
                r[t.dataset.f] = t.type === 'checkbox' ? t.checked : t.value;
                this.schedulePreview();
            }
        },

        cleanItems() {
            return this.editing.items.map(({ sourceId, itemType, itemId, exclude }) => ({ sourceId, itemType, itemId, exclude: !!exclude }));
        },

        schedulePreview() {
            clearTimeout(this.previewTimer);
            this.previewTimer = setTimeout(() => this.runPreview(), 400);
        },

        async runPreview() {
            if (!this.editing) return;
            const seq = ++this.previewSeq;
            const box = this.el.querySelector('#sections-preview');
            const rules = this.editing.rules.filter(r => r.value);
            let html;
            try {
                const p = await S().preview({ rules, items: this.cleanItems() });
                const names = p.groups.slice(0, 20).map(g => esc(g.name));
                html = `<strong>${p.channelCount}</strong> channels in <strong>${p.groups.length}</strong> groups`
                    + (names.length ? `<div class="sections-preview-groups">${names.join('<br>')}${p.groups.length > 20 ? `<br>&hellip; and ${p.groups.length - 20} more` : ''}</div>` : '');
            } catch (err) {
                html = `<span class="sections-error">${esc(err.message)}</span>`;
            }
            if (seq !== this.previewSeq) return; // a newer preview superseded this one
            this.previewHtml = html;
            if (box) box.innerHTML = html;
        },

        async openEditor(id) {
            const d = await S().detail(id);
            this.editing = { id, name: d.name, parentId: d.parentId ?? null, hasChildren: (d.children || []).length > 0, rules: d.rules.map(r => ({ ...r })), items: d.items.map(i => ({ ...i })) };
            this.previewHtml = '';
            this.error = '';
            this.render();
            this.runPreview();
        },

        async act(action, btn) {
            const id = btn?.closest('[data-id]') ? Number(btn.closest('[data-id]').dataset.id) : null;
            this.message = '';
            switch (action) {
                case 'create': {
                    const input = this.el.querySelector('#sections-new-name');
                    const name = input.value.trim();
                    if (!name) { this.error = 'Enter a section name'; return this.render(); }
                    const created = await S().create({ name });
                    await this.afterMutation();
                    return this.openEditor(created.id);
                }
                case 'up':
                case 'down': {
                    const me = this.sections.find(s => s.id === id);
                    const ids = this.sections.filter(s => (s.parentId ?? null) === (me.parentId ?? null)).map(s => s.id);
                    const i = ids.indexOf(id), j = action === 'up' ? i - 1 : i + 1;
                    if (j < 0 || j >= ids.length) return;
                    [ids[i], ids[j]] = [ids[j], ids[i]];
                    await S().reorder(ids, me.parentId);
                    return this.afterMutation();
                }
                case 'edit': return this.openEditor(id);
                case 'delete': this.confirmDeleteId = id; return this.render();
                case 'delete-cancel': this.confirmDeleteId = null; return this.render();
                case 'delete-cascade':
                case 'delete-confirm':
                    await S().remove(id, action === 'delete-cascade');
                    this.confirmDeleteId = null;
                    if (this.editing?.id === id || this.editing?.parentId === id) this.editing = null;
                    return this.afterMutation();
                case 'rule-add':
                    this.editing.rules.push({ target: 'group', op: 'contains', value: '', exclude: false });
                    this.el.querySelector('#sections-rules').insertAdjacentHTML('beforeend',
                        this.ruleRow(this.editing.rules[this.editing.rules.length - 1], this.editing.rules.length - 1));
                    return;
                case 'rule-remove':
                    this.editing.rules.splice(Number(btn.closest('.sections-rule').dataset.i), 1);
                    this.render();
                    return this.runPreview();
                case 'item-remove':
                    this.editing.items.splice(Number(btn.closest('.sections-item').dataset.i), 1);
                    this.render();
                    return this.runPreview();
                case 'close': this.editing = null; return this.render();
                case 'save': {
                    const e = this.editing;
                    if (e.rules.some(r => !String(r.value).trim())) { this.error = 'Rule values cannot be empty'; return this.render(); }
                    await S().patch(e.id, { name: e.name, parentId: e.parentId, rules: e.rules.map(({ target, op, value, exclude }) => ({ target, op, value, exclude: !!exclude })), items: this.cleanItems() });
                    await this.afterMutation();
                    this.message = 'Saved';
                    await this.openEditor(e.id);
                    return;
                }
                case 'cfg-export':
                    this.configText = JSON.stringify(await S().getConfig(), null, 2);
                    this.configPreview = '';
                    this.configValid = false;
                    return this.render();
                case 'cfg-preview': {
                    const text = this.el.querySelector('#sections-config-text').value;
                    this.configText = text;
                    let cfg;
                    try { cfg = JSON.parse(text); } catch (err) { this.configPreview = `<span class="sections-error">Invalid JSON: ${esc(err.message)}</span>`; this.configValid = false; return this.render(); }
                    try {
                        const r = await S().putConfig(cfg, true);
                        const line = (x, pad) => `<div style="margin-left:${pad}px"><strong>${esc(x.name)}</strong>: ${x.groupCount} groups, ${x.channelCount} channels</div>`;
                        this.configPreview = `<div>This import would replace all sections with ${r.sections.length} top-level:</div>`
                            + r.sections.map(x => line(x, 0) + (x.children || []).map(c => line(c, 20)).join('')).join('');
                        this.configValid = true;
                    } catch (err) {
                        this.configPreview = `<span class="sections-error">${esc(err.message)}</span>`;
                        this.configValid = false;
                    }
                    return this.render();
                }
                case 'cfg-apply': {
                    const cfg = JSON.parse(this.el.querySelector('#sections-config-text').value);
                    await S().putConfig(cfg, false);
                    this.configValid = false;
                    this.configPreview = '';
                    this.editing = null;
                    await this.afterMutation();
                    this.message = 'Import applied';
                    return this.render();
                }
            }
        }
    };

    root.SectionsSettings = view;
}(typeof globalThis !== 'undefined' ? globalThis : this));
