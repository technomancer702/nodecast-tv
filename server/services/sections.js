/**
 * Sections (fork-specific): user-defined, ordered buckets of live groups/channels.
 *
 * Membership is stored by (source_id, provider id) plus name rules, and is
 * resolved against categories/playlist_items at read time, so it survives
 * re-syncs. See docs/SECTIONS_API.md for the semantics.
 */
const { getDb } = require('../db/sqlite');

class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
}
const bad = msg => new HttpError(400, msg);

const TARGETS = ['group', 'channel'];
const OPS = ['contains', 'starts_with', 'ends_with', 'equals', 'regex'];
const ITEM_TYPES = ['group', 'channel'];
const MAX_RULES = 500;
const MAX_ITEMS = 50000;

let ensuredDb = null;
function db() {
    const d = getDb();
    if (ensuredDb !== d) {
        d.exec(`
            CREATE TABLE IF NOT EXISTS sections (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                position INTEGER NOT NULL,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_sections_name ON sections(name COLLATE NOCASE);
            CREATE TABLE IF NOT EXISTS section_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                section_id INTEGER NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
                target TEXT NOT NULL,
                op TEXT NOT NULL,
                value TEXT NOT NULL,
                exclude INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_section_rules_section ON section_rules(section_id);
            CREATE TABLE IF NOT EXISTS section_items (
                section_id INTEGER NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
                source_id INTEGER NOT NULL,
                item_type TEXT NOT NULL,
                item_id TEXT NOT NULL,
                exclude INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (section_id, source_id, item_type, item_id)
            );
        `);
        if (!d.prepare('PRAGMA table_info(sections)').all().some(c => c.name === 'parent_id')) {
            d.exec('ALTER TABLE sections ADD COLUMN parent_id INTEGER NULL');
        }
        ensuredDb = d;
    }
    return d;
}

// ---------- validation ----------

function normalizeName(name) {
    if (typeof name !== 'string') throw bad('name must be a string');
    const n = name.trim();
    if (n.length < 1 || n.length > 64) throw bad('name must be 1-64 characters');
    return n;
}

function toBool(v, what) {
    if (v === undefined || v === null) return false;
    if (v === true || v === 1) return true;
    if (v === false || v === 0) return false;
    throw bad(`${what} must be a boolean`);
}

function normalizeRule(r, i) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad(`rules[${i}] must be an object`);
    if (!TARGETS.includes(r.target)) throw bad(`rules[${i}].target must be one of ${TARGETS.join(', ')}`);
    if (!OPS.includes(r.op)) throw bad(`rules[${i}].op must be one of ${OPS.join(', ')}`);
    if (typeof r.value !== 'string' || r.value.length < 1 || r.value.length > 200) {
        throw bad(`rules[${i}].value must be a string of 1-200 characters`);
    }
    if (r.op === 'regex') {
        try { new RegExp(r.value, 'i'); } catch (e) { throw bad(`rules[${i}].value is not a valid regex: ${e.message}`); }
    }
    return { target: r.target, op: r.op, value: r.value, exclude: toBool(r.exclude, `rules[${i}].exclude`) };
}

function normalizeItem(it, i) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) throw bad(`items[${i}] must be an object`);
    const sourceId = typeof it.sourceId === 'string' && /^\d+$/.test(it.sourceId) ? Number(it.sourceId) : it.sourceId;
    if (!Number.isInteger(sourceId)) throw bad(`items[${i}].sourceId must be an integer`);
    if (!ITEM_TYPES.includes(it.itemType)) throw bad(`items[${i}].itemType must be one of ${ITEM_TYPES.join(', ')}`);
    const itemId = typeof it.itemId === 'number' ? String(it.itemId) : it.itemId;
    if (typeof itemId !== 'string' || itemId.length < 1 || itemId.length > 200) {
        throw bad(`items[${i}].itemId must be a non-empty string`);
    }
    return { sourceId, itemType: it.itemType, itemId, exclude: toBool(it.exclude, `items[${i}].exclude`) };
}

