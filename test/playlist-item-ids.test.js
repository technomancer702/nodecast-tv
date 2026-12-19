const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Regression tests for issue #172: Xtream hands out live, movie and series ids
// from independent ranges, so items and categories must be keyed by type too.

const sqliteFile = path.join(__dirname, '..', 'server/db/sqlite.js');
const syncFile = path.join(__dirname, '..', 'server/services/syncService.js');

function openDb(dir) {
    const sqliteModule = { exports: {} };
    vm.runInNewContext(fs.readFileSync(sqliteFile, 'utf8'), { module: sqliteModule,
        require: createRequire(sqliteFile), __dirname: path.dirname(sqliteFile),
        process: { env: { NODECAST_DATA_DIR: dir } }, console: { log() {} } }, { filename: sqliteFile });
    return sqliteModule.exports.getDb();
}

function loadSync(db) {
    const syncModule = { exports: {} }, realRequire = createRequire(syncFile);
    vm.runInNewContext(fs.readFileSync(syncFile, 'utf8'), { module: syncModule, URL, process, setImmediate,
        console: { log() {}, warn() {} }, require(id) {
            if (id === '../db/sqlite') return { getDb: () => db };
            if (id === '../db') return { sources: {}, settings: {} };
            if (id === './xtreamApi' || id === './m3uParser' || id === './epgParser') return {};
            return realRequire(id);
        } }, { filename: syncFile });
    return syncModule.exports;
}

// Opens databases in a temp dir and closes them all before removing it
// (Windows cannot delete an open SQLite file).
function workspace(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-ids-test-'));
    const opened = [];
    t.after(() => {
        for (const db of opened) if (db.open) db.close();
        assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
        fs.rmSync(dir, { recursive: true, force: true });
    });
    return { open: () => { const db = openDb(dir); opened.push(db); return db; } };
}

const items = db => db.prepare(
    "SELECT id, item_id, type, name, category_id, is_hidden FROM playlist_items WHERE type != 'epg_channel' ORDER BY type, item_id"
).all();
const categories = db => db.prepare('SELECT id, category_id, type, name, is_hidden FROM categories ORDER BY type, category_id').all();

test('Xtream live, movie and series items with the same provider id are stored separately', async t => {
    const db = workspace(t).open();
    const sync = loadSync(db);

    await sync.saveStreams(1, 'live', [{ stream_id: 5, name: 'Live Five', category_id: '1' }]);
    await sync.saveStreams(1, 'movie', [{ stream_id: 5, name: 'Movie Five', category_id: '1', container_extension: 'mkv' }]);
    await sync.saveStreams(1, 'series', [{ series_id: 5, name: 'Series Five', category_id: '1', cover: 'c.jpg' }]);

    assert.deepEqual(items(db).map(i => [i.type, i.item_id, i.name]), [
        ['live', '5', 'Live Five'],
        ['movie', '5', 'Movie Five'],
        ['series', '5', 'Series Five']
    ]);

    // A second sync of one type neither duplicates nor purges the other types.
    await sync.saveStreams(1, 'live', [{ stream_id: 5, name: 'Live Five HD', category_id: '1' }]);
    assert.deepEqual(items(db).map(i => [i.type, i.item_id, i.name]), [
        ['live', '5', 'Live Five HD'],
        ['movie', '5', 'Movie Five'],
        ['series', '5', 'Series Five']
    ]);

    // The same provider id on another source stays separate as well.
    await sync.saveStreams(2, 'movie', [{ stream_id: 5, name: 'Other Movie', category_id: '1' }]);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM playlist_items WHERE item_id = '5'").get().n, 4);
});

test('Xtream categories with the same provider id are stored separately per type', async t => {
    const db = workspace(t).open();
    const sync = loadSync(db);

    await sync.saveCategories(1, 'live', [{ category_id: 1, category_name: 'News' }]);
    await sync.saveCategories(1, 'movie', [{ category_id: 1, category_name: 'Action' }]);
    await sync.saveCategories(1, 'series', [{ category_id: 1, category_name: 'Drama' }]);

    assert.deepEqual(categories(db).map(c => [c.type, c.category_id, c.name]), [
        ['live', '1', 'News'],
        ['movie', '1', 'Action'],
        ['series', '1', 'Drama']
    ]);
});

test('existing databases move to type-scoped ids once, keeping hidden flags, and the next sync reuses the rows', async t => {
    const ws = workspace(t);
    const legacy = ws.open();
    // Rows as written before the fix: `sourceId:itemId` and `sourceId:categoryId`.
    const insertItem = legacy.prepare('INSERT INTO playlist_items (id, source_id, item_id, type, name, category_id, is_hidden) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insertItem.run('1:5', 1, '5', 'live', 'Live Five', '1', 1);
    insertItem.run('1:7', 1, '7', 'movie', 'Movie Seven', '1', 0);
    insertItem.run('2:9', 2, '9', 'series', 'Series Nine', '3', 0);
    insertItem.run('1:epg_channel:5', 1, '5', 'epg_channel', 'Guide Five', null, 0);
    const insertCat = legacy.prepare('INSERT INTO categories (id, source_id, category_id, type, name, is_hidden) VALUES (?, ?, ?, ?, ?, ?)');
    insertCat.run('1:1', 1, '1', 'live', 'News', 1);
    insertCat.run('1:Sports HD', 1, 'Sports HD', 'live', 'Sports HD', 0);
    legacy.close();

    const db = ws.open();
    assert.deepEqual(items(db).map(i => [i.id, i.is_hidden]), [
        ['1:live:5', 1],
        ['1:movie:7', 0],
        ['2:series:9', 0]
    ]);
    assert.equal(db.prepare("SELECT id FROM playlist_items WHERE type = 'epg_channel'").get().id, '1:epg_channel:5');
    assert.deepEqual(categories(db).map(c => [c.id, c.is_hidden]), [
        ['1:live:1', 1],
        ['1:live:Sports HD', 0]
    ]);

    // The next sync updates the migrated rows in place instead of adding duplicates.
    const sync = loadSync(db);
    await sync.saveStreams(1, 'live', [{ stream_id: 5, name: 'Live Five HD', category_id: '1' }]);
    await sync.saveCategories(1, 'live', [{ category_id: 1, category_name: 'News 24' }]);
    assert.deepEqual(db.prepare("SELECT id, name, is_hidden FROM playlist_items WHERE type = 'live'").all(),
        [{ id: '1:live:5', name: 'Live Five HD', is_hidden: 1 }]);
    assert.deepEqual(db.prepare("SELECT id, name, is_hidden FROM categories WHERE category_id = '1'").all(),
        [{ id: '1:live:1', name: 'News 24', is_hidden: 1 }]);
});

test('opening an already migrated database changes nothing', async t => {
    const ws = workspace(t);
    const first = ws.open();
    const sync = loadSync(first);
    await sync.saveStreams(1, 'movie', [{ stream_id: 8, name: 'Movie Eight', category_id: '2' }]);
    await sync.saveCategories(1, 'movie', [{ category_id: 2, category_name: 'Comedy' }]);
    const before = { items: items(first), categories: categories(first) };
    first.close();

    const db = ws.open();
    assert.deepEqual({ items: items(db), categories: categories(db) }, before);
    assert.equal(before.items[0].id, '1:movie:8');
    assert.equal(before.categories[0].id, '1:movie:2');
});
