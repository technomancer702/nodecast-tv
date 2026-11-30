/**
 * Sections (fork-specific): user-defined buckets shown at the top of the Live TV
 * sidebar and usable as a Guide filter. Server API: docs/SECTIONS_API.md.
 *
 * The first half is pure (buildSidebarModel etc.) so it can be unit-tested in a vm.
 * The second half is browser glue (state, API wrappers, context menu, guide filter).
 */
(function (root, factory) {
    const api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.Sections = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
    // Keys for pseudo-groups. \u001f cannot appear in a provider group name in practice,
    // and (unlike \u0000) survives HTML attribute parsing.
    const SECTION_PREFIX = '\u001fsection:';
    const OTHER_KEY = '\u001fother';
    const FOLDER_PREFIX = '\u001ffolder:';
    const AUTO_EXPAND_MAX = 50;

    const sectionKey = id => `${SECTION_PREFIX}${id}`;
    const isSectionKey = key => typeof key === 'string' && key.startsWith(SECTION_PREFIX);
    const sectionIdFromKey = key => (isSectionKey(key) ? Number(key.slice(SECTION_PREFIX.length)) : null);
    const isOtherKey = key => key === OTHER_KEY;
    const STARRED_KEY = '\u001fstarred';
    const isReserved = sec => !!sec && sec.parentId == null && String(sec.name).trim().toLowerCase() === 'favorites';
    const folderKey = id => `${FOLDER_PREFIX}${id}`;
    const isFolderKey = key => typeof key === 'string' && key.startsWith(FOLDER_PREFIX);
    const folderIdFromKey = key => (isFolderKey(key) ? Number(key.slice(FOLDER_PREFIX.length)) : null);

    // ---------- pure helpers ----------

    /** {sourceId, categoryId} from a channel's groupId ("xtream_<src>_<cat>" / "m3u_<src>_<cat>"). */
    function parseGroupId(groupId) {
        const m = /^(?:xtream|m3u)_(\d+)_(.+)$/.exec(String(groupId ?? ''));
        if (!m || m[2] === 'undefined' || m[2] === 'null') return null;
        return { sourceId: Number(m[1]), categoryId: m[2] };
    }

    function catKey(ch) {
        if (ch._secCat === undefined) {
            const p = parseGroupId(ch.groupId);
            ch._secCat = p ? `${p.sourceId}:${p.categoryId}` : null;
        }
        return ch._secCat;
    }

    const channelKey = ch => `${ch.sourceId}:${ch.streamId}`;

    let indexCache = { channels: null, length: -1, map: null };
    /** Map "sourceId:streamId" -> channel, memoized per channels array. */
    function indexChannels(channels) {
        if (indexCache.channels === channels && indexCache.length === channels.length) return indexCache.map;
        const map = new Map();
        for (const ch of channels) map.set(channelKey(ch), ch);
        indexCache = { channels, length: channels.length, map };
        return map;
    }

    function groupIds(channels) {
        for (const ch of channels) {
            const p = parseGroupId(ch.groupId);
            if (p) return p;
        }
        return {};
    }

    const byName = (a, b) => a.localeCompare(b);

    /**
     * Ordered sidebar entries: Favorites, sections, then "Other" (or, with a search term
     * or no sections, a flat group list).
     * @returns {{keys: string[], groupedChannels: object, meta: object, hasSections: boolean, showHint: boolean}}
     */
    function buildSidebarModel({ channels = [], groupedChannels = {}, favorites = [], sections = [],
        searchTerm = '', otherExpanded = false, expandedFolders = new Set(), isVisible = () => true } = {}) {
        const keys = [], grouped = {}, meta = {};
        const add = (key, list, m) => { keys.push(key); grouped[key] = list; meta[key] = m; };
        const searching = !!searchTerm;

        // groupedChannels may carry the legacy 'Favorites' pseudo-group (unfiltered by search);
        // it is not a provider group, so it never counts as a match or a group entry.
        const providerGroupNames = Object.keys(groupedChannels).filter(name => name !== 'Favorites');

        // Search matches = channels in the (already search-filtered) provider groups.
        let matchSet = null;
        if (searching) {
            matchSet = new Set();
            for (const name of providerGroupNames) for (const ch of groupedChannels[name]) matchSet.add(ch);
        }

        const favs = matchSet ? favorites.filter(ch => matchSet.has(ch)) : favorites;
        const reserved = sections.find(isReserved) || null;
        // Without a reserved "Favorites" section the legacy entry is used; with one, starred
        // channels are folded into the reserved section's entries below.
        if (!reserved && favs.length > 0) add('Favorites', favs, { kind: 'favorites' });

        // Section entries in tree order (server order, hidden filtered, restricted to search matches).
        // A top-level section with subsections becomes a folder (no search) or flat labelled entries (search).
        let sectionCount = 0;
        if (sections.length) {
            const index = indexChannels(channels);
            const byId = new Map(sections.map(x => [x.id, x]));
            const visibleList = sec => {
                const list = [];
                for (const c of sec.channels || []) {
                    const ch = index.get(`${c.sourceId}:${c.streamId}`);
                    if (!ch || !isVisible(ch) || (matchSet && !matchSet.has(ch))) continue;
                    list.push(ch);
                }
                return list;
            };
            const sectionEntry = (sec, list, name, nested) => {
                if (!list.length) return;
                sectionCount++;
                add(sectionKey(sec.id), list, { kind: 'section', sectionId: sec.id, name, ...(nested ? { nested: true } : {}) });
            };
            const union = (...lists) => {
                const seen = new Set(), out = [];
                for (const l of lists) for (const ch of l) if (!seen.has(ch)) { seen.add(ch); out.push(ch); }
                return out;
            };
            const starred = reserved ? favs.filter(isVisible) : [];
            const ordered = reserved ? [reserved, ...sections.filter(x => x !== reserved)] : sections;
            for (const sec of ordered) {
                if (sec.parentId != null && byId.has(sec.parentId)) continue; // rendered with its parent
                const isFav = sec === reserved;
                const kids = (sec.childIds || []).map(id => byId.get(id)).filter(Boolean);
                let all = visibleList(sec);
                if (isFav) all = union(starred, all); // starred first, then section order
                if (!kids.length) {
                    if (isFav && all.length) {
                        sectionCount++;
                        add(sectionKey(sec.id), all, { kind: 'section', sectionId: sec.id, name: sec.name, reserved: true });
                    } else sectionEntry(sec, all, sec.name, false);
                    continue;
                }

                const kidLists = kids.map(visibleList);
                const inKids = new Set();
                kidLists.forEach(l => l.forEach(ch => inKids.add(ch)));
                const starredEntry = (name, nested) => {
                    if (!starred.length) return;
                    sectionCount++;
                    add(STARRED_KEY, starred, { kind: 'section', sectionId: 'starred', starred: true, name, ...(nested ? { nested: true } : {}) });
                };
                const direct = (isFav ? visibleList(sec) : all).filter(ch => !inKids.has(ch));
                if (searching) {
                    if (isFav) starredEntry(`${sec.name} \u203a Starred`, false);
                    sectionEntry(sec, direct, sec.name, false);
                    kids.forEach((k, i) => sectionEntry(k, kidLists[i], `${sec.name} \u203a ${k.name}`, false));
                    continue;
                }
                if (!all.length) continue;
                const expanded = expandedFolders.has(sec.id);
                sectionCount++;
                add(folderKey(sec.id), [], { kind: 'folder', sectionId: sec.id, name: sec.name,
                    channelCount: all.length, childCount: kids.length, expanded, ...(isFav ? { reserved: true } : {}) });
                if (expanded) {
                    if (isFav) starredEntry('Starred', true);
                    sectionEntry(sec, direct, `${sec.name} (other)`, true);
                    kids.forEach((k, i) => sectionEntry(k, kidLists[i], k.name, true));
                }
            }
        }
        const hasSections = sectionCount > 0;

        const visibleGroups = (filterFn) => {
            const out = new Map();
            for (const name of providerGroupNames) {
                const vis = groupedChannels[name].filter(ch => isVisible(ch) && (!filterFn || filterFn(ch)));
                if (vis.length) out.set(name, vis);
            }
            return [...out.keys()].sort(byName).map(name => [name, out.get(name)]);
        };

        if (!hasSections || searching) {
            for (const [name, vis] of visibleGroups()) add(name, vis, { kind: 'group', ...groupIds(vis) });
            return { keys, groupedChannels: grouped, meta, hasSections, showHint: !hasSections && !searching };
        }

        const full = new Set();
        for (const s of sections) for (const g of s.groups || []) full.add(`${g.sourceId}:${g.categoryId}`);
        const rest = visibleGroups(ch => !full.has(catKey(ch)));
        const channelCount = rest.reduce((n, [, v]) => n + v.length, 0);
        add(OTHER_KEY, [], { kind: 'other', groupCount: rest.length, channelCount, expanded: !!otherExpanded });
        if (otherExpanded) {
            for (const [name, vis] of rest) add(name, vis, { kind: 'group', nested: true, ...groupIds(vis) });
        }
        return { keys, groupedChannels: grouped, meta, hasSections, showHint: false };
    }

    /**
     * First time a section is seen: subsections (nested) always start collapsed; top-level
     * sections collapse if large and expand if small.
     * Mutates collapsedGroups and seenIds; returns true if anything changed.
     */
    function applyDefaultCollapse(model, collapsedGroups, seenIds) {
        let changed = false;
        for (const key of model.keys) {
            const m = model.meta[key];
            if (m.kind !== 'section' || seenIds.has(m.sectionId)) continue;
            seenIds.add(m.sectionId);
            if (m.reserved || m.starred) collapsedGroups.delete(key); // Favorites and Starred start expanded
            else if (m.nested || model.groupedChannels[key].length > AUTO_EXPAND_MAX) collapsedGroups.add(key);
            else collapsedGroups.delete(key);
            changed = true;
        }
        return changed;
    }

    /** Sidebar label: drops the redundant leading country tag ("US: ", "CA: "); source tags like "AT&T:" stay. */
    function displayName(name) {
        const full = String(name ?? '');
        const short = full.replace(/^\s*(US|CA)\s*:\s*/i, '');
        return short || full;
    }

    /** Guide filter: 'all' | 'favorites' | 'section:<id>'. */
    function filterForGuide(channels, filter, sections, isFavorite) {
        if (!filter || filter === 'all') return channels;
        if (filter === 'favorites') {
            const res = (sections || []).find(isReserved);
            const extra = new Set(res ? res.channels.map(c => `${c.sourceId}:${c.streamId}`) : []);
            return channels.filter(ch => isFavorite(ch) || extra.has(channelKey(ch)));
        }
        const id = Number(String(filter).replace('section:', ''));
        const s = (sections || []).find(x => x.id === id);
        if (!s) return channels;
        const allowed = new Set(s.channels.map(c => `${c.sourceId}:${c.streamId}`));
        const picked = channels.filter(ch => allowed.has(channelKey(ch)));
        // Keep the section's server order (group, then name).
        const order = new Map(s.channels.map((c, i) => [`${c.sourceId}:${c.streamId}`, i]));
        return picked.sort((a, b) => order.get(channelKey(a)) - order.get(channelKey(b)));
    }

    const api = {
        SECTION_PREFIX, OTHER_KEY, FOLDER_PREFIX, AUTO_EXPAND_MAX,
        sectionKey, isSectionKey, sectionIdFromKey, isOtherKey, folderKey, isFolderKey, folderIdFromKey,
        STARRED_KEY, isReserved, parseGroupId, catKey, indexChannels, buildSidebarModel, applyDefaultCollapse, filterForGuide, displayName
    };

    // ---------- browser glue (skipped in vm tests without a document) ----------

    const win = root && root.document ? root : null;
    const store = {
        get(k) { try { return win.localStorage.getItem(k); } catch { return null; } },
        set(k, v) { try { win.localStorage.setItem(k, v); } catch { /* ignore */ } }
    };

    const state = { sections: [], loaded: false, listeners: [] };
    api.state = state;

    api.otherExpanded = () => (win ? store.get('nodecast_tv_sections_other_expanded') === '1' : false);
    api.setOtherExpanded = v => { if (win) store.set('nodecast_tv_sections_other_expanded', v ? '1' : '0'); };
    api.hasData = () => state.loaded;

    api.expandedFolders = () => {
        let set;
        try { set = new Set(JSON.parse(store.get('nodecast_tv_sections_folders_expanded') || '[]')); } catch { set = new Set(); }
        // The reserved Favorites folder is the one folder that starts expanded (decided once).
        const res = state.sections.find(isReserved);
        if (res && (res.childIds || []).length && store.get('nodecast_tv_sections_fav_folder_seen') !== String(res.id)) {
            set.add(res.id);
            store.set('nodecast_tv_sections_folders_expanded', JSON.stringify([...set]));
            store.set('nodecast_tv_sections_fav_folder_seen', String(res.id));
        }
        return set;
    };
    api.hasReserved = () => state.sections.some(isReserved);
    api.toggleFolder = id => {
        const set = api.expandedFolders();
        if (set.has(id)) set.delete(id); else set.add(id);
        store.set('nodecast_tv_sections_folders_expanded', JSON.stringify([...set]));
    };

    api.seenIds = () => {
        try { return new Set(JSON.parse(store.get('nodecast_tv_sections_seen_v2') || '[]')); } catch { return new Set(); }
    };
    api.saveSeenIds = set => store.set('nodecast_tv_sections_seen_v2', JSON.stringify([...set]));

    const call = (method, path, body) => root.API.request(method, `/sections${path}`, body);
    api.api = {
        resolved: () => call('GET', '/resolved'),
        list: () => call('GET', ''),
        detail: id => call('GET', `/${id}`),
        create: body => call('POST', '', body),
        patch: (id, body) => call('PATCH', `/${id}`, body),
        remove: (id, cascade) => call('DELETE', `/${id}${cascade ? '?cascade=true' : ''}`),
        reorder: (ids, parentId) => call('PUT', '/order', parentId == null ? { ids } : { parentId, ids }),
        addItem: (id, item) => call('POST', `/${id}/items`, item),
        removeItem: (id, item) => call('DELETE', `/${id}/items`, item),
        preview: body => call('POST', '/preview', body),
        getConfig: () => call('GET', '/config'),
        putConfig: (cfg, dryRun) => call('PUT', `/config?dryRun=${dryRun ? 'true' : 'false'}`, cfg)
    };

    /** Reloads the resolved sections. Never throws; keeps old data on failure. */
    api.refresh = async function refresh() {
        try {
            state.sections = await api.api.resolved();
            state.loaded = true;
        } catch (err) {
            console.warn('[Sections] refresh failed:', err.message);
        }
        return state.sections;
    };

    api.onChange = fn => { state.listeners.push(fn); };

    /** Refresh then re-render sidebar, guide and settings after a mutation. */
    api.changed = async function changed() {
        await api.refresh();
        const app = win.app;
        if (app?.channelList) app.channelList.render();
        if (app?.epgGuide && app.currentPage === 'guide') app.epgGuide.render();
        state.listeners.forEach(fn => { try { fn(); } catch (e) { console.warn(e); } });
    };

    const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
    api.esc = esc;

    // --- sidebar rendering helpers used by ChannelList ---

    api.hintHtml = () => '<div class="sections-hint">Organize groups into sections: right-click a group or channel</div>';

    /** Extra class / attributes / label for a group header. */
    api.headerExtras = function headerExtras(key, meta) {
        const m = meta || {};
        if (m.kind === 'section') {
            const cls = (m.nested ? 'section-header nested-section' : 'section-header') + (m.reserved || m.starred ? ' favorites-group' : '');
            return { cls, attrs: m.starred ? '' : `data-section-id="${m.sectionId}"`, label: esc(m.name) };
        }
        const cls = m.nested ? 'nested-group' : '';
        const attrs = m.categoryId != null ? `data-source-id="${m.sourceId}" data-category-id="${esc(m.categoryId)}"` : '';
        return { cls, attrs, label: key };
    };

    api.otherHeaderHtml = function otherHeaderHtml(meta, chevron) {
        if (meta.kind === 'folder') {
            return `<div class="channel-group folder-group">
          <div class="group-header other-header folder-header section-header ${meta.reserved ? 'favorites-group' : ''} ${meta.expanded ? '' : 'collapsed'}" data-group="${folderKey(meta.sectionId)}" data-section-id="${meta.sectionId}">
            <span class="group-toggle">${chevron}</span>
            <span class="group-name">${esc(meta.name)}</span>
            <span class="group-count">${meta.channelCount}</span>
          </div>
        </div>`;
        }
        const n = meta.groupCount;
        return `<div class="channel-group other-group">
          <div class="group-header other-header ${meta.expanded ? '' : 'collapsed'}" data-group="${OTHER_KEY}">
            <span class="group-toggle">${chevron}</span>
            <span class="group-name">Other</span>
            <span class="group-count">${n} ${n === 1 ? 'group' : 'groups'}</span>
          </div>
        </div>`;
    };

    /** Header click hook. Returns true when the click was fully handled here. */
    api.handleHeaderClick = function handleHeaderClick(header, list) {
        const key = header.dataset.group;
        if (isFolderKey(key)) { api.toggleFolder(folderIdFromKey(key)); list.render(); return true; }
        if (key !== OTHER_KEY) return false;
        api.setOtherExpanded(!api.otherExpanded());
        list.render();
        return true;
    };

    // --- context menu ---

    const ctx = { list: null, kind: null, sourceId: null, itemId: null, sectionId: null, confirmDelete: false, cascade: false, childCount: 0 };

    const menuEls = menu => ({
        add: menu.querySelector('[data-action="section-add"]'),
        sub: menu.querySelector('.sections-submenu'),
        remove: menu.querySelector('[data-action="section-remove"]'),
        del: menu.querySelector('[data-action="section-delete"]'),
        manage: menu.querySelector('[data-action="section-manage"]'),
        play: menu.querySelector('[data-action="play"]'),
        hide: menu.querySelector('[data-action="hide"]')
    });

    /**
     * Configures the section items of the shared context menu.
     * Returns false when no menu should be shown at all (the "Other" header).
     */
    api.prepareContextMenu = function prepareContextMenu(menu, type, data, list) {
        const els = menuEls(menu);
        if (!els.add) return true; // markup missing: leave the menu alone
        Object.assign(ctx, { list, kind: null, sourceId: null, itemId: null, sectionId: null, confirmDelete: false });
        const show = (el, on) => { if (el) el.hidden = !on; };
        els.sub.hidden = true;
        els.sub.innerHTML = '';
        els.del.textContent = 'Delete section…';
        show(els.add, false); show(els.remove, false); show(els.del, false); show(els.manage, false);
        show(els.play, true); show(els.hide, true);

        if (type === 'group') {
            const key = data.group;
            if (isOtherKey(key) || key === STARRED_KEY) return false;
            if (isSectionKey(key) || isFolderKey(key)) {
                ctx.sectionId = isFolderKey(key) ? folderIdFromKey(key) : sectionIdFromKey(key);
                const sec = state.sections.find(x => x.id === ctx.sectionId);
                ctx.cascade = !!(sec && sec.childIds && sec.childIds.length);
                ctx.childCount = ctx.cascade ? sec.childIds.length : 0;
                show(els.play, false); show(els.hide, false);
                show(els.del, true); show(els.manage, true);
            } else if (key !== 'Favorites' && data.categoryId) {
                Object.assign(ctx, { kind: 'group', sourceId: Number(data.sourceId), itemId: String(data.categoryId) });
                show(els.add, true);
            }
        } else if (type === 'channel' && data.streamId) {
            Object.assign(ctx, { kind: 'channel', sourceId: Number(data.sourceId), itemId: String(data.streamId) });
            show(els.add, true);
            if (isSectionKey(data.renderGroup)) {
                ctx.sectionId = sectionIdFromKey(data.renderGroup);
                show(els.remove, true);
            }
        }
        return true;
    };

    const MENU_ACTIONS = new Set(['section-add', 'section-remove', 'section-delete', 'section-manage']);
    api.isMenuAction = action => MENU_ACTIONS.has(action);

    function closeMenu() { ctx.list?.hideContextMenu(); }

    async function guarded(fn) {
        try { await fn(); await api.changed(); }
        catch (err) { console.error('[Sections]', err); showToast(err.message); }
    }

    function showToast(message) {
        const el = win.document.createElement('div');
        el.className = 'sections-toast';
        el.textContent = message;
        win.document.body.appendChild(el);
        setTimeout(() => el.remove(), 4000);
    }
    api.toast = showToast;

    function renderSubmenu(menu) {
        const els = menuEls(menu);
        const sub = els.sub;
        sub.hidden = false;
        sub.innerHTML = state.sections.map(s =>
            `<button class="sections-sub-item ${s.parentId != null ? 'sections-sub-child' : ''}" data-section="${s.id}">${esc(s.name)}</button>`).join('')
            + '<button class="sections-sub-item sections-sub-new">＋ New section…</button>';
        sub.onclick = e => {
            e.stopPropagation();
            const btn = e.target.closest('button');
            if (!btn) return;
            if (btn.dataset.section) {
                const id = Number(btn.dataset.section);
                closeMenu();
                guarded(() => api.api.addItem(id, { sourceId: ctx.sourceId, itemType: ctx.kind, itemId: ctx.itemId }));
            } else if (btn.classList.contains('sections-sub-new')) {
                sub.innerHTML = '<div class="sections-new-row"><input type="text" maxlength="64" placeholder="Section name" class="sections-new-input">'
                    + '<button class="sections-sub-item sections-new-ok">Create</button></div>';
                const input = sub.querySelector('input');
                input.focus();
                const submit = () => {
                    const name = input.value.trim();
                    if (!name) return;
                    const target = { sourceId: ctx.sourceId, itemType: ctx.kind, itemId: ctx.itemId };
                    closeMenu();
                    guarded(async () => {
                        const created = await api.api.create({ name });
                        await api.api.addItem(created.id, target);
                    });
                };
                input.addEventListener('keydown', ev => { ev.stopPropagation(); if (ev.key === 'Enter') submit(); });
                sub.querySelector('.sections-new-ok').addEventListener('click', ev => { ev.stopPropagation(); submit(); });
            }
        };
    }

    api.handleMenuAction = async function handleMenuAction(action, list) {
        const menu = list.contextMenu;
        if (action === 'section-add') {
            const sub = menu.querySelector('.sections-submenu');
            if (sub.hidden) renderSubmenu(menu); else { sub.hidden = true; sub.innerHTML = ''; }
            return; // keep menu open
        }
        if (action === 'section-delete') {
            const btn = menu.querySelector('[data-action="section-delete"]');
            if (!ctx.confirmDelete) {
                ctx.confirmDelete = true;
                btn.textContent = ctx.cascade
                    ? `Click again: delete with ${ctx.childCount} subsection${ctx.childCount === 1 ? '' : 's'}`
                    : 'Click again to confirm delete';
                return; // keep menu open
            }
            const id = ctx.sectionId;
            closeMenu();
            const cascade = ctx.cascade;
            return guarded(() => api.api.remove(id, cascade));
        }
        if (action === 'section-manage') {
            closeMenu();
            win.app?.navigateTo('settings');
            win.app?.pages?.settings?.switchTab('sections');
            return;
        }
        if (action === 'section-remove') {
            const { sectionId, sourceId, itemId } = ctx;
            closeMenu();
            return guarded(async () => {
                const detail = await api.api.detail(sectionId);
                const manual = detail.items.find(i => i.itemType === 'channel' && !i.exclude
                    && i.sourceId === sourceId && i.itemId === itemId);
                const item = { sourceId, itemType: 'channel', itemId };
                if (manual) await api.api.removeItem(sectionId, item);
                else await api.api.addItem(sectionId, { ...item, exclude: true });
            });
        }
    };

    // --- guide filter ---

    const GUIDE_KEY = 'nodecast_tv_guide_section';
    api.guideFilter = () => (win ? store.get(GUIDE_KEY) || 'all' : 'all');

    /** Applies the persisted guide filter to a channel array. */
    api.applyGuideFilter = function applyGuideFilter(channels, isFavorite) {
        return filterForGuide(channels, api.guideFilter(), state.sections, isFavorite);
    };

    /** Keeps the guide <select> in sync with the sections. */
    api.syncGuideSelect = function syncGuideSelect(guide) {
        const sel = win.document.getElementById('epg-section-select');
        if (!sel) return;
        if (!sel._sectionsBound) {
            sel._sectionsBound = true;
            sel.addEventListener('change', () => {
                store.set(GUIDE_KEY, sel.value);
                guide.selectedGroup = ''; // section filter replaces the default Favorites group
                if (guide.groupSelect) guide.groupSelect.value = '';
                guide.render();
            });
        }
        const sig = state.sections.map(s => `${s.id}:${s.parentId ?? ''}:${s.name}`).join('|');
        const fav = state.sections.find(isReserved);
        let current = api.guideFilter();
        if (current.startsWith('section:') && !state.sections.some(s => `section:${s.id}` === current)) {
            current = 'all';
            store.set(GUIDE_KEY, 'all');
        }
        if (sel._sig !== sig) {
            sel._sig = sig;
            const opt = s => `<option value="section:${s.id}">${s.parentId != null ? '&nbsp;&nbsp;&nbsp;' : ''}${esc(s.name)}</option>`;
            // Favorites option = starred + the reserved section; its children follow, indented.
            sel.innerHTML = '<option value="all">All channels</option><option value="favorites">Favorites</option>'
                + (fav ? state.sections.filter(s => s.parentId === fav.id).map(opt).join('') : '')
                + state.sections.filter(s => s !== fav && !(fav && s.parentId === fav.id)).map(s => `<option value="section:${s.id}">${s.parentId != null ? '&nbsp;&nbsp;&nbsp;' : ''}${esc(s.name)}</option>`).join('');
        }
        sel.value = current;
    };

    return api;
}));
