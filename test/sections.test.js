const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const http = require('node:http');
const { spawn } = require('node:child_process');
const Database = require('better-sqlite3');

async function startServer(t, prepare) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-sections-test-'));
    if (prepare) prepare(dir);
    const child = spawn(process.execPath, ['server/index.js'], { cwd: path.join(__dirname, '..'),
        env: { ...process.env, PORT: '0', NODECAST_DATA_DIR: dir, SINGLE_USER_MODE: 'true',
            NODECAST_DISABLE_BACKGROUND_JOBS: 'true', JWT_SECRET: '', SESSION_SECRET: '', OIDC_ISSUER_URL: '' },
        stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => {
        if (child.exitCode === null) {
            const closed = new Promise(resolve => child.once('close', resolve));
            child.kill();
            await closed;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    let output = '';
    const base = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 15000);
        child.stdout.on('data', chunk => {
            output += chunk;
            const m = output.match(/server running on http:\/\/localhost:(\d+)/);
            if (m) { clearTimeout(timer); resolve({ host: '127.0.0.1', port: Number(m[1]) }); }
        });
        child.stderr.on('data', chunk => { output += chunk; });
        child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${output}`)); });
    });
    const request = async (endpoint, { method = 'GET', body, headers = {} } = {}) => {
        const res = await fetch(`http://${base.host}:${base.port}${endpoint}`, {
            method, redirect: 'manual',
            headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        return { status: res.status, json, headers: res.headers };
    };
    return { request, dir, base };
}

// Seed: source 1 live groups/channels, a movie group that must be ignored.
function seed(dir) {
    const db = new Database(path.join(dir, 'content.db'));
    const cat = db.prepare(`INSERT INTO categories (id, source_id, category_id, type, name) VALUES (?,?,?,?,?)`);
    const item = db.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, stream_icon, data) VALUES (?,?,?,?,?,?,?,?)`);
    const cats = [['10', 'live', 'US| NBA TEAM PPV'], ['11', 'live', 'US| WNBA PPV'], ['12', 'live', 'US| NFL'],
        ['13', 'live', 'UK| SPORT'], ['14', 'live', 'US| MOVIES CH'], ['90', 'movie', 'NBA Movies']];
    for (const [c, type, name] of cats) cat.run(`1:${c}`, 1, c, type, name);
    const chans = [
        ['100', 'NBA: Lakers vs Celtics', '10'], ['101', 'NBA: Bulls vs Heat', '10'],
        ['110', 'WNBA: Liberty vs Aces', '11'],
        ['120', 'NFL: Chiefs vs Bills', '12'], ['121', 'nfl redzone', '12'],
        ['130', 'Sky Sports Main', '13'], ['131', 'Sky Sports NBA', '13'],
        ['140', 'Movie One', '14']
    ];
    for (const [id, name, c] of chans) {
        item.run(`1:${id}`, 1, id, 'live', name, c, 'http://i/x.png',
            JSON.stringify(id === '100' ? { epg_channel_id: 'lakers.us', extra: 'x' } : { tvgId: `tvg${id}` }));
    }
    item.run('1:900', 1, '900', 'movie', 'NBA Movie', '90', null, '{}');
    db.close();
}

async function setup(t) {
    const s = await startServer(t);
    await s.request('/api/sections'); // first use opens content.db and creates the schema
    seed(s.dir);
    return s.request;
}

const NBA_RULES = [
    { target: 'group', op: 'contains', value: 'NBA' },
    { target: 'group', op: 'contains', value: 'WNBA', exclude: true }
];

test('create / patch / delete / reorder; works with no auth cookie or Origin in single-user mode', async t => {
    const r = await setup(t);
    assert.deepEqual((await r('/api/sections')).json, []);

    const a = await r('/api/sections', { method: 'POST', body: { name: '  NBA  ', rules: NBA_RULES } });
    assert.equal(a.status, 201);
    assert.equal(a.json.name, 'NBA');
    assert.deepEqual(a.json.counts, { groups: 1, channels: 2 });
    const b = await r('/api/sections', { method: 'POST', body: { name: 'NFL', rules: [{ target: 'group', op: 'equals', value: 'us| nfl' }] } });
    assert.equal(b.json.position, 1);
    assert.equal(b.json.counts.channels, 2);

    const patched = await r(`/api/sections/${a.json.id}`, { method: 'PATCH', body: { name: 'Hoops', rules: [] } });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.name, 'Hoops');
    assert.deepEqual(patched.json.rules, []);
    assert.equal(patched.json.counts.channels, 0);

    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { ids: [b.json.id, a.json.id] } })).status, 200);
    assert.deepEqual((await r('/api/sections')).json.map(s => s.name), ['NFL', 'Hoops']);

    assert.equal((await r('/api/sections/999')).status, 404);
    assert.equal((await r('/api/sections/abc')).status, 404);
    assert.equal((await r(`/api/sections/${a.json.id}`, { method: 'DELETE' })).status, 200);
    assert.equal((await r(`/api/sections/${a.json.id}`)).status, 404);
    assert.equal((await r('/api/sections/999', { method: 'DELETE' })).status, 404);
    assert.equal((await r('/api/sections')).json.length, 1);
});

test('group rules with exclude, manual includes/excludes and ordering', async t => {
    const r = await setup(t);
    const s = (await r('/api/sections', { method: 'POST', body: { name: 'NBA', rules: NBA_RULES } })).json;
    let d = (await r(`/api/sections/${s.id}`)).json;
    assert.deepEqual(d.groups.map(g => g.name), ['US| NBA TEAM PPV']);
    assert.equal(d.channelCount, 2);

    // Manual include from an unrelated group; movie rows never match.
    await r(`/api/sections/${s.id}/items`, { method: 'POST', body: { sourceId: 1, itemType: 'channel', itemId: '131' } });
    // Idempotent
    await r(`/api/sections/${s.id}/items`, { method: 'POST', body: { sourceId: 1, itemType: 'channel', itemId: '131' } });
    d = (await r(`/api/sections/${s.id}`)).json;
    assert.equal(d.items.length, 1);
    assert.equal(d.items[0].name, 'Sky Sports NBA');
    assert.equal(d.channelCount, 3);

    // Manual exclude
    await r(`/api/sections/${s.id}/items`, { method: 'POST', body: { sourceId: 1, itemType: 'channel', itemId: '101', exclude: true } });
    d = (await r(`/api/sections/${s.id}`)).json;
    assert.equal(d.channelCount, 2);

    // Channel rules: include by name, exclude by regex
    await r(`/api/sections/${s.id}`, { method: 'PATCH', body: { rules: [
        ...NBA_RULES, { target: 'channel', op: 'starts_with', value: 'nfl' },
        { target: 'channel', op: 'regex', value: 'lakers', exclude: true }] } });
    const res = (await r('/api/sections/resolved')).json[0];
    // ordered by group name then channel name: UK| SPORT (131), then US| NFL ('nfl redzone' < 'nfl: chiefs'); NBA group fully excluded
    assert.deepEqual(res.channels.map(c => c.streamId), ['131', '121', '120']);
    assert.equal(typeof res.channels[0].streamId, 'string');
    assert.deepEqual(res.groups, [{ sourceId: 1, categoryId: '10', name: 'US| NBA TEAM PPV' }]);

    // Remove via DELETE body and via query
    await r(`/api/sections/${s.id}/items`, { method: 'DELETE', body: { sourceId: 1, itemType: 'channel', itemId: '131' } });
    await r(`/api/sections/${s.id}/items?sourceId=1&itemType=channel&itemId=101`, { method: 'DELETE' });
    assert.equal((await r(`/api/sections/${s.id}`)).json.items.length, 0);
});

test('group excluded wins over manual channel include; stale items are reported', async t => {
    const r = await setup(t);
    const s = (await r('/api/sections', { method: 'POST', body: { name: 'Mixed', items: [
        { sourceId: 1, itemType: 'group', itemId: '12' },
        { sourceId: 1, itemType: 'group', itemId: '13', exclude: true },
        { sourceId: 1, itemType: 'channel', itemId: '130' },
        { sourceId: 1, itemType: 'channel', itemId: '9999' },
        { sourceId: 1, itemType: 'group', itemId: '777' },
        { sourceId: 1, itemType: 'group', itemId: '90' }
    ] } })).json;
    const d = (await r(`/api/sections/${s.id}`)).json;
    assert.equal(d.channelCount, 2); // NFL only; 130 is in excluded group 13
    assert.deepEqual(d.items.filter(i => i.stale).map(i => i.itemId).sort(), ['777', '90', '9999']);
    assert.equal(d.items.find(i => i.itemId === '12').name, 'US| NFL');
    assert.equal(d.groups[0].channelCount, 2);
});

test('preview and dryRun write nothing; groups discovery', async t => {
    const r = await setup(t);
    const p = await r('/api/sections/preview', { method: 'POST', body: { rules: NBA_RULES } });
    assert.equal(p.status, 200);
    assert.deepEqual(p.json.groups, [{ sourceId: 1, categoryId: '10', name: 'US| NBA TEAM PPV', channelCount: 2 }]);
    assert.equal(p.json.channelCount, 2);
    assert.deepEqual(p.json.sampleChannels[0], { sourceId: 1, streamId: '101', name: 'NBA: Bulls vs Heat', group: 'US| NBA TEAM PPV' });
    assert.equal((await r('/api/sections/preview', { method: 'POST', body: { rules: [{ target: 'group', op: 'regex', value: '(' }] } })).status, 400);
    assert.deepEqual((await r('/api/sections')).json, []);

    const dry = await r('/api/sections/config?dryRun=true', { method: 'PUT', body: { sections: [{ name: 'NBA', rules: NBA_RULES }] } });
    assert.equal(dry.status, 200);
    assert.equal(dry.json.dryRun, true);
    assert.deepEqual(dry.json.sections[0].groups, ['US| NBA TEAM PPV']);
    assert.equal(dry.json.sections[0].channelCount, 2);
    assert.deepEqual((await r('/api/sections')).json, []);

    await r('/api/sections', { method: 'POST', body: { name: 'NBA', rules: NBA_RULES } });
    const all = (await r('/api/sections/groups')).json;
    assert.equal(all.length, 5); // movie category excluded
    const nba = all.find(g => g.categoryId === '10');
    assert.equal(nba.channelCount, 2);
    assert.equal(nba.sections.length, 1);
    assert.deepEqual(all.find(g => g.categoryId === '11').sections, []);
    const found = (await r('/api/sections/groups?search=sport&limit=1')).json;
    assert.deepEqual(found.map(g => g.name), ['UK| SPORT']);
});

test('config export -> import round-trip keeps section ids and order', async t => {
    const r = await setup(t);
    const a = (await r('/api/sections', { method: 'POST', body: { name: 'NBA', rules: NBA_RULES,
        items: [{ sourceId: 1, itemType: 'channel', itemId: '131' }, { sourceId: 1, itemType: 'group', itemId: '404', exclude: true }] } })).json;
    await r('/api/sections', { method: 'POST', body: { name: 'NFL', items: [{ sourceId: 1, itemType: 'group', itemId: '12' }] } });
    const before = (await r('/api/sections')).json;
    const cfg = (await r('/api/sections/config')).json;
    assert.equal(cfg.version, 1);
    assert.equal(cfg.sections[0].items[0].name, 'Sky Sports NBA');
    assert.equal(cfg.sections[0].items[1].name, null);

    // reorder in the config and re-import
    cfg.sections.reverse();
    const imp = await r('/api/sections/config', { method: 'PUT', body: cfg });
    assert.equal(imp.status, 200);
    const after = (await r('/api/sections')).json;
    assert.deepEqual(after.map(s => s.name), ['NFL', 'NBA']);
    assert.equal(after.find(s => s.name === 'NBA').id, a.id);
    const strip = s => ({ name: s.name, rules: s.rules, items: s.items, counts: s.counts });
    assert.deepEqual(strip(after.find(s => s.name === 'NBA')), strip(before.find(s => s.name === 'NBA')));

    // Import without NFL deletes it
    cfg.sections = cfg.sections.filter(s => s.name !== 'NFL');
    await r('/api/sections/config', { method: 'PUT', body: cfg });
    assert.deepEqual((await r('/api/sections')).json.map(s => s.name), ['NBA']);
    // exports of the imported state are identical
    assert.deepEqual((await r('/api/sections/config')).json, cfg);
});

test('invalid input returns 400 and writes nothing', async t => {
    const r = await setup(t);
    const a = (await r('/api/sections', { method: 'POST', body: { name: 'NBA', rules: NBA_RULES } })).json;
    const snapshot = async () => JSON.stringify((await r('/api/sections')).json);
    const before = await snapshot();

    const badRegex = [{ target: 'group', op: 'regex', value: '[' }];
    assert.equal((await r('/api/sections', { method: 'POST', body: { name: 'X', rules: badRegex } })).status, 400);
    assert.equal((await r('/api/sections', { method: 'POST', body: { name: 'nba' } })).status, 400); // duplicate, case-insensitive
    assert.equal((await r('/api/sections', { method: 'POST', body: { name: '   ' } })).status, 400);
    assert.equal((await r('/api/sections', { method: 'POST', body: { name: 'x'.repeat(65) } })).status, 400);
    assert.equal((await r('/api/sections', { method: 'POST', body: { name: 'Y', rules: [{ target: 'nope', op: 'contains', value: 'a' }] } })).status, 400);
    assert.equal((await r('/api/sections', { method: 'POST', body: { name: 'Y', items: [{ sourceId: 'x', itemType: 'group', itemId: '1' }] } })).status, 400);
    // PATCH with valid name but bad rules: name must not change
    assert.equal((await r(`/api/sections/${a.id}`, { method: 'PATCH', body: { name: 'Renamed', rules: badRegex } })).status, 400);
    assert.equal((await r(`/api/sections/${a.id}/items`, { method: 'POST', body: { sourceId: 1, itemType: 'bogus', itemId: '1' } })).status, 400);
    // bad order
    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { ids: [a.id, 12345] } })).status, 400);
    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { ids: [] } })).status, 400);
    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { ids: [a.id, a.id] } })).status, 400);
    // bad config: second entry invalid -> nothing changes, including the first
    const cfgBad = await r('/api/sections/config', { method: 'PUT', body: { sections: [
        { name: 'Fresh', rules: [] }, { name: 'Broken', rules: badRegex }] } });
    assert.equal(cfgBad.status, 400);
    assert.match(cfgBad.json.error, /sections\[1\]/);
    assert.equal((await r('/api/sections/config', { method: 'PUT', body: { sections: [{ name: 'A' }, { name: 'a' }] } })).status, 400);
    assert.equal((await r('/api/sections/config', { method: 'PUT', body: { version: 2, sections: [] } })).status, 400);
    assert.equal(await snapshot(), before);
});

test('live_streams: lite shape, default unchanged, gzip', async t => {
    const s = await startServer(t);
    await s.request('/api/sections');
    seed(s.dir);
    const lite = await s.request('/api/proxy/xtream/1/live_streams?fields=lite');
    assert.equal(lite.status, 200);
    const l100 = lite.json.find(x => x.stream_id === '100');
    assert.deepEqual(l100, { stream_id: '100', name: 'NBA: Lakers vs Celtics', stream_icon: 'http://i/x.png',
        epg_channel_id: 'lakers.us', category_id: '10' });
    assert.equal(lite.json.find(x => x.stream_id === '101').epg_channel_id, 'tvg101');
    assert.equal(lite.json.length, 8);
    const full = (await s.request('/api/proxy/xtream/1/live_streams')).json;
    assert.equal(full.find(x => x.stream_id === '100').extra, 'x');

    // gzip (use raw http so the client does not transparently decode)
    const gz = await new Promise((resolve, reject) => {
        http.get({ host: s.base.host, port: s.base.port, path: '/api/proxy/xtream/1/live_streams',
            headers: { 'Accept-Encoding': 'gzip' } }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ enc: res.headers['content-encoding'], body: Buffer.concat(chunks) }));
        }).on('error', reject);
    });
    // Tiny seed payloads fall under compression's 1kb threshold; seed more to cross it.
    if (gz.enc !== 'gzip') {
        const db = new Database(path.join(s.dir, 'content.db'));
        const ins = db.prepare(`INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, data) VALUES (?,?,?,?,?,?,?)`);
        for (let i = 0; i < 200; i++) ins.run(`1:z${i}`, 1, `z${i}`, 'live', `Filler channel ${i}`, '10', '{}');
        db.close();
        const again = await new Promise((resolve, reject) => {
            http.get({ host: s.base.host, port: s.base.port, path: '/api/proxy/xtream/1/live_streams',
                headers: { 'Accept-Encoding': 'gzip' } }, res => {
                const chunks = [];
                res.on('data', c => chunks.push(c));
                res.on('end', () => resolve({ enc: res.headers['content-encoding'], body: Buffer.concat(chunks) }));
            }).on('error', reject);
        });
        assert.equal(again.enc, 'gzip');
        assert.equal(JSON.parse(zlib.gunzipSync(again.body)).length, 208);
    }
});

const post = (r, body) => r('/api/sections', { method: 'POST', body });
const names = list => list.map(s => s.name);
const rule = (value, extra = {}) => ({ target: 'group', op: 'contains', value, ...extra });

test('migrates a pre-existing sections table without parent_id; rows survive as top level', async t => {
    const s = await startServer(t, dir => {
        const db = new Database(path.join(dir, 'content.db'));
        db.exec(`
            CREATE TABLE sections (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, position INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
            CREATE UNIQUE INDEX idx_sections_name ON sections(name COLLATE NOCASE);
            CREATE TABLE section_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, section_id INTEGER NOT NULL, target TEXT NOT NULL, op TEXT NOT NULL, value TEXT NOT NULL, exclude INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE section_items (section_id INTEGER NOT NULL, source_id INTEGER NOT NULL, item_type TEXT NOT NULL, item_id TEXT NOT NULL, exclude INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (section_id, source_id, item_type, item_id));
            INSERT INTO sections (id, name, position) VALUES (1, 'NFL', 0), (2, 'NBA', 1);
            INSERT INTO section_rules (section_id, target, op, value) VALUES (1, 'group', 'contains', 'NFL'), (2, 'group', 'contains', 'NBA');
        `);
        db.close();
    });
    const r = s.request;
    const list = (await r('/api/sections')).json; // first use triggers the migration
    assert.deepEqual(names(list), ['NFL', 'NBA']);
    assert.ok(list.every(x => x.parentId === null));
    assert.equal(list[0].rules.length, 1);
    seed(s.dir);
    assert.equal((await r('/api/sections')).json[0].counts.channels, 2);
    const child = await post(r, { name: 'Kid', parentId: 1 });
    assert.equal(child.status, 201);
    assert.equal(child.json.parentId, 1);
});

async function nestedFixture(t) {
    const r = await setup(t);
    const parent = (await post(r, { name: 'Sports', rules: [rule('NFL')] })).json;
    const a = (await post(r, { name: 'Basketball', parentId: parent.id, rules: [rule('NBA', { })] })).json;
    const b = (await post(r, { name: 'UK', parentId: parent.id, rules: [rule('SPORT')] })).json;
    return { r, parent, a, b };
}

test('one-level nesting is enforced', async t => {
    const { r, parent, a } = await nestedFixture(t);
    assert.equal((await post(r, { name: 'Deep', parentId: a.id })).status, 400);          // parent must be top-level
    assert.equal((await r(`/api/sections/${parent.id}`, { method: 'PATCH', body: { parentId: a.id } })).status, 400); // has children
    assert.equal((await r(`/api/sections/${a.id}`, { method: 'PATCH', body: { parentId: a.id } })).status, 400);      // self
    assert.equal((await post(r, { name: 'X', parentId: 9999 })).status, 400);
    assert.equal((await post(r, { name: 'X', parentId: 'abc' })).status, 400);
    assert.equal((await post(r, { name: 'sports' })).status, 400);                         // names unique globally
    assert.equal((await post(r, { name: 'basketball' })).status, 400);                     // ...including children
    assert.deepEqual(names((await r('/api/sections')).json), ['Sports', 'Basketball', 'UK']);
});

test('parent resolves own + children (deduped); tree order; childIds; detail children', async t => {
    const { r, parent, a, b } = await nestedFixture(t);
    // Basketball also grabs Sky Sports NBA (130 group UK|SPORT also in UK child) -> must dedupe in parent
    await r(`/api/sections/${a.id}/items`, { method: 'POST', body: { sourceId: 1, itemType: 'channel', itemId: '131' } });
    const list = (await r('/api/sections')).json;
    assert.deepEqual(names(list), ['Sports', 'Basketball', 'UK']);
    assert.deepEqual(list.map(x => x.parentId), [null, parent.id, parent.id]);
    const byName = Object.fromEntries(list.map(x => [x.name, x]));
    assert.deepEqual(byName.Basketball.counts, { groups: 2, channels: 4 }); // NBA + WNBA contain "NBA" (3 channels) + manual 131
    assert.deepEqual(byName.UK.counts, { groups: 1, channels: 2 });
    // own: NFL(2). children: NBA groups 10,11 (3 ch) + UK 13 (2 ch, 131 dup of Basketball item)
    assert.equal(byName.Sports.counts.groups, 4);
    assert.equal(byName.Sports.counts.channels, 2 + 3 + 2);

    const res = (await r('/api/sections/resolved')).json;
    assert.deepEqual(res.map(x => x.name), ['Sports', 'Basketball', 'UK']);
    assert.deepEqual(res[0].childIds, [a.id, b.id]);
    assert.equal(res[1].childIds, undefined);
    const ids = res[0].channels.map(c => c.streamId);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.length, 7);

    const d = (await r(`/api/sections/${parent.id}`)).json;
    assert.equal(d.parentId, null);
    assert.deepEqual(d.children.map(c => c.name), ['Basketball', 'UK']);
    assert.equal(d.channelCount, 7);
    assert.equal(d.rules.length, 1); // own definition only
    assert.equal((await r(`/api/sections/${a.id}`)).json.parentId, parent.id);

    // groups discovery lists the parent for its children's groups
    const g = (await r('/api/sections/groups')).json.find(x => x.categoryId === '13');
    assert.deepEqual(g.sections.sort(), [parent.id, b.id].sort());
});

test('delete: parent with children needs cascade; child delete compacts', async t => {
    const { r, parent, a, b } = await nestedFixture(t);
    const refused = await r(`/api/sections/${parent.id}`, { method: 'DELETE' });
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /cascade/);
    assert.equal((await r('/api/sections')).json.length, 3);
    assert.equal((await r(`/api/sections/${a.id}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual((await r('/api/sections')).json.find(x => x.id === b.id).position, 0);
    const c = await r(`/api/sections/${parent.id}?cascade=true`, { method: 'DELETE' });
    assert.equal(c.status, 200);
    assert.deepEqual((await r('/api/sections')).json, []);
});

