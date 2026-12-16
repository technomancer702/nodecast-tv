const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

// Set NODECAST_CATALOG_BENCHMARK=1 for a larger before/after comparison.
test('catalog indexes preserve recent and hidden results on an existing database', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-catalog-'));
    process.env.NODECAST_DATA_DIR = dir;
    const { getDb, initSchema } = require('../server/db/sqlite');
    const db = getDb();
    assert.equal(db.name, path.join(dir, 'content.db'));
    const app = express();
    app.use('/channels', require('../server/routes/channels'));
    const server = app.listen(0, '127.0.0.1');
    t.after(() => {
        server.close();
        server.closeAllConnections();
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    });
    await new Promise(resolve => server.once('listening', resolve));
    const benchmark = process.env.NODECAST_CATALOG_BENCHMARK === '1';
    const movies = benchmark ? 50000 : 100;
    const series = benchmark ? 15000 : 50;

    // Start from the previous schema, then run the normal upgrade over populated tables.
    db.exec('DROP INDEX idx_recent_items; DROP INDEX idx_hidden_items; DROP INDEX idx_hidden_categories;');
    for (const [type, count] of [['movie', movies], ['series', series]]) {
        db.prepare(`
            WITH RECURSIVE cats(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM cats WHERE n<199)
            INSERT INTO categories(id, source_id, category_id, type, name, is_hidden)
            SELECT @type || ':' || n, 1, n, @type, 'Category ' || n, n % 7 = 0 FROM cats
        `).run({ type });
        db.prepare(`
            WITH RECURSIVE items(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM items WHERE n<@count)
            INSERT INTO playlist_items(id, source_id, item_id, type, name, category_id, added_at, is_hidden, data)
            SELECT @type || ':' || n, 1, n, @type, 'Item ' || n, n % 200, 1700000000+n, n % 11 = 0, '{}'
            FROM items
        `).run({ type, count });
    }

    async function get(endpoint) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/channels/${endpoint}`);
        assert.equal(response.status, 200);
        return response.json();
    }
    async function snapshot(label) {
        const start = performance.now();
        const movie = await get('recent?type=movie');
        const series = await get('recent?type=series');
        if (benchmark) t.diagnostic(`${label} combined recent requests took ${(performance.now() - start).toFixed(1)} ms`);
        const hidden = await get('hidden');
        // Hidden entries have no specified ordering.
        return { movie, series, hidden: hidden.map(row => JSON.stringify(row)).sort() };
    }
    // Warm the HTTP client before taking either measurement.
    assert.deepEqual(await get('hidden?sourceId=2'), []);
    const before = await snapshot('Before');
    initSchema();
    initSchema(); // Subsequent app launches must also be safe.
    const after = await snapshot('After');
    assert.deepEqual(after, before);
    assert.ok(after.hidden.length > 0);
    for (const list of [after.movie, after.series]) {
        assert.equal(list.length, 12);
        assert.ok(list.every(item => !item.is_hidden && Number(item.category_id) % 7 !== 0));
        assert.ok(list.every((item, i) => !i || item.added_at < list[i - 1].added_at));
    }
});
