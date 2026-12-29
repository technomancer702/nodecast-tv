const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { createRequire } = require('node:module');

async function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-watched-'));
    const previous = process.env.NODECAST_DATA_DIR;
    process.env.NODECAST_DATA_DIR = dir;
    const dbPath = require.resolve('../server/db/sqlite');
    delete require.cache[dbPath];
    const db = require(dbPath).getDb();
    const filename = require.resolve('../server/routes/history');
    const local = createRequire(filename);
    const mod = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module: mod, console, require: name => name === '../auth' ? {
            requireAuth(req, res, next) {
                const id = Number(req.get('x-test-profile'));
                if (!id) return res.sendStatus(401);
                req.user = { id }; next();
            }
        } : local(name)
    }, { filename });
    const app = express();
    app.use(express.json());
    app.use('/api/history', mod.exports);
    const server = app.listen(0, '127.0.0.1');
    await once(server,'listening');
    t.after(() => {
        server.closeAllConnections();
        server.close();
        db.close();
        delete require.cache[dbPath];
        if (previous === undefined) delete process.env.NODECAST_DATA_DIR;
        else process.env.NODECAST_DATA_DIR = previous;
        assert.equal(path.dirname(dir), os.tmpdir());
        fs.rmSync(dir, { recursive: true, force: true });
    });
    const request = async (endpoint = '', body, user = 1, expected = 200, method = body ? 'POST' : 'GET') => {
        const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/history' + endpoint, {
            method, body: body && JSON.stringify(body),
            headers: { 'content-type': 'application/json', 'x-test-profile': String(user) }
        });
        assert.equal(res.status, expected, method + ' /history' + endpoint);
        if (res.ok) return res.json();
    };
    return { db, request, app, url: 'http://127.0.0.1:' + server.address().port };
}

const movie = { type:'movie', id:'13', sourceId:4 };
const ep = { ...movie, type:'episode' };
const progress = (key, pos) => ({...key, progress:pos, duration:100, data:{title:'Test fixture'}});
const key = row => [row.source_id, row.item_type, row.item_id].join(':');

test('watched markers are per profile, type and source, validate input and never create fake progress', async t => {
    const { request } = await fixture(t);
    await request('/watched', undefined, 0, 401);
    await request('/watched', { ...movie, watched:true }, 0, 401);
    for (const invalid of [{sourceId:0}, {type:'channel'}, {watched:'true'}, {id:{}}, {id:''}, {sourceId:[4]}]) {
        await request('/watched', { ...movie, watched:true, ...invalid }, 1, 400);
    }
    await request('/watched', { ...ep, watched:true, userId:2 });
    assert.deepEqual((await request('/watched')).map(key), ['4:episode:13']);
    assert.deepEqual(await request('/watched', undefined, 2), []);
    assert.deepEqual(await request(), []);
    await request('', progress(movie, 19));
    await request('', progress(ep, 35));
    await request('', progress({...movie, sourceId:7}, 29));
    const list = await request('?limit=12&continue=1');
    assert.deepEqual(list.map(key).sort(), ['4:movie:13','7:movie:13']);
    await request('/watched',{ ...ep, watched:false });
    assert.equal((await request('?continue=1')).find(r=>key(r)==='4:episode:13').progress, 35);
    assert.equal((await request()).length, 3);
    await request('/13',undefined,1,409,'DELETE');
    assert.equal((await request()).length, 3);
    await request('/13?sourceId=7&type=movie',undefined,1,200,'DELETE');
    assert.equal((await request()).length, 2);
});

test('recognizes legacy completions, keeps their original position and filters before applying the limit', async t => {
    const { db, request } = await fixture(t);
    const insert = db.prepare('INSERT INTO watch_history(id,user_id,source_id,item_type,item_id,progress,duration,updated_at,data) VALUES (?,1,4,?,?,?,?,?,?)');
    insert.run('1:13','movie','13',95,100,10,'{}');
    insert.run('1:29','episode','29',94,100,9,'{}');
    insert.run('1:30','episode','30',0,0,11,'{}');
    assert.deepEqual((await request('/watched')).map(key),['4:movie:13']);
    assert.deepEqual((await request('?limit=1&continue=1')).map(key),['4:episode:29']);
    await request('/watched',{...movie,watched:false});
    assert.deepEqual(await request('/watched'),[]);
    assert.equal(db.prepare("SELECT progress FROM watch_history WHERE id='1:13'").get().progress,95);
    await request('',progress(movie,15));
    assert.deepEqual(await request('/watched'),[]);
    await request('',progress(movie,95));
    assert.deepEqual((await request('/watched')).map(key),['4:movie:13']);
    await request('',progress(movie,2));
    assert.deepEqual((await request('/watched')).map(key),['4:movie:13']);
    assert.equal((await request()).length,3);
    await request('',progress(ep,94));
    assert.deepEqual((await request('/watched')).map(key),['4:movie:13']);
    await request('',progress(ep,100));
    assert.deepEqual((await request('/watched')).map(key).sort(),['4:episode:13','4:movie:13']);
    assert.equal((await request('/watched')).some(r=>'data' in r || 'title' in r), false);
});

