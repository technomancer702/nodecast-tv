const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const browserTest = { skip: process.env.NODECAST_BROWSER_TESTS !== '1', timeout: 60000 };
const assets = path.join(__dirname, '../public');

async function openPage(t, markup, ...components) {
    const browser = await require('playwright').chromium.launch({
        executablePath: process.env.NODECAST_BROWSER_EXECUTABLE || undefined
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    t.after(() => assert.deepEqual(errors, []));
    await page.setContent(markup);
    for (const name of components) {
        await page.addScriptTag({ path: path.join(assets, 'js/components', name + '.js') });
    }
    return page;
}

test('a large guide refreshes in place and switches between full and live data', browserTest, async t => {
    const page = await openPage(t, `<button id="guide-prev"></button><button id="guide-next"></button>
        <div id="guide-date"></div><select id="epg-group-select"></select>
        <input id="epg-search"><div id="epg-grid"></div>`, 'EpgGuide');
    await page.addStyleTag({ path: path.join(assets, 'css/main.css') });
    await page.clock.install({ time: new Date('2026-01-01T12:09:00Z') });
    await page.clock.pauseAt(new Date('2026-01-01T12:10:00Z'));
    await page.evaluate(async () => {
        window.Icons = { favorite: '*', favoriteOutline: '+' };
        // Match the large provider in #145. Build the fixture in Chromium to avoid
        // transferring hundreds of thousands of records across the test protocol.
        const channels = Array.from({ length: 111000 }, (_, i) => ({ id: 'epg' + i, name: 'Station ' + i }));
        window.app = { currentPage: 'guide', channelList: {
            channels: channels.map(({ id, name }, i) => ({
                id: 'xtream_1_' + i, sourceId: 1, tvgId: id, name, groupTitle: 'Group ' + i % 100
            })),
            isHidden: () => false, updateVisibleEpgInfo() {}
        } };
        let version = 0;
        window.API = {
            sources: { getAll: async () => [{ id: 1, enabled: true, type: 'xtream' }] },
            favorites: { getAll: async () => [] },
            async request(method, route) {
                const size = route.endsWith('?view=now') ? channels.length : 461000;
                const title = 'Revision ' + ++version;
                const now = Date.now();
                const programmes = Array.from({ length: size }, (_, i) => {
                    const start = now - 60000 + Math.floor(i / channels.length) * 3600000;
                    return { channelId: channels[i % channels.length].id, title, start, stop: start + 3600000 };
                });
                return { channels, programmes };
            }
        };
        app.epgGuide = new EpgGuide();
        await app.epgGuide.loadEpg();
    });
    const snapshot = () => page.evaluate(() => {
        const guide = app.epgGuide;
        let count = 0;
        for (const list of guide.programmesByChannel.values()) count += list.length;
        return [count, guide.filteredChannels.length, guide.getCurrentProgram('epg110999')?.title];
    });
    assert.deepEqual(await snapshot(), [461000, 111000, 'Revision 1']);
    const position = () => page.evaluate(() => {
        const { scrollTop, scrollLeft } = app.epgGuide.scrollContainer;
        return [scrollTop, scrollLeft];
    });
    await page.evaluate(() => app.epgGuide.scrollContainer.scrollTo(520, 12000));
    assert.deepEqual(await position(), [12000, 520]);
    await page.clock.fastForward(300001);
    assert.deepEqual(await snapshot(), [461000, 111000, 'Revision 2']);
    assert.deepEqual(await position(), [12000, 520]);
    assert.match(await page.locator('.epg-channel-row[data-index="200"]').textContent(), /Revision 2/);
    await page.evaluate(() => { app.currentPage = 'live'; });
    await page.clock.fastForward(300001);
    assert.deepEqual(await snapshot(), [111000, 111000, 'Revision 3']);
    await page.evaluate(async () => { app.currentPage = 'guide'; await app.epgGuide.loadEpg(); });
    assert.deepEqual(await snapshot(), [461000, 111000, 'Revision 4']);
});

test('Stop cancels a favorite waiting for settings or a stream URL and allows a later selection', browserTest, async t => {
    const page = await openPage(t, `<video id="video-player"></video><button id="btn-stop"></button>
        <div id="player-overlay"></div><div id="now-playing"></div>`, 'VideoPlayer', 'ChannelList');
    const events = await page.evaluate(async () => {
        const calls = [];
        let settingsReady, urlRequested, urlReady, holdUrl = false;
        const settings = new Promise(resolve => { settingsReady = resolve; });
        const requested = new Promise(resolve => { urlRequested = resolve; });
        const url = new Promise(resolve => { urlReady = resolve; });
        VideoPlayer.prototype.loadSettingsFromServer = () => settings;
        VideoPlayer.prototype.init = () => {};
        const player = new VideoPlayer();
        player.captionTracks = { reset() {} };
        player.play = channel => calls.push('play ' + channel.id);
        window.app = { player };
        window.API = { proxy: { xtream: { getStreamUrl() {
            calls.push('request');
            if (!holdUrl) return { url: 'http://example.invalid/stream' };
            urlRequested();
            return url;
        } } } };
        const list = Object.assign(Object.create(ChannelList.prototype), {
            container: document.createElement('div'), channels: [], renderedChannels: []
        });
        const favorite = { id: 'xtream_1_7', sourceId: 1, sourceType: 'xtream', streamId: '7' };
        const select = () => list.selectChannel({ channelId: favorite.id }, favorite);
        const pendingSettings = select();
        document.getElementById('btn-stop').click();
        settingsReady();
        await pendingSettings;
        holdUrl = true;
        const pendingUrl = select();
        await requested;
        player.stop();
        urlReady({ url: 'http://example.invalid/stream' });
        await pendingUrl;
        await select();
        return calls;
    });
    assert.deepEqual(events, ['request', 'request', 'play xtream_1_7']);
});
