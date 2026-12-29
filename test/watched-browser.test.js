const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { once } = require('node:events');
const express = require('express');

test('Movie and episode controls stay separate, filter locally, show per-season totals and never play on toggle', {
    skip: process.env.NODECAST_BROWSER_TESTS !== '1', timeout: 35000
}, async t => {
    const folder = path.join(__dirname, '..', 'public');
    const source = fs.readFileSync(path.join(folder, 'index.html'), 'utf8');
    const html = source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, script =>
        /src="\/js\/(icons|api|components\/Watched|pages\/(HomePage|SeriesPage|WatchPage|MoviesPage))\.js/.test(script) ? script : '')
        .replace(/<link[^>]+>/gi,link=>link.includes('css/main.css') ? link : '');
    const site = express();
    site.use(express.json());
    let rows = [
        { source_id: 4, item_type:'episode',item_id:'13' },
        { source_id: 7, item_type:'movie',item_id:'13' }
    ], reads = 0, writes = 0, reject = false;
    site.get('/', (req, res) => res.type('html').send(html));
    site.use(express.static(folder));
    site.get('/api/history/watched', (req, res) => { reads++; res.json(rows); });
    site.post('/api/history/watched', (req, res) => {
        writes++;
        if (reject) return res.status(503).json({ error:'Test failure' });
        const { sourceId, type, id, watched } = req.body;
        rows = rows.filter(r => r.source_id !== Number(sourceId) || r.item_type !== type || r.item_id !== String(id));
        if (watched) rows.push({source_id:Number(sourceId),item_type:type,item_id:String(id)});
        res.json({success:true, watched});
    });
    const server = site.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {server.closeAllConnections();server.close();});
    const { chromium } = require('playwright');
    const browser = await chromium.launch({executablePath:process.env.NODECAST_BROWSER_EXECUTABLE});
    t.after(()=>browser.close());
    const page = await browser.newPage({viewport:{width:1280,height:760}});
    page.setDefaultTimeout(3200);
    const errors = [];
    page.on('pageerror',e=>errors.push(e.message));
    const base = 'http://127.0.0.1:' + server.address().port;
    await page.route('**/*',route=>route.request().url().startsWith(base+'/') ? route.continue() : route.abort());
    await page.goto(base);
    await page.evaluate(async () => {
        window.starts = 0;
        window.showPage = id => {
            for (const p of document.querySelectorAll('.page')) p.classList.toggle('active',p.id === 'page-' + id);
        };
        showPage('movies');
        const app = { pages:{}, catalogRevision:0 };
        API.favorites.getAll = async () => [];
        window.movies = new MoviesPage(app);
        movies.sources = [{id:4},{id:7}];
        movies.playMovie = () => window.starts++;
        movies.movies = [4,7].map(sourceId=>({sourceId,stream_id:13,name:'Movie '+sourceId,stream_icon:'/img/placeholder.png'}));
        movies.movies.push({sourceId:4,stream_id:22,name:'The Long Road'});
        await movies.show();
        movies.filterAndRender();
        API.proxy.xtream.seriesInfo = async () => ({episodes:{1:[
            {id:13,episode_num:1,title:'The Invitation'},{id:14,episode_num:2,title:'The Crossing'}
        ],2:[{id:15,episode_num:1,title:'The Return'}]}});
        window.series = new SeriesPage(app);
        series.playEpisode = () => window.starts++;
    });
    assert.equal(reads,1,'Load once per view, not per poster');
    const first = page.locator('.movie-card[data-source-id="4"][data-movie-id="13"] .watched-toggle');
    const second = page.locator('.movie-card[data-source-id="7"] .watched-toggle');
    assert.equal(await first.getAttribute('aria-pressed'),'false');
    assert.equal(await second.getAttribute('aria-pressed'),'true');
    assert.equal(await first.locator('svg').evaluate(el=>getComputedStyle(el).opacity),'0');
    assert.equal(await second.locator('svg').evaluate(el=>getComputedStyle(el).opacity),'1');
    if (process.env.NODECAST_SCREENSHOTS) {
        await page.screenshot({path:path.join(process.env.NODECAST_SCREENSHOTS,'watched-movies.png'),clip:{x:0,y:65,width:1280,height:455}});
    }
    await first.click();
    await first.locator('xpath=self::*[@aria-pressed="true"]').waitFor();
    const filter = page.locator('#movies-watch-filter');
    await filter.selectOption('watched');
    assert.equal(await page.locator('.movie-card').count(),2);
    await first.click();
    await first.waitFor({state:'detached'});
    assert.equal(await page.locator('.movie-card').count(),1);
    await filter.selectOption('unwatched');
    assert.equal(await page.locator('.movie-card').count(),2);
    assert.equal(reads,1);
    assert.equal(writes,2);
    for (const width of [1280,390]) {
        await page.setViewportSize({width,height:765});
        const box = await first.boundingBox();
        assert.ok(box && box.x >= 0 && box.x + box.width <= width);
        assert.equal(await first.evaluate(el=>{
            const a=el.getBoundingClientRect(),b=el.parentNode.querySelector('.favorite-btn').getBoundingClientRect();
            return a.right <= b.left;
        }),true);
        assert.equal(await filter.evaluate(el=>el.getBoundingClientRect().right<=innerWidth),true);
    }
    await page.evaluate(async () => {
        showPage('series');
        await series.showSeriesDetails({sourceId:4,series_id:2,name:'The Journey'});
    });
    const episode = page.locator('.episode-item[data-episode-id="14"] .watched-toggle');
    const tally = page.locator('#series-seasons .watched-count').first();
    assert.match(await tally.textContent(),/1\s*\/\s*2/);
    assert.equal(await episode.getAttribute('aria-pressed'),'false');
    if (process.env.NODECAST_SCREENSHOTS) {
        await page.locator('#series-details').screenshot({path:path.join(process.env.NODECAST_SCREENSHOTS,'watched-episodes.png')});
    }
    reject = true;
    await episode.click();
    await page.getByRole('status').filter({hasText:/save/i}).waitFor();
    assert.equal(await episode.getAttribute('aria-pressed'),'false');
    reject = false;
    await episode.press('Enter');
    await page.locator('.episode-item[data-episode-id="14"] [aria-pressed="true"]').waitFor();
    assert.match(await tally.textContent(),/2\s*\/\s*2/);
    assert.equal(await page.evaluate(()=>window.starts),0);
    await page.evaluate(async () => {
        showPage('watch');
        const watch = Object.create(WatchPage.prototype);
        Object.assign(watch,{ content:{sourceId:4},currentSeason:1,currentEpisode:2,
            seasonsContainer:document.querySelector('#watch-seasons'), seriesInfo:series.currentSeriesInfo });
        watch.playEpisodeFromList = () => window.starts++;
        watch.renderEpisodes();
    });
    await page.waitForFunction(()=>document.querySelectorAll('#watch-seasons .watched-toggle[aria-pressed=true]').length===2);
    assert.equal(await page.evaluate(()=>window.starts),0);
    assert.deepEqual(errors,[]);
});