function normalizeRules(rules) {
    if (!Array.isArray(rules)) throw bad('rules must be an array');
    if (rules.length > MAX_RULES) throw bad(`at most ${MAX_RULES} rules`);
    return rules.map(normalizeRule);
}

function normalizeItems(items) {
    if (!Array.isArray(items)) throw bad('items must be an array');
    if (items.length > MAX_ITEMS) throw bad(`at most ${MAX_ITEMS} items`);
    const byKey = new Map(); // duplicates collapse, last wins
    items.map(normalizeItem).forEach(it => byKey.set(`${it.sourceId}|${it.itemType}|${it.itemId}`, it));
    return [...byKey.values()];
}

/** Validates a {name?, rules?, items?} body. With requireName, name is mandatory. */
function normalizeDefinition(body, { requireName } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body must be a JSON object');
    const out = {};
    if (body.name !== undefined || requireName) out.name = normalizeName(body.name);
    if (body.parentId !== undefined) {
        if (body.parentId !== null && !Number.isInteger(body.parentId)) throw bad('parentId must be an integer or null');
        out.parentId = body.parentId;
    }
    if (body.rules !== undefined) out.rules = normalizeRules(body.rules);
    if (body.items !== undefined) out.items = normalizeItems(body.items);
    return out;
}

// ---------- resolution ----------

function matcher(rule) {
    const v = rule.value.toLowerCase();
    switch (rule.op) {
        case 'contains': return s => s.includes(v);
        case 'starts_with': return s => s.startsWith(v);
        case 'ends_with': return s => s.endsWith(v);
        case 'equals': return s => s === v;
        default: { const re = new RegExp(rule.value, 'i'); return s => re.test(s); }
    }
}

/** Per-request context: live categories loaded once, channels loaded lazily. */
function makeContext() {
    const d = db();
    const cats = d.prepare(`SELECT source_id, category_id, name FROM categories WHERE type = 'live'`).raw().all()
        .map(([s, c, name]) => ({ sourceId: s, categoryId: String(c), name, lower: name.toLowerCase(), key: `${s}:${c}` }));
    const catByKey = new Map(cats.map(c => [c.key, c]));
    let chans = null;
    return {
        cats, catByKey,
        channels() {
            if (!chans) {
                const list = d.prepare(`SELECT source_id, item_id, category_id, name FROM playlist_items WHERE type = 'live'`)
                    .raw().all().map(([s, id, c, name]) => {
                        const catKey = `${s}:${c ?? ''}`;
                        return { sourceId: s, id: String(id), catKey, name, lower: name.toLowerCase(),
                            groupLower: catByKey.get(catKey)?.lower ?? '' };
                    });
                const byCat = new Map(), byKey = new Map();
                for (const ch of list) {
                    let arr = byCat.get(ch.catKey);
                    if (!arr) byCat.set(ch.catKey, arr = []);
                    arr.push(ch);
                    byKey.set(`${ch.sourceId}:${ch.id}`, ch);
                }
                chans = { list, byCat, byKey };
            }
            return chans;
        }
    };
}

function resolveGroups(def, ctx) {
    const inc = new Map(), excluded = new Set();
    const gRules = def.rules.filter(r => r.target === 'group').map(r => ({ r, m: matcher(r) }));
    for (const it of def.items) {
        if (it.itemType !== 'group') continue;
        const key = `${it.sourceId}:${it.itemId}`;
        if (it.exclude) excluded.add(key);
        else if (ctx.catByKey.has(key)) inc.set(key, ctx.catByKey.get(key));
    }
    if (gRules.length) {
        for (const cat of ctx.cats) {
            for (const { r, m } of gRules) {
                if (!m(cat.lower)) continue;
                if (r.exclude) excluded.add(cat.key); else inc.set(cat.key, cat);
            }
        }
    }
    const groups = [...inc.values()].filter(c => !excluded.has(c.key))
        .sort((a, b) => a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : a.sourceId - b.sourceId);
    return { groups, excluded };
}

