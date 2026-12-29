const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');
const express = require('express');

const runtime = path.resolve(__dirname, '..');

test('a transcoded HLS film can discover its alternate audio when automatic probing is off', async () => {
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(runtime, 'public/js/pages/WatchPage.js'), 'utf8'), { window });
    const watch = Object.create(window.WatchPage.prototype);
    const url = 'http://example.invalid/film.m3u8';
    const info = { audioTracks: [{ index: 0, language: 'por' }, { index: 1, language: 'eng' }] };
    let probes = 0;
    Object.assign(watch, {
        audioProbeOptions: { program: null }, inputIsHls: true, video: { readyState: 2 }, currentUrl: url,
        playbackGeneration: 1, getCaptionTracks: () => ({ setProbe() {} }),
        playbackProbe: { async read(input) { assert.equal(input, url); probes++; return info; } },
    });
    await watch.probeAudioOnDemand();
    assert.equal(probes, 0, 'Direct HLS can use the tracks announced by the manifest');
    watch.currentSessionId = 'transcoded-vod';
    await watch.probeAudioOnDemand();
    assert.equal(probes, 1, 'The transcoded session inspects the source when its own manifest only contains one audio track');
    assert.equal(watch.getAudioChoices().tracks.length, 2);
});

test('An unavailable second rendition falls back once at the same offset and respects cancellation', async () => {
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(runtime, 'public/js/pages/WatchPage.js'), 'utf8'), { window });
    const watch = Object.create(window.WatchPage.prototype);
    const calls = [];
    Object.assign(watch, {
        playbackGeneration: 1, containerExtension: 'mkv', resumeTime: 48,
        playbackSessions: { stop() {}, async create(url, options) {
            calls.push([options.dualAudio, options.seekOffset, options.audioTrack]);
            if (options.dualAudio) throw new Error('Missing alternate audio');
            return { sessionId: 'single', playlistUrl: '/one.m3u8' };
        } }
    });
    const options = { videoMode: 'copy', audioTrack: 1, dualAudio: true };
    const media = 'https://example.invalid/two.mkv';
    assert.equal(await watch.startTranscodeSession(media, options), '/one.m3u8');
    assert.deepEqual(calls, [[true, 48, 1], [false, 48, 1]]);
    assert.equal(watch.currentTranscodeOptions.dualAudio, false);
    let cancelled = 0;
    watch.playbackSessions.create = async () => {
        cancelled++;
        throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
    };
    assert.equal(await watch.startTranscodeSession(media, options), null);
    assert.equal(cancelled, 1);
});

function loadModule(relative, { directory, dependencies = {} }) {
    const filename = path.join(runtime, 'server', relative);
    const realRequire = createRequire(filename);
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
        module, Buffer, URL, AbortController, setTimeout, clearTimeout, setInterval, clearInterval,
        process: { cwd: () => directory, env: process.env },
        console: { log() {}, warn() {}, error() {} },
        require: id => Object.hasOwn(dependencies, id) ? dependencies[id] : realRequire(id),
    }, { filename });
    return module.exports;
}