test('ending a short video commits the last position even if the element is already paused', async () => {
    const saved = [], window = { API: {request: async (method, url, data) => { saved.push(data); }} };
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/pages/WatchPage.js'), 'utf8'), { window, console });
    const watch = Object.create(window.WatchPage.prototype);
    Object.assign(watch, {
        content: {...ep, type:'series'}, video: {src:'fixture', paused:true, ended:true, currentTime:7},
        getPlaybackDuration: () => 7, getCurrentPlaybackTime: () => 7
    });
    watch.onEnded();
    assert.equal(saved.length,1);
    assert.equal(saved[0].type,'episode');
    assert.equal(saved[0].progress,7);
    assert.equal(saved[0].duration,7);
    watch.video.ended = false;
    watch.video.paused = false;
    watch.pendingSeekProgress = 7;
    await watch.saveProgress();
    assert.equal(saved.length,1, 'An unplayed seek target must not count as watched');
});

test('Continue Watching passes the exact item for collisions between two sources or types', () => {
    const entries = [{ ...movie, item_id:'13' }, { ...ep, item_id:'13' }, { ...movie, sourceId:7, item_id:'13' }];
    const clicks = [], selected = [];
    const container = { classList:{remove(){}},querySelectorAll:()=>entries.map(() => ({
        dataset:{id:'13'}, addEventListener(event, callback) {clicks.push(callback);}
    })) };
    const window = {};
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/pages/HomePage.js'),'utf8'), {
        window, document: { getElementById:()=>container }
    });
    const home = Object.create(window.HomePage.prototype);
    Object.assign(home,{ createCard:()=>'', updateScrollArrows(){}, playItem(item,resume){selected.push([item,resume]);} });
    home.renderHistory(entries);
    clicks.forEach(fn=>fn());
    assert.deepEqual(selected,entries.map(item=>[item,true]));
});

test('legacy source IDs from valid snapshots resume exactly one record and never guess an unknown source', async t => {
    const {db, request} = await fixture(t);
    const insert = db.prepare('INSERT INTO watch_history(id,user_id,source_id,item_type,item_id,progress,duration,updated_at,data) VALUES (?,1,NULL,?,?,?,?,?,?)');
    insert.run('1:13','movie','13',40,100,1,JSON.stringify({sourceId:'4'}));
    insert.run('1:14','episode','14',96,100,2,JSON.stringify({sourceId:4}));
    insert.run('1:15','movie','15',99,100,3,JSON.stringify({sourceId:'4abc'}));
    insert.run('1:16','movie','16',98,100,4,JSON.stringify({}));
    assert.deepEqual((await request('/watched')).map(key),['4:episode:14']);
    await request('/watched',{...movie,watched:true});
    assert.equal((await request('?continue=1')).length,0);
    await request('/watched',{...movie,watched:false});
    await request('',progress(movie,52));
    const list=await request('?continue=1');
    assert.equal(list.length,1);
    assert.equal(list[0].id,'1:13');
    assert.equal(list[0].progress,52);
    assert.equal((await request()).length,4);
    await request('',progress({...movie,sourceId:7},34));
    assert.equal((await request()).length,5);
    await request('/14?sourceId=4&type=episode', undefined,1,200,'DELETE');
    assert.equal((await request()).length,4);
});

test('a completion or manual click during an initial read preserves both the snapshot and the newer changes', async () => {
    let complete, click;
    const initial = new Promise(resolve=>{complete=resolve;});
    const window = {API:{request:(method,path,body) => method==='GET' ? initial : Promise.resolve({watched:body.watched})}};
    const document = {querySelectorAll:()=>[],createElement:()=>({
        dataset:{},setAttribute(){},addEventListener(name,fn){click=fn;}
    })};
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/components/Watched.js'),'utf8'), { window,document });
    const markers = window.Watched;
    markers.record(4,'movie',15);
    const loading = markers.load();
    await Promise.resolve();
    markers.record(4,'episode',12);
    markers.button(4,'movie',15,'Fixture');
    await click({stopPropagation(){}});
    complete([{source_id:4,item_type:'episode',item_id:13},{source_id:4,item_type:'movie',item_id:15}]);
    await loading;
    assert.equal(markers.has(4,'episode',12),true);
    assert.equal(markers.has(4,'episode',13),true);
    assert.equal(markers.has(4,'movie',15),false);
});

