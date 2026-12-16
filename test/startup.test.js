const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-startup-'));
process.env.NODECAST_DATA_DIR = dir;
const { sources, settings } = require('../server/db');
const { getDb, favorites } = require('../server/db/sqlite');
const sync = require('../server/services/syncService');
const db = getDb();
test.after(() => {
    sync.stopSyncTimer();
    db.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    fs.rmSync(dir, { recursive: true, force: true });
});

test('restart uses fresh cached channels, honors the remaining interval and still allows manual sync', async t => {
    const hour = 3600000;
    const last = Date.now() - hour / 2;
    const imported = [];
    t.mock.method(sync, 'syncSource', async id => { imported.push(id); });
    const configured = Array.from({ length: 6 }, (_, i) => ({
        id: i + 1, type: 'xtream', enabled: true, updated_at: new Date(last - 1).toISOString()
    }));
    const [fresh, stale, missing, failed, edited, disabled] = configured;
    edited.updated_at = new Date().toISOString();
    disabled.enabled = false;
    t.mock.method(sources, 'getAll', async () => configured);
    for (const { id } of configured) {
        if (id !== missing.id) await sync.saveStreams(id, 'live', [{ stream_id: 7, name: 'Station' }]);
        db.prepare('INSERT INTO sync_status(source_id,type,last_sync,status) VALUES (?,?,?,?)')
            .run(id, 'all', id === stale.id ? last - hour : last, id === failed.id ? 'error' : 'success');
    }
    const delay = await sync.syncDueSources(hour);
    assert.deepEqual(imported, [stale.id, missing.id, failed.id, edited.id]);
    assert.ok(delay <= hour / 2 && delay > hour / 2 - 30000);
    imported.length = 0;
    await settings.update({ epgRefreshInterval: '0' });
    await sync.startSyncTimer();
    assert.equal(sync._syncTimer, null);
    assert.deepEqual(imported, []);
    await sync.syncAll();
    assert.deepEqual(imported, [fresh.id, stale.id, missing.id, failed.id, edited.id]);
});

test('compact playlists preserve M3U playback and favorites respect ownership, visibility and source state', async t => {
    const source = await sources.create({ type: 'm3u', zapBeforeStreaming: true, zapDelay: 0 });
    const other = await sources.create({ type: 'xtream' });
    await sources.toggleEnabled(other.id);
    const stream = { stream_id: 'a_7', name: 'Station', tvgId: 'EPG', stream_url: 'http://example.invalid/test',
        program: '202', category_id: 'News', providerData: 'unneeded' };
    const channels = Array.from({ length: 60 }, (_, i) => ({ ...stream, stream_id: String(i) }));
    await sync.saveStreams(source.id, 'live', [stream, ...channels]);
    await sync.saveStreams(other.id, 'live', [stream]);
    db.prepare("UPDATE playlist_items SET is_hidden=1 WHERE source_id=? AND item_id='0'").run(source.id);
    favorites.add(1, source.id, `m3u_${source.id}_a_7`);
    favorites.add(1, source.id, '0');
    favorites.add(1, other.id, 'a_7');
    favorites.add(2, source.id, '1');

    const app = express();
    app.use((req, res, next) => { req.user = { id: 1 }; next(); });
    app.use(require('../server/routes/channels'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const response = await fetch(base + '/live?sourceId=' + source.id, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(response.headers.get('content-encoding'), 'gzip');
    const live = await response.json();
    assert.equal(live.length, 60);
    const [station] = live.filter(s => s.streamId === 'a_7');
    assert.equal(station.url, stream.stream_url);
    assert.equal(station.program, '202');
    assert.equal(station.tvgId, 'EPG');
    assert.equal(station.providerData, undefined);
    const saved = await (await fetch(base + '/favorites')).json();
    assert.deepEqual(saved, [{ stream: station, source: { type: 'm3u', id: source.id, zapBeforeStreaming: true, zapDelay: 0 } }]);
});

test('compare channel and guide payloads on a synthetic catalog',
    { skip: process.env.NODECAST_STARTUP_BENCHMARK !== '1' }, async t => {
        const source = await sources.create({ type: 'xtream' });
        const channels = Array.from({ length: 50000 }, (_, i) => ({
            stream_id: i + 1, name: `Station ${i}`, category_id: String(i % 100),
            stream_icon: `https://example.invalid/${i}.png`, epg_channel_id: `station-${i}`
        }));
        await sync.saveStreams(source.id, 'live', channels);
        const insert = db.prepare('INSERT INTO epg_programs(source_id,channel_id,start_time,end_time,title) VALUES (?,?,?,?,?)');
        const now = Date.now();
        db.transaction(() => {
            for (let i = 0; i < 1000; i++) {
                for (let h = -24; h < 24; h++) {
                    const start = now + (h - 0.5) * 3600000;
                    insert.run(source.id, `station-${i}`, start, start + 3600000, `Show ${i} / ${h}`);
                }
            }
        })();
        const app = express();
        app.use('/channels', require('../server/routes/channels'));
        app.use('/proxy', require('../server/routes/proxy'));
        const server = app.listen(0, '127.0.0.1');
        await new Promise(resolve => server.once('listening', resolve));
        t.after(() => { server.close(); server.closeAllConnections(); });
        async function measure(route) {
            const response = await fetch('http://127.0.0.1:' + server.address().port + route,
                { headers: { 'Accept-Encoding': 'gzip' } });
            assert.equal(response.status, 200);
            const data = await response.json();
            const count = (data.programmes || data).length;
            t.diagnostic(`${route}: ${count} rows, ${response.headers.get('content-length')} bytes (${response.headers.get('content-encoding') || 'identity'})`);
            return count;
        }
        assert.equal(await measure(`/proxy/xtream/${source.id}/live_streams`), channels.length);
        assert.equal(await measure(`/channels/live?sourceId=${source.id}`), channels.length);
        assert.equal(await measure(`/proxy/epg/${source.id}`), 48000);
        assert.equal(await measure(`/proxy/epg/${source.id}?view=now`), 1000);
    });