test('reparent appends to new siblings and compacts old; sibling reorder', async t => {
    const { r, parent, a, b } = await nestedFixture(t);
    const other = (await post(r, { name: 'Other top' })).json;
    // move child a under other
    assert.equal((await r(`/api/sections/${a.id}`, { method: 'PATCH', body: { parentId: other.id } })).status, 200);
    let list = (await r('/api/sections')).json;
    assert.deepEqual(names(list), ['Sports', 'UK', 'Other top', 'Basketball']);
    assert.equal(list.find(x => x.id === b.id).position, 0);
    // detach to top level appends at end of top-level
    await r(`/api/sections/${a.id}`, { method: 'PATCH', body: { parentId: null } });
    list = (await r('/api/sections')).json;
    assert.deepEqual(names(list), ['Sports', 'UK', 'Other top', 'Basketball']);
    assert.equal(list.find(x => x.id === a.id).parentId, null);
    assert.equal(list.find(x => x.id === a.id).position, 2);
    // child reorder
    await r(`/api/sections/${a.id}`, { method: 'PATCH', body: { parentId: parent.id } });
    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { parentId: parent.id, ids: [a.id, b.id] } })).status, 200);
    assert.deepEqual(names((await r('/api/sections')).json), ['Sports', 'Basketball', 'UK', 'Other top']);
    await r('/api/sections/order', { method: 'PUT', body: { parentId: parent.id, ids: [b.id, a.id] } });
    assert.deepEqual(names((await r('/api/sections')).json), ['Sports', 'UK', 'Basketball', 'Other top']);
    // top-level order must be exactly the top-level ids
    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { ids: [parent.id, other.id, a.id] } })).status, 400);
    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { parentId: parent.id, ids: [a.id] } })).status, 400);
    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { parentId: a.id, ids: [] } })).status, 400);
    assert.equal((await r('/api/sections/order', { method: 'PUT', body: { ids: [other.id, parent.id] } })).status, 200);
    assert.deepEqual(names((await r('/api/sections')).json), ['Other top', 'Sports', 'UK', 'Basketball']);
});