test('the previous player can update a new non-colliding item after rollback without creating a second row', async t => {
    const {db,request} = await fixture(t);
    await request('',progress(movie,30));
    db.prepare(`INSERT INTO watch_history(id,user_id,source_id,item_type,item_id,progress,duration,updated_at,data)
        VALUES ('1:13',1,4,'movie','13',55,100,15,'{}')
        ON CONFLICT(id) DO UPDATE SET progress=excluded.progress`).run();
    const list = await request();
    assert.equal(list.length,1);
    assert.equal(list[0].progress,55);
});

test('older clients that send the source only in data update the same item on every POST', async t => {
    const {request} = await fixture(t);
    const entry = {type:'movie',id:13,duration:100, data:{sourceId:4}};
    await request('',{...entry, progress:40});
    await request('',{...entry, progress:50});
    const list=await request();
    assert.equal(list.length,1);
    assert.equal(list[0].source_id,4);
    assert.equal(list[0].progress,50);
    await request('',{...entry,sourceId:7,progress:95});
    assert.deepEqual((await request('/watched')).map(key),['7:movie:13']);
    await request('',{...entry,progress:97});
    assert.deepEqual((await request('/watched')).map(key).sort(),['4:movie:13','7:movie:13']);
    assert.equal((await request()).length,2);
});

test('a completion already visible in this tab supersedes an older empty response from another tab',async () => {
    let complete;
    const loading = new Promise(resolve=>{complete=resolve;});
    const window = {API:{request:()=>loading}};
    vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/components/Watched.js'),'utf8'), {
        window, document:{querySelectorAll:()=>[]}
    });
    const markers = window.Watched;
    markers.record(4,'movie',91);
    const read = markers.load();
    await Promise.resolve();
    markers.record(4,'movie',91);
    complete([]);
    await read;
    assert.equal(markers.has(4,'movie',91),true);
});

test('A stale tab cannot read or write the new account history after a profile switch', {
    skip: process.env.NODECAST_BROWSER_TESTS !== '1', timeout: 35000
}, async t => {
    const { request, app, url } = await fixture(t);
    app.get('/player', (req, res) => res.type('html').send(
        '<script>window.app={currentUser:{id:' + Number(req.get('x-test-profile')) + '}}</script>' +
        '<script src="/api.js"></script>'));
    app.get('/api.js', (req, res) => res.sendFile(require.resolve('../public/js/api.js')));
    const { chromium } = require('playwright');
    const browser = await chromium.launch({ executablePath: process.env.NODECAST_BROWSER_EXECUTABLE });
    t.after(() => browser.close());
    const context = await browser.newContext();
    const signIn = id => context.setExtraHTTPHeaders({ 'x-test-profile': String(id) });
    await signIn(1);
    const oldTab = await context.newPage();
    const currentTab = await context.newPage();
    const fromTab = (tab, args) => tab.evaluate(args => window.API.request(...args), args);
    for (const args of [
        ['POST', '/history/watched', { ...movie, watched: true }],
        ['POST', '/history', progress(movie, 98)],
        ['GET', '/history/watched'],
        ['GET', '/history?continue=1']
    ]) {
        await signIn(1);
        await oldTab.goto(url + '/player');
        await signIn(2);
        await currentTab.goto(url + '/player');
        const response = oldTab.waitForResponse(r => r.url().startsWith(url + '/api/history'));
        const result = fromTab(oldTab, args).catch(() => null);
        assert.equal((await response).status(), 409);
        await oldTab.waitForFunction(() => window.app?.currentUser.id === 2);
        await result;
        assert.deepEqual(await fromTab(currentTab, ['GET', '/history/watched']), []);
        assert.deepEqual(await request('', undefined, 2), []);
    }
    await fromTab(currentTab, ['POST', '/history/watched', { ...ep, watched: true }]);
    assert.deepEqual((await request('/watched', undefined, 2)).map(key), ['4:episode:13']);
    assert.deepEqual(await request('/watched'), []);
});

test('A late progress response cannot undo a newer manual uncheck', async () => {
    let release, click;
    const delayed = new Promise(resolve => { release = resolve; });
    const window = { API: { request: (method, url, data) =>
        url === '/history' ? delayed : Promise.resolve({ watched: data.watched }) } };
    const document = {
        querySelectorAll: () => [],
        createElement: () => ({ dataset: {}, setAttribute() {}, addEventListener(name, fn) { click = fn; } })
    };
    for (const file of ['components/Watched.js', 'pages/WatchPage.js']) {
        vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/' + file), 'utf8'), { window, document, console });
    }
    const watch = Object.create(window.WatchPage.prototype);
    Object.assign(watch, {
        content: movie, video: { src: 'fixture', paused: false, readyState: 4 },
        getPlaybackDuration: () => 100, getCurrentPlaybackTime: () => 96
    });
    const save = watch.saveProgress();
    window.Watched.record(4, 'movie', 13);
    window.Watched.button(4, 'movie', 13, 'Fixture');
    await click({ stopPropagation() {} });
    release({ watched: true });
    await save;
    assert.equal(window.Watched.has(4, 'movie', 13), false);
});