/** Resolves the section's own definition. Returns unsorted channel Set. */
function resolveOwn(def, ctx) {
    const { groups, excluded } = resolveGroups(def, ctx);
    const { list, byCat, byKey } = ctx.channels();
    const set = new Set();
    for (const g of groups) for (const ch of byCat.get(g.key) || []) set.add(ch);

    const chanRules = def.rules.filter(r => r.target === 'channel');
    const incRules = chanRules.filter(r => !r.exclude).map(matcher);
    const excRules = chanRules.filter(r => r.exclude).map(matcher);
    const manualExc = new Set();
    for (const it of def.items) {
        if (it.itemType !== 'channel') continue;
        const key = `${it.sourceId}:${it.itemId}`;
        if (it.exclude) manualExc.add(key);
        else if (byKey.has(key)) set.add(byKey.get(key));
    }
    if (incRules.length) for (const ch of list) if (incRules.some(m => m(ch.lower))) set.add(ch);

    for (const ch of set) {
        if (excluded.has(ch.catKey) || manualExc.has(`${ch.sourceId}:${ch.id}`)
            || (excRules.length && excRules.some(m => m(ch.lower)))) set.delete(ch);
    }
    return { groups, set };
}

function finalize(groups, set) {
    const channels = [...set].sort((a, b) =>
        a.groupLower < b.groupLower ? -1 : a.groupLower > b.groupLower ? 1
            : a.lower < b.lower ? -1 : a.lower > b.lower ? 1
                : a.sourceId - b.sourceId || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const perGroup = new Map();
    for (const ch of channels) perGroup.set(ch.catKey, (perGroup.get(ch.catKey) || 0) + 1);
    return { groups, channels, perGroup };
}

/** Resolves a single definition {rules, items} to ordered groups and channels. */
function resolve(def, ctx) {
    const own = resolveOwn(def, ctx);
    return finalize(own.groups, own.set);
}

/**
 * Resolves nodes [{key, parentKey, rules, items}] once each. A parent's result is
 * its own definition united with its children's (deduped). Returns Map key -> result.
 */
function resolveAll(nodes, ctx) {
    const own = new Map(nodes.map(n => [n.key, resolveOwn(n, ctx)]));
    const kids = new Map();
    for (const n of nodes) {
        if (n.parentKey != null && own.has(n.parentKey)) {
            if (!kids.has(n.parentKey)) kids.set(n.parentKey, []);
            kids.get(n.parentKey).push(n.key);
        }
    }
    const out = new Map();
    for (const n of nodes) {
        const o = own.get(n.key);
        const children = kids.get(n.key);
        if (!children) { out.set(n.key, finalize(o.groups, o.set)); continue; }
        const groups = new Map(o.groups.map(g => [g.key, g]));
        const set = new Set(o.set);
        for (const k of children) {
            const c = own.get(k);
            c.groups.forEach(g => groups.set(g.key, g));
            c.set.forEach(ch => set.add(ch));
        }
        const sorted = [...groups.values()].sort((a, b) => a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : a.sourceId - b.sourceId);
        out.set(n.key, finalize(sorted, set));
    }
    return out;
}

// ---------- storage ----------

const ruleOut = r => ({ target: r.target, op: r.op, value: r.value, exclude: !!r.exclude });
const itemOut = r => ({ sourceId: r.source_id, itemType: r.item_type, itemId: r.item_id, exclude: !!r.exclude });

/** All sections in tree order: each top-level section followed by its children. */
function loadAll() {
    const d = db();
    const rows = d.prepare('SELECT id, name, position, parent_id FROM sections ORDER BY position, id').all()
        .map(s => ({ id: s.id, name: s.name, position: s.position, parentId: s.parent_id ?? null, rules: [], items: [] }));
    const byId = new Map(rows.map(s => [s.id, s]));
    for (const r of d.prepare('SELECT * FROM section_rules ORDER BY id').all()) byId.get(r.section_id)?.rules.push(ruleOut(r));
    for (const r of d.prepare('SELECT * FROM section_items ORDER BY rowid').all()) byId.get(r.section_id)?.items.push(itemOut(r));
    const children = new Map();
    for (const s of rows) {
        if (s.parentId !== null && byId.has(s.parentId)) {
            if (!children.has(s.parentId)) children.set(s.parentId, []);
            children.get(s.parentId).push(s);
        }
    }
    const ordered = [];
    for (const s of rows) {
        if (s.parentId !== null && byId.has(s.parentId)) continue;
        s.parentId = null;
        ordered.push(s);
        const kids = children.get(s.id) || [];
        s.childIds = kids.map(k => k.id);
        ordered.push(...kids);
    }
    return ordered;
}

const toNode = s => ({ key: s.id, parentKey: s.parentId, rules: s.rules, items: s.items });

function getSection(id) {
    const s = loadAll().find(x => x.id === id);
    if (!s) throw new HttpError(404, 'Section not found');
    return s;
}

function parseId(raw) {
    if (!/^\d+$/.test(String(raw))) throw new HttpError(404, 'Section not found');
    return Number(raw);
}

function assertNameFree(name, exceptId) {
    const lower = name.toLowerCase();
    const clash = db().prepare('SELECT id, name FROM sections').all()
        .find(s => s.id !== exceptId && s.name.toLowerCase() === lower);
    if (clash) throw bad(`A section named "${clash.name}" already exists`);
}

/** Throws 400 unless parentId is null or a valid top-level parent for section `selfId` (null on create). */
function assertParentOk(parentId, selfId) {
    if (parentId === null || parentId === undefined) return;
    const d = db();
    if (selfId !== null && parentId === selfId) throw bad('A section cannot be its own parent');
    const p = d.prepare('SELECT id, parent_id FROM sections WHERE id = ?').get(parentId);
    if (!p) throw bad(`parentId ${parentId} does not exist`);
    if (p.parent_id !== null) throw bad('Only one level of nesting is allowed: the parent must be a top-level section');
    if (selfId !== null && d.prepare('SELECT 1 FROM sections WHERE parent_id = ? LIMIT 1').get(selfId)) {
        throw bad('A section that has subsections cannot be given a parent');
    }
}

function nextPosition(parentId) {
    return db().prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM sections WHERE parent_id IS ?')
        .get(parentId ?? null).p;
}

function compactSiblings(parentId) {
    const d = db();
    const rows = d.prepare('SELECT id FROM sections WHERE parent_id IS ? ORDER BY position, id').all(parentId ?? null);
    const up = d.prepare('UPDATE sections SET position = ? WHERE id = ?');
    rows.forEach((r, i) => up.run(i, r.id));
}

function writeDefinition(id, rules, items) {
    const d = db();
    if (rules) {
        d.prepare('DELETE FROM section_rules WHERE section_id = ?').run(id);
        const ins = d.prepare('INSERT INTO section_rules (section_id, target, op, value, exclude) VALUES (?,?,?,?,?)');
        for (const r of rules) ins.run(id, r.target, r.op, r.value, r.exclude ? 1 : 0);
    }
    if (items) {
        d.prepare('DELETE FROM section_items WHERE section_id = ?').run(id);
        const ins = d.prepare('INSERT INTO section_items (section_id, source_id, item_type, item_id, exclude) VALUES (?,?,?,?,?)');
        for (const it of items) ins.run(id, it.sourceId, it.itemType, it.itemId, it.exclude ? 1 : 0);
    }
}

function deleteRows(id) {
    const d = db();
    d.prepare('DELETE FROM section_rules WHERE section_id = ?').run(id);
    d.prepare('DELETE FROM section_items WHERE section_id = ?').run(id);
    d.prepare('DELETE FROM sections WHERE id = ?').run(id);
}

// ---------- API operations ----------

const counts = r => ({ groups: r.groups.length, channels: r.channels.length });

function list() {
    const all = loadAll();
    const results = resolveAll(all.map(toNode), makeContext());
    return all.map(s => ({ ...s, parentId: s.parentId, counts: counts(results.get(s.id)) }));
}

function summaryFor(id) {
    const all = loadAll();
    const s = all.find(x => x.id === id);
    if (!s) throw new HttpError(404, 'Section not found');
    const nodes = all.filter(x => x.id === id || x.parentId === id).map(toNode);
    return { ...s, counts: counts(resolveAll(nodes, makeContext()).get(id)) };
}

function listResolved() {
    const all = loadAll();
    const results = resolveAll(all.map(toNode), makeContext());
    return all.map(s => {
        const r = results.get(s.id);
        return {
            id: s.id, name: s.name, position: s.position, parentId: s.parentId,
            ...(s.childIds && s.childIds.length ? { childIds: s.childIds } : {}),
            groups: r.groups.map(g => ({ sourceId: g.sourceId, categoryId: g.categoryId, name: g.name })),
            channels: r.channels.map(c => ({ sourceId: c.sourceId, streamId: c.id }))
        };
    });
}

function detail(id) {
    const all = loadAll();
    const s = all.find(x => x.id === id);
    if (!s) throw new HttpError(404, 'Section not found');
    const ctx = makeContext();
    const family = all.filter(x => x.id === id || x.parentId === id);
    const results = resolveAll(family.map(toNode), ctx);
    const r = results.get(id);
    const { byKey } = ctx.channels();
    const items = s.items.map(it => {
        const key = `${it.sourceId}:${it.itemId}`;
        const found = it.itemType === 'group' ? ctx.catByKey.get(key) : byKey.get(key);
        return found ? { ...it, name: found.name } : { ...it, name: null, stale: true };
    });
    const children = family.filter(x => x.parentId === id)
        .map(c => ({ id: c.id, name: c.name, counts: counts(results.get(c.id)) }));
    return {
        ...s, items, children,
        groups: r.groups.map(g => ({ sourceId: g.sourceId, categoryId: g.categoryId, name: g.name,
            channelCount: r.perGroup.get(g.key) || 0 })),
        channelCount: r.channels.length,
        counts: counts(r)
    };
}

function create(body) {
    const def = normalizeDefinition(body, { requireName: true });
    const d = db();
    return d.transaction(() => {
        assertNameFree(def.name);
        const parentId = def.parentId ?? null;
        assertParentOk(parentId, null);
        const id = d.prepare('INSERT INTO sections (name, position, parent_id) VALUES (?, ?, ?)')
            .run(def.name, nextPosition(parentId), parentId).lastInsertRowid;
        writeDefinition(Number(id), def.rules || [], def.items || []);
        return Number(id);
    })();
}

function patch(id, body) {
    const def = normalizeDefinition(body);
    const d = db();
    d.transaction(() => {
        const cur = getSection(id);
        if (def.name !== undefined) {
            assertNameFree(def.name, id);
            d.prepare('UPDATE sections SET name = ? WHERE id = ?').run(def.name, id);
        }
        if (def.parentId !== undefined && def.parentId !== cur.parentId) {
            assertParentOk(def.parentId, id);
            d.prepare('UPDATE sections SET parent_id = ?, position = ? WHERE id = ?')
                .run(def.parentId, nextPosition(def.parentId), id);
            compactSiblings(cur.parentId);
        }
        writeDefinition(id, def.rules, def.items);
    })();
}

function remove(id, cascade) {
    const d = db();
    d.transaction(() => {
        const s = getSection(id);
        const kids = d.prepare('SELECT id FROM sections WHERE parent_id = ?').all(id).map(r => r.id);
        if (kids.length && !cascade) {
            throw bad(`Section has ${kids.length} subsection(s); delete them first or pass ?cascade=true`);
        }
        kids.forEach(deleteRows);
        deleteRows(id);
        compactSiblings(s.parentId);
    })();
}

function reorder(body) {
    const ids = body && body.ids;
    if (!Array.isArray(ids) || !ids.every(Number.isInteger)) throw bad('ids must be an array of integers');
    const parentId = body.parentId ?? null;
    if (parentId !== null && !Number.isInteger(parentId)) throw bad('parentId must be an integer');
    const d = db();
    d.transaction(() => {
        if (parentId !== null) {
            const p = d.prepare('SELECT id, parent_id FROM sections WHERE id = ?').get(parentId);
            if (!p || p.parent_id !== null) throw bad('parentId must be an existing top-level section');
        }
        const existing = d.prepare('SELECT id FROM sections WHERE parent_id IS ?').all(parentId).map(r => r.id).sort((a, b) => a - b);
        const given = [...ids].sort((a, b) => a - b);
        if (existing.length !== given.length || existing.some((v, i) => v !== given[i])) {
            throw bad(parentId === null
                ? 'ids must contain exactly the existing top-level section ids, each once'
                : 'ids must contain exactly the children of parentId, each once');
        }
        const up = d.prepare('UPDATE sections SET position = ? WHERE id = ?');
        ids.forEach((sid, i) => up.run(i, sid));
    })();
}

function itemInput(body, forRemoval) {
    const merged = { ...(body && typeof body === 'object' ? body : {}) };
    if (forRemoval) delete merged.exclude; // query strings carry strings; exclude is irrelevant for removal
    return normalizeItem(merged, 0);
}

function upsertItem(id, body) {
    const it = itemInput(body);
    const d = db();
    d.transaction(() => {
        getSection(id);
        d.prepare(`INSERT INTO section_items (section_id, source_id, item_type, item_id, exclude) VALUES (?,?,?,?,?)
            ON CONFLICT(section_id, source_id, item_type, item_id) DO UPDATE SET exclude = excluded.exclude`)
            .run(id, it.sourceId, it.itemType, it.itemId, it.exclude ? 1 : 0);
    })();
}

function removeItem(id, input) {
    const it = itemInput(input, true);
    const d = db();
    d.transaction(() => {
        getSection(id);
        d.prepare('DELETE FROM section_items WHERE section_id = ? AND source_id = ? AND item_type = ? AND item_id = ?')
            .run(id, it.sourceId, it.itemType, it.itemId);
    })();
}

function previewDefinition(def, ctx, sampleSize = 50) {
    const r = resolve(def, ctx);
    return {
        groups: r.groups.map(g => ({ sourceId: g.sourceId, categoryId: g.categoryId, name: g.name,
            channelCount: r.perGroup.get(g.key) || 0 })),
        channelCount: r.channels.length,
        sampleChannels: r.channels.slice(0, sampleSize).map(c => ({
            sourceId: c.sourceId, streamId: c.id, name: c.name, group: ctx.catByKey.get(c.catKey)?.name ?? null }))
    };
}

function preview(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body must be a JSON object');
    const def = { rules: normalizeRules(body.rules ?? []), items: normalizeItems(body.items ?? []) };
    return previewDefinition(def, makeContext());
}

function groups({ search, limit } = {}) {
    const d = db();
    let lim = null;
    if (limit !== undefined && limit !== '') {
        lim = Number(limit);
        if (!Number.isInteger(lim) || lim < 0) throw bad('limit must be a non-negative integer');
    }
    const ctx = makeContext();
    const counts = new Map(d.prepare(`SELECT source_id, category_id, COUNT(*) AS n FROM playlist_items
        WHERE type = 'live' GROUP BY source_id, category_id`).raw().all().map(([s, c, n]) => [`${s}:${c}`, n]));
    const membership = new Map();
    const add = (key, sid) => {
        if (!membership.has(key)) membership.set(key, []);
        if (!membership.get(key).includes(sid)) membership.get(key).push(sid);
    };
    for (const s of loadAll()) {
        for (const g of resolveGroups(s, ctx).groups) {
            add(g.key, s.id);
            if (s.parentId !== null) add(g.key, s.parentId); // a parent includes its children's groups
        }
    }
    const q = typeof search === 'string' ? search.trim().toLowerCase() : '';
    let out = ctx.cats.filter(c => !q || c.lower.includes(q))
        .sort((a, b) => a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : a.sourceId - b.sourceId)
        .map(c => ({ sourceId: c.sourceId, categoryId: c.categoryId, name: c.name,
            channelCount: counts.get(c.key) || 0, sections: (membership.get(c.key) || []).sort((a, b) => a - b) }));
    if (lim !== null) out = out.slice(0, lim);
    return out;
}

function exportConfig() {
    const ctx = makeContext();
    const { byKey } = ctx.channels();
    const entry = s => ({
        name: s.name,
        rules: s.rules,
        items: s.items.map(it => {
            const key = `${it.sourceId}:${it.itemId}`;
            const found = it.itemType === 'group' ? ctx.catByKey.get(key) : byKey.get(key);
            return { name: found ? found.name : null, ...it };
        })
    });
    const all = loadAll();
    const sections = all.filter(s => s.parentId === null).map(s => {
        const e = entry(s);
        const kids = all.filter(k => k.parentId === s.id);
        if (kids.length) e.children = kids.map(entry);
        return e;
    });
    return { version: 1, sections };
}

/** Validates a full config; returns normalized top-level sections with `children`. Throws 400 without side effects. */
function validateConfig(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body must be a JSON object');
    if (body.version !== undefined && body.version !== 1) throw bad('unsupported config version (expected 1)');
    if (!Array.isArray(body.sections)) throw bad('sections must be an array');
    const seen = new Set();
    const one = (s, label, allowChildren) => {
        try {
            const def = normalizeDefinition(s, { requireName: true });
            const lower = def.name.toLowerCase();
            if (seen.has(lower)) throw bad(`duplicate section name "${def.name}"`);
            seen.add(lower);
            const out = { name: def.name, rules: def.rules || [], items: def.items || [], children: [] };
            if (s.children !== undefined) {
                if (!allowChildren) throw bad('subsections cannot have their own children (one level only)');
                if (!Array.isArray(s.children)) throw bad('children must be an array');
                out.children = s.children.map((c, j) => one(c, `${label}.children[${j}]`, false));
            }
            return out;
        } catch (e) {
            if (e instanceof HttpError && !e.message.startsWith('sections[')) e.message = `${label}: ${e.message}`;
            throw e;
        }
    };
    return body.sections.map((s, i) => one(s, `sections[${i}]`, true));
}

function importConfig(body, dryRun) {
    const defs = validateConfig(body);
    const ctx = makeContext();
    // Flatten to nodes; key = path like "0" or "0.1".
    const nodes = [];
    defs.forEach((def, i) => {
        nodes.push({ key: `${i}`, parentKey: null, ...def });
        def.children.forEach((c, j) => nodes.push({ key: `${i}.${j}`, parentKey: `${i}`, ...c }));
    });
    const results = resolveAll(nodes, ctx);
    const summarize = (def, key, ids) => {
        const r = results.get(key);
        return { ...(ids ? { id: ids.get(key) } : {}), name: def.name, groupCount: r.groups.length,
            groups: r.groups.map(g => g.name), channelCount: r.channels.length };
    };
    const build = ids => defs.map((def, i) => {
        const out = summarize(def, `${i}`, ids);
        if (def.children.length) out.children = def.children.map((c, j) => summarize(c, `${i}.${j}`, ids));
        return out;
    });
    if (dryRun) return { dryRun: true, sections: build(null) };

    const d = db();
    const ids = d.transaction(() => {
        // Keep ids stable for sections whose name is unchanged (case-insensitive).
        const existing = new Map(d.prepare('SELECT id, name FROM sections').all().map(s => [s.name.toLowerCase(), s.id]));
        const keep = new Set();
        const idByKey = new Map();
        const upsert = (def, key, parentId, pos) => {
            let id = existing.get(def.name.toLowerCase());
            if (id !== undefined) {
                d.prepare('UPDATE sections SET name = ?, position = ?, parent_id = ? WHERE id = ?').run(def.name, pos, parentId, id);
            } else {
                id = Number(d.prepare('INSERT INTO sections (name, position, parent_id) VALUES (?, ?, ?)').run(def.name, pos, parentId).lastInsertRowid);
            }
            keep.add(id);
            idByKey.set(key, id);
            writeDefinition(id, def.rules, def.items);
            return id;
        };
        defs.forEach((def, i) => {
            const pid = upsert(def, `${i}`, null, i);
            def.children.forEach((c, j) => upsert(c, `${i}.${j}`, pid, j));
        });
        for (const id of existing.values()) if (!keep.has(id)) deleteRows(id);
        return idByKey;
    })();
    return { dryRun: false, sections: build(ids) };
}

module.exports = {
    HttpError, parseId, list, listResolved, detail, getSection, create, patch, remove, reorder,
    upsertItem, removeItem, preview, groups, exportConfig, importConfig, summaryFor
};