test('config round-trip with children; ids kept; dryRun writes nothing; bad nesting is 400', async t => {
    const { r, parent, a } = await nestedFixture(t);
    const cfg = (await r('/api/sections/config')).json;
    assert.equal(cfg.sections.length, 1);
    assert.deepEqual(names(cfg.sections[0].children), ['Basketball', 'UK']);
    assert.equal(cfg.sections[0].children[0].children, undefined);

    const before = JSON.stringify((await r('/api/sections')).json);
    const dry = (await r('/api/sections/config?dryRun=true', { method: 'PUT', body: cfg })).json;
    assert.equal(dry.dryRun, true);
    assert.equal(dry.sections[0].children.length, 2);
    assert.equal(dry.sections[0].channelCount, 2 + 3 + 2); // parent combined
    assert.equal(dry.sections[0].children[1].channelCount, 2);
    assert.equal(JSON.stringify((await r('/api/sections')).json), before);

    // Re-import with children swapped and a new child
    cfg.sections[0].children.reverse();
    cfg.sections[0].children.push({ name: 'Extra', rules: [rule('MOVIES', { exclude: false })], items: [] });
    const imp = await r('/api/sections/config', { method: 'PUT', body: cfg });
    assert.equal(imp.status, 200);
    assert.equal(imp.json.sections[0].id, parent.id);
    const list = (await r('/api/sections')).json;
    assert.deepEqual(names(list), ['Sports', 'UK', 'Basketball', 'Extra']);
    assert.equal(list.find(x => x.name === 'Basketball').id, a.id);
    assert.deepEqual((await r('/api/sections/config')).json, cfg);

    // A child carrying children, or children of the wrong type -> 400, nothing changes
    const snap = JSON.stringify((await r('/api/sections')).json);
    const deep = JSON.parse(JSON.stringify(cfg));
    deep.sections[0].children[0].children = [{ name: 'Nope' }];
    assert.equal((await r('/api/sections/config', { method: 'PUT', body: deep })).status, 400);
    const dup = JSON.parse(JSON.stringify(cfg));
    dup.sections.push({ name: 'uk' });
    assert.equal((await r('/api/sections/config', { method: 'PUT', body: dup })).status, 400);
    const wrong = JSON.parse(JSON.stringify(cfg));
    wrong.sections[0].children = 'x';
    assert.equal((await r('/api/sections/config', { method: 'PUT', body: wrong })).status, 400);
    assert.equal(JSON.stringify((await r('/api/sections')).json), snap);

    // Promoting a former child to top level via import
    cfg.sections.push(cfg.sections[0].children.shift());
    await r('/api/sections/config', { method: 'PUT', body: cfg });
    assert.equal((await r('/api/sections')).json.find(x => x.name === 'UK').parentId, null);
});

test('the reserved name "Favorites" is an ordinary section name for the API (unique case-insensitively)', async t => {
    const r = await setup(t);
    const fav = await post(r, { name: 'Favorites' });
    assert.equal(fav.status, 201);
    assert.equal((await post(r, { name: 'favorites' })).status, 400);
    assert.equal((await post(r, { name: 'Phoenix Suns', parentId: fav.json.id })).status, 201);
});