for (const sameSession of [false, true]) test(sameSession
    ? 'Dual AAC MKV switches languages in place with captions and keeps English through a seek'
    : 'VOD exposes dual audio and plays the selected track without discarding position or captions', {
    skip: process.env.NODECAST_BROWSER_TESTS === '1' ? false : 'Browser tests enabled in CI',
    timeout: 60000,
}, async t => {
    const temp = fs.realpathSync(os.tmpdir());
    const directory = fs.mkdtempSync(path.join(temp, 'nodecast-audio-test-'));
    const previousLoopback = process.env.ALLOW_LOCAL_MEDIA_URLS;
    process.env.ALLOW_LOCAL_MEDIA_URLS = 'true';
    const service = loadModule('services/transcodeSession.js', { directory });
    const app = express();
    const requests = [];
    let server;
    t.after(async () => {
        for (const session of service.getAllSessions()) await service.removeSession(session.id);
        if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
        if (previousLoopback === undefined) delete process.env.ALLOW_LOCAL_MEDIA_URLS;
        else process.env.ALLOW_LOCAL_MEDIA_URLS = previousLoopback;
        assert.equal(path.dirname(path.resolve(directory)), temp);
        fs.rmSync(directory, { recursive: true, force: true });
    });

    const subtitlePath = path.join(directory, 'pt.srt');
    fs.writeFileSync(subtitlePath, '1\n00:00:00,500 --> 00:00:20,000\nLegenda de teste\n');
    const inputPath = path.join(directory, 'film.mkv');
    const chapters = path.join(directory, 'chapters.ffmeta');
    fs.writeFileSync(chapters, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=13000\ntitle=Opening\n');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=160x90:r=10',
        '-f', 'lavfi', '-i', 'sine=frequency=400:sample_rate=48000',
        '-f', 'lavfi', '-i', 'sine=frequency=800:sample_rate=48000',
        '-i', subtitlePath, '-f', 'ffmetadata', '-i', chapters, '-map_chapters', '4', '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:s:0', '-map', '3:s:0',
        '-t', '22', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-g', sameSession ? '20' : '100',
        '-c:a', 'aac', '-ac', '2', '-c:s', 'srt',
        '-metadata:s:a:0', 'language=por', '-metadata:s:a:0', 'title=Brazilian',
        '-metadata:s:a:1', 'language=eng', '-metadata:s:a:1', 'title=Stereo',
        '-metadata:s:s:0', 'language=por', '-metadata:s:s:0', 'title=Brazilian',
        '-metadata:s:s:1', 'language=por', '-metadata:s:s:1', 'title=European', inputPath], { timeout: 20000 });

    const settings = { autoTranscode: true, hwEncoder: 'software' };
    const fakeDb = { settings: { get: async () => settings }, getUserAgent: () => 'NodeCast audio test' };
    app.locals.ffprobePath = 'ffprobe';
    app.locals.ffmpegPath = 'ffmpeg';
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: req.get('X-Test-Owner') === '2' ? 2 : 1 }; next(); });
    let rejectNextPortuguese = false;
    app.post('/api/transcode/session', (req, res, next) => {
        requests.push(req.body);
        if (rejectNextPortuguese && req.body.audioTrack === 0) {
            rejectNextPortuguese = false;
            return res.status(500).json({ error: 'Selected test track is unavailable' });
        }
        next();
    });
    app.get('/film.mkv', (req, res) => res.sendFile(inputPath));
    app.use('/api/probe', loadModule('routes/probe.js', { directory }));
    app.use('/api/subtitle', loadModule('routes/subtitle.js', { directory }));
    app.use('/api/transcode', loadModule('routes/transcode.js', {
        directory, dependencies: { '../db': fakeDb, '../services/transcodeSession': service,
            '../auth': { requireAdmin: (req, res, next) => next() } },
    }));
    app.use(express.static(path.join(runtime, 'public'), { index: false }));
    app.get('/hls.js', (req, res) => res.sendFile(require.resolve('hls.js/dist/hls.min.js')));

    const index = fs.readFileSync(path.join(runtime, 'public/index.html'), 'utf8');
    const watch = index.match(/<section class="watch-video-section">[\s\S]*?<\/section>/)[0];
    const components = ['IntroMatch', 'PlaybackCues', 'VodDuration', 'PlaybackProbe', 'PlaybackSessions', 'CaptionTracks', 'HlsAudioRecovery'];
    app.get('/', (req, res) => res.type('html').send(`<!doctype html><meta charset="utf-8">
        <link rel="stylesheet" href="/css/main.css"><main id="page-watch" class="page active">${watch}</main>
        <script src="/hls.js"></script>${components.map(name => `<script src="/js/components/${name}.js"></script>`).join('')}
        <script src="/js/pages/WatchPage.js"></script><script>
        window.API = { settings: { get: async () => ({ autoTranscode: true }) }, request: async () => {} };
        window.watch = new WatchPage({}); window.watch.video.muted = true;
        window.watch.content = {type:'series',id:1,sourceId:2,seriesId:3,currentSeason:1};
        if (${sameSession}) window.watch.containerExtension = 'mkv';
        window.watch.loadVideo(location.origin + '/film.mkv');
        </script>`));
    await new Promise((resolve, reject) => { server = app.listen(0, '127.0.0.1', resolve).once('error', reject); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const source = origin + '/film.mkv';

    const probe = await fetch(origin + '/api/probe?url=' + encodeURIComponent(source));
    assert.equal(probe.status, 200);
    const metadata = await probe.json();
    assert.deepEqual(metadata.chapters, [{title:'Opening',start:0,end:13}]);
    assert.deepEqual(metadata.audioTracks?.map(({ index, language, title }) => ({ index, language, title })), [
        { index: 0, language: 'por', title: 'Brazilian' }, { index: 1, language: 'eng', title: 'Stereo' },
    ], 'The playback probe exposes the two audio streams in FFmpeg audio order');

    for (const invalid of [-1, 1.5, '1', [1], {}]) {
        const response = await fetch(origin + '/api/transcode/session', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: source, audioTrack: invalid }),
        });
        assert.equal(response.status, 400);
        await response.text();
    }
    const missingTrack = await fetch(origin + '/api/transcode/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: source, audioTrack: 2, videoMode: 'copy', videoCodec: 'h264' }),
    });
    assert.equal(missingTrack.status, 500, 'A missing explicit track does not start the default track');
    await missingTrack.text();

    const { chromium } = require('playwright');
    const browser = await chromium.launch({ executablePath: process.env.NODECAST_BROWSER_EXECUTABLE });
    try {
        const page = await browser.newPage();
        await page.goto(origin);
        await page.waitForFunction(() => window.watch.video.readyState >= 2 && window.watch.currentSessionId);
        const before = await page.evaluate(() => window.watch.currentSessionId);
        // Switch between keyframes, where starting a copy at the exact target can leave a gap.
        const switchTime = sameSession ? 4 : 6;
        await page.evaluate(time => { window.watch.video.pause(); window.watch.video.currentTime = time; }, switchTime);
        await page.getByRole('button', { name: 'Captions' }).click();
        await page.getByRole('button', { name: 'Brazilian', exact: true }).click();
        await page.waitForFunction(() => [...window.watch.video.textTracks].some(track => track.mode === 'showing' && track.cues?.length));
        await page.getByRole('button', { name: 'More options' }).click();
        await page.evaluate(() => { watch.video.defaultPlaybackRate = watch.video.playbackRate = 1.25; });
        const subtitles = page.getByRole('combobox', { name: 'Subtitles', exact: true });
        assert.equal(await subtitles.count(), 1, 'The options menu exposes subtitles in the player');
        assert.deepEqual(await subtitles.locator('option').allTextContents(), ['Off', 'Brazilian', 'European']);
        assert.equal(await subtitles.evaluate(select => select.selectedOptions[0].textContent), 'Brazilian');
        await subtitles.selectOption({ label: 'European' });
        assert.equal(await page.locator('#watch-captions-list .active').textContent(), 'European');
        assert.deepEqual(await page.evaluate(() => [...window.watch.video.textTracks].filter(track => track.mode === 'showing').map(track => track.label)), ['European']);
        await subtitles.selectOption({ label: 'Off' });
        assert.equal(await page.locator('#watch-captions-list .active').textContent(), 'Off');
        assert.deepEqual(await page.evaluate(() => [...window.watch.video.textTracks].filter(track => track.mode === 'showing').map(track => track.label)), []);
        await subtitles.selectOption({ label: 'Brazilian' });
        const audio = page.getByRole('combobox', { name: 'Audio track' });
        if (sameSession) {
            const count = requests.length;
            const pathFor = name => `${origin}/api/transcode/${before}/${name}`;
            const readStatus = async (name, owner = '1') => {
                const res = await fetch(pathFor(name), { headers: { 'X-Test-Owner': owner } });
                await res.arrayBuffer();
                return res.status;
            };
            assert.equal(await readStatus('media2.m3u8'), 404);
            assert.equal(await readStatus('media1.m3u8', '2'), 404);
            assert.equal(await readStatus('seg1_0000.ts', '2'), 404);
            assert.equal(await readStatus('seg1_0000.ts'), 200);
            assert.equal(await readStatus('session.json'), 404);
            await page.evaluate(async () => {
                const ctx = new AudioContext();
                const analyser = ctx.createAnalyser();
                const silent = ctx.createGain();
                silent.gain.value = 0;
                ctx.createMediaElementSource(watch.video).connect(analyser).connect(silent).connect(ctx.destination);
                watch.video.muted = false;
                await ctx.resume();
                window.frequency = () => {
                    const bins = new Float32Array(analyser.frequencyBinCount);
                    analyser.getFloatFrequencyData(bins);
                    const peak = Math.max(...bins);
                    return peak > -60 ? bins.indexOf(peak) * ctx.sampleRate / analyser.fftSize : 0;
                };
            });
            await audio.selectOption('1');
            await page.waitForFunction(() => watch.currentTranscodeOptions?.audioTrack === 1);
            assert.equal(requests.length, count, 'Selecting English must not open a new stream');
            assert.equal(await page.evaluate(() => watch.currentSessionId), before);
            assert.deepEqual(await audio.locator('option').allTextContents(), ['Portuguese (Brazilian)', 'English (Stereo)']);
            assert.ok(await page.evaluate(() => watch.video.paused && Math.abs(watch.getCurrentPlaybackTime() - 4) < 0.5));
            const tone = async hz => page.waitForFunction(h => Math.abs(window.frequency() - h) < 35, hz, { timeout: 4500 });
            await page.evaluate(() => watch.video.play());
            await tone(800);
            for (const [id, hz] of [['0', 400], ['1', 800]]) {
                const started = Date.now();
                await audio.selectOption(id);
                await tone(hz);
                t.diagnostic(`Audio ${id} detected after ${Date.now() - started} ms`);
            }
            assert.equal(requests.length, count);
            assert.equal(await page.evaluate(() => watch.currentSessionId), before);
            assert.equal(await page.evaluate(() => watch.video.playbackRate), 1.25);
            assert.deepEqual(await page.evaluate(() => [...watch.video.textTracks].filter(t => t.mode === 'showing').map(t => t.label)), ['Brazilian']);
            await page.waitForFunction(() => watch.video.buffered.length && watch.video.buffered.end(0) > 7.5);
            await page.evaluate(() => watch.seekToContentTime(7));
            await page.waitForFunction(() => !watch.video.seeking && watch.video.currentTime >= 7);
            assert.equal(await page.evaluate(() => watch.currentSessionId), before);
            assert.equal(requests.length, count, 'Buffered seek must not open a new stream');
            await tone(800);
            // Verify the samples after a rewind, not just the selector state.
            await page.waitForFunction(() => watch.video.buffered.length && watch.video.buffered.end(0) > 17);
            await page.evaluate(() => {
                watch.video.pause();
                watch.video.currentTime = 6;
                watch.overflowMenu.classList.add('hidden');
            });
            await page.getByRole('button',{name:'Skip intro',exact:true}).click({timeout:4000});
            await page.waitForFunction(() => !watch.video.seeking && Math.abs(watch.getCurrentPlaybackTime()-13)<0.2);
            assert.equal(await page.evaluate(()=>watch.video.paused && watch.video.playbackRate===1.25),true);
            await page.evaluate(()=>watch.video.play());
            await tone(800);
            assert.deepEqual(await page.evaluate(()=>[...watch.video.textTracks].filter(t=>t.mode==='showing').map(t=>t.label)),['Brazilian']);
            assert.equal(requests.length,count,'No replacement when skipping to a buffered intro end');
            await page.evaluate(() => { watch.video.currentTime = 16.25; });
            await page.waitForFunction(() => !watch.video.seeking && watch.video.readyState >= 2);
            await page.evaluate(() => document.getElementById('watch-skip-back').click());
            await page.waitForFunction(() => !watch.video.seeking && watch.video.currentTime >= 6 && watch.video.currentTime < 8);
            await tone(800);
            assert.equal(requests.length, count);
            assert.equal(await page.evaluate(() => watch.currentSessionId), before);
            // Holding a real slider drag across the three-second overlay timer
            // must not commit the seek or pause the movie before release.
            const slider = page.locator('#watch-progress');
            await page.mouse.move(300, 240);
            const box = await slider.boundingBox();
            const thumb = value => box.x + 8 + (box.width - 16) * value / 100;
            const y = box.y + box.height / 2;
            const duration = await page.evaluate(() => watch.getPlaybackDuration());
            await page.mouse.move(thumb(Number(await slider.inputValue())), y);
            await page.mouse.down();
            await page.mouse.move(thumb(100 * 3.5 / duration), y, { steps: 8 });
            await page.waitForTimeout(3300);
            assert.ok(await page.evaluate(() => watch.progressScrubbing &&
                !watch.overlay.classList.contains('hidden') && !watch.video.paused));
            assert.equal(requests.length, count);
            await page.mouse.up();
            await page.waitForFunction(() => !watch.progressScrubbing && !watch.video.paused &&
                !watch.video.seeking && watch.video.currentTime >= 3.4 && watch.video.currentTime < 4.5,
                null, { timeout: 4000 });
            await tone(800);
            assert.equal(requests.length, count);
            assert.deepEqual(await page.evaluate(() => [...watch.video.textTracks]
                .filter(track => track.mode === 'showing').map(track => track.label)), ['Brazilian']);
            // Explicitly reopen a session to check the selected language survives a seek.
            await page.evaluate(() => watch.replacePlaybackSession(1, watch.currentTranscodeOptions));
            await page.waitForFunction(id => watch.currentSessionId && watch.currentSessionId !== id &&
                watch.video.readyState >= 2 && !watch.video.paused && watch.video.currentTime > 0.25, before);
            // The skip button dismisses the options menu.
            if (!await audio.isVisible()) await page.getByRole('button', { name: 'More options' }).click();
            assert.equal(await audio.inputValue(), '1');
            await tone(800);
            const lastSession = await page.evaluate(() => watch.currentSessionId);
            // A failed request for the optional audio must not tear down the video.
            await page.route('**/media1.m3u8', route => route.fulfill({ status: 404, body: '' }));
            await audio.selectOption('0');
            await page.waitForFunction(() => watch.transcodeStatusEx.textContent.includes('Previous track restored'),
                null, { timeout: 8500 });
            assert.equal(await audio.inputValue(), '1');
            await tone(800);
            assert.equal(await page.evaluate(() => watch.currentSessionId), lastSession);
            const at = await page.evaluate(() => watch.video.currentTime);
            await page.waitForFunction(position => watch.video.currentTime > position + 0.35, at, { timeout: 2500 });
            await page.evaluate(() => watch.stop());
            return;
        }
        await audio.selectOption('1');
        await page.waitForFunction(session => window.watch.currentSessionId && window.watch.currentSessionId !== session && window.watch.video.readyState >= 2, before);
        await page.waitForFunction(() => [...window.watch.video.textTracks].some(track => track.mode === 'showing' && track.label === 'Brazilian' && track.cues?.length));
        // Chromium can re-enable a same-language track when the media source is replaced.
        await page.evaluate(() => {
            [...window.watch.video.textTracks].find(track => track.label === 'European').mode = 'showing';
        });
        await page.waitForFunction(() => {
            const enabled = [...window.watch.video.textTracks].filter(track => track.mode === 'showing');
            return enabled.length === 1 && enabled[0].label === 'Brazilian';
        }, null, { timeout: 3500 }).catch(() => assert.fail('Only the selected Brazilian caption may show after replacing the audio session'));
        assert.deepEqual(await audio.locator('option').allTextContents(), ['Portuguese (Brazilian)', 'English (Stereo)']);
        // A keyframe every ten seconds requires one wider window. Wait for the
        // final media, not the interim session whose clock still shows the target.
        const settled = () => page.waitForFunction(() => watch.currentSessionId && watch.hls &&
            watch.video.readyState >= 2 && !watch.video.seeking && !watch.pendingReplacement &&
            !Number.isFinite(watch.pendingSeekProgress));
        await settled();
        assert.deepEqual(requests.filter(req => req.audioTrack === 1 && req.seekOffset != null)
            .map(req => req.seekOffset), [2, 0]);
        const after = await page.evaluate(() => ({
            session: window.watch.currentSessionId, time: window.watch.getCurrentPlaybackTime(),
            paused: window.watch.video.paused, rate: window.watch.video.playbackRate,
        }));
        assert.ok(Math.abs(after.time - switchTime) < 0.5, JSON.stringify(after));
        assert.equal(after.paused, true);
        assert.equal(after.rate, 1.25);
        const playlistUrl = `${origin}/api/transcode/${after.session}/stream.m3u8`;
        const playlist = await (await fetch(playlistUrl)).text();
        const segment = playlist.split(/\r?\n/).find(line => /^seg\d+\.ts$/.test(line));
        assert.ok(segment);
        const segmentFile = path.join(directory, 'selected.ts');
        fs.writeFileSync(segmentFile, Buffer.from(await (await fetch(new URL(segment, playlistUrl))).arrayBuffer()));
        const played = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_streams', '-of', 'json', segmentFile]));
        assert.equal(played.streams[0].tags?.language, 'eng', 'The delivered video segment carries English audio');

        await page.evaluate(() => window.watch.seekToContentTime(7));
        assert.equal(await page.evaluate(() => window.watch.currentTranscodeOptions.audioTrack), 1);
        await settled();
        await page.evaluate(() => window.watch.video.pause());
        rejectNextPortuguese = true;
        await audio.selectOption('0');
        await page.waitForFunction(() => document.getElementById('watch-transcode-status').textContent.includes('Previous track restored'));
        await settled();
        assert.equal(await audio.evaluate(select => select.value), '1');
        assert.equal(await page.evaluate(() => window.watch.currentTranscodeOptions.audioTrack), 1);
        await page.evaluate(() => window.watch.stop());
    } finally { await browser.close(); }
});
