const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function player() {
    const window = {};
    const document = {
        createElement: () => ({
            track: { kind: 'subtitles', mode: 'disabled' },
            addEventListener() {}, remove() {},
        }),
    };
    for (const script of ['components/CaptionTracks', 'pages/WatchPage']) {
        vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js', script + '.js'), 'utf8'),
            { window, document, Hls: { isSupported: () => true }, CaptionTracks: window.CaptionTracks, console });
    }
    const textTracks = Object.assign([], { addEventListener() {} });
    const watch = Object.create(window.WatchPage.prototype);
    Object.assign(watch, {
        video: {
            textTracks, readyState: 3, currentTime: 5, paused: true, pause() {},
            appendChild(element) { textTracks.push(element.track); },
        },
        currentUrl: 'https://example.invalid/movie.mp4', playbackGeneration: 1,
        audioProbeOptions: {}, playbackTimeOffset: 0,
        getPlaybackDuration: () => 200, showLoading() {}, hideLoading() {},
    });
    return watch;
}

test('an on-demand probe after metadata also publishes captions for direct and converted video', async () => {
    for (const converted of [false, true]) {
        const watch = player();
        const captions = watch.getCaptionTracks();
        if (converted) {
            watch.currentSessionId = 'converted';
            const handlers = {};
            const hls = { on(event, fn) { handlers[event] = fn; }, subtitleTracks: [] };
            captions.bindHls(hls, { MANIFEST_PARSED: 'parsed' });
            handlers.parsed('parsed', {});
        } else {
            captions.useNative();
        }
        let reads = 0;
        watch.playbackProbe = { async read() {
            reads++;
            return { audioTracks: [], subtitles: [{ index: 3, language: 'por', title: 'Brazilian' }] };
        } };
        await watch.probeAudioOnDemand();
        await watch.probeAudioOnDemand();
        assert.equal(reads, 1);
        assert.equal(captions.remoteTracks.length, 1);
        assert.equal(captions.remoteTracks[0].label, 'Brazilian');
        assert.equal(captions.remoteTracks[0].track.mode, 'disabled');
    }
});

test('a late probe cannot replace the tracks for a different movie', async () => {
    const watch = player();
    let resolve;
    watch.playbackProbe = { read: () => new Promise(done => { resolve = done; }) };
    const pending = watch.probeAudioOnDemand();
    watch.playbackGeneration++;
    resolve({ audioTracks: [{}, {}] });
    await pending;
    assert.equal(watch.audioProbeInfo, undefined);
});

test('native and HLS audio changes leave the current media and position alone', async () => {
    const watch = player();
    const tracks = [{ enabled: true, language: 'por' }, { enabled: false, language: 'eng' }];
    watch.video.audioTracks = tracks;
    await watch.selectAudioTrack(1);
    assert.deepEqual(tracks.map(t => t.enabled), [false, true]);
    watch.hls = { audioTracks: [{ lang: 'en' }, { lang: 'fr' }], audioTrack: 0 };
    await watch.selectAudioTrack(1);
    assert.equal(watch.hls.audioTrack, 1);
    assert.equal(watch.video.currentTime, 5);
    assert.equal(watch.video.paused, true);
});

test('a seek after switching the audio keeps a paused movie paused', async () => {
    const watch = player();
    watch.currentSessionId = 'old';
    watch.currentTranscodeOptions = { audioTrack: 1 };
    watch.startTranscodeSession = async (url, options) => {
        assert.equal(options.audioTrack, 1);
        assert.equal(options.seekOffset, 45);
        return '/playlist.m3u8';
    };
    let start;
    watch.playHls = (url, { autoplay = true } = {}) => { start = autoplay; };
    await watch.seekToContentTime(45);
    assert.equal(start, false);
});

test('a failed replacement clears the pending seek so that a new audio choice is possible', async () => {
    const watch = player();
    watch.currentSessionId = 'old';
    watch.currentTranscodeOptions = { audioTrack: 1 };
    watch.startTranscodeSession = async () => null;
    await watch.seekToContentTime(45);
    assert.equal(Number.isFinite(watch.pendingSeekProgress), false);
});

test('a second seek during replacement preserves the initial play state and ignores the older response', async () => {
    const watch = player();
    watch.currentSessionId = 'old';
    watch.currentTranscodeOptions = { audioTrack: 1 };
    watch.video.paused = false;
    watch.video.pause = function () { this.paused = true; };
    const pending = [], results = [];
    watch.startTranscodeSession = () => new Promise(done => pending.push(done));
    watch.playHls = (url, options) => results.push([url, options.autoplay]);
    const first = watch.seekToContentTime(34);
    const second = watch.seekToContentTime(62);
    pending[1]('/latest');
    await second;
    pending[0]('/superseded');
    await first;
    assert.deepEqual(results, [['/latest', true]]);
});

test('an already open menu probes when metadata becomes available', async () => {
    const watch = player();
    watch.video.readyState = 0;
    watch.overflowMenu = { classList: { contains: () => false } };
    watch.setSourceDuration = () => {};
    let reads = 0;
    watch.playbackProbe = { async read() { reads++; return { audioTracks: [{}, {}] }; } };
    await watch.probeAudioOnDemand();
    assert.equal(reads, 0);
    watch.video.readyState = 1;
    watch.onMetadataLoaded();
    await Promise.resolve();
    assert.equal(reads, 1);
});

test('selecting the first available HLS stream works even when the manifest has no current selection', async () => {
    const watch = player();
    watch.hls = { audioTracks: [{ lang: 'en' }, { lang: 'de' }], audioTrack: -1 };
    await watch.selectAudioTrack(0);
    assert.equal(watch.hls.audioTrack, 0);
});

test('only one fallback runs when the alternate audio rendition cannot be selected', async () => {
    const watch = player();
    watch.currentSessionId = 'old';
    watch.currentTranscodeOptions = { audioTrack: 0 };
    watch.audioProbeInfo = { audioTracks: [{ index: 0 }, { index: 1 }] };
    watch.updateTranscodeStatus = () => {};
    const attempts = [];
    watch.startTranscodeSession = async (_, opts) => {
        attempts.push(opts.audioTrack);
        return null;
    };
    await watch.selectAudioTrack(1);
    assert.deepEqual(attempts, [1, 0]);
    assert.equal(watch.audioSwitching, false);
    assert.equal(watch.pendingSeekProgress, null);
});

function directMovie() {
    const watch = player();
    watch.updateTranscodeStatus = () => {};
    watch.video.pause = function () { this.paused = true; };
    watch.video.play = async function () { this.paused = false; };
    watch.audioProbeInfo = {
        video: 'h264',
        audioTracks: [{ index: 0, default: true, codec: 'aac' }, { index: 1, codec: 'ac3' }],
    };
    return watch;
}

test('an unavailable transcoder leaves the direct movie at the same position and play state', async () => {
    for (const paused of [true, false]) {
        const watch = directMovie();
        watch.video.paused = paused;
        const attempts = [];
        watch.startTranscodeSession = async (_, opts) => {
            attempts.push(opts.audioTrack);
            return null;
        };
        await watch.selectAudioTrack(1);
        assert.deepEqual(attempts, [1]);
        assert.equal(watch.video.paused, paused);
        assert.equal(watch.video.currentTime, 5);
        assert.equal(watch.getAudioChoices().selected, 0);
        assert.equal(watch.pendingSeekProgress, null);
    }
});

test('direct to HLS matches the selected native caption without guessing between similar tracks', async () => {
    for (const [label, language, expected] of [
        ['Brazilian', 'pt-BR', 1], ['English', 'en', 2], ['Unknown', 'pt', -1], ['Off', 'pt', -1],
    ]) {
        const watch = directMovie();
        const captions = watch.getCaptionTracks();
        const native = { kind: 'subtitles', mode: 'disabled', label, language };
        watch.video.textTracks.push(native);
        captions.useNative();
        captions.setProbe({ subtitles: [
            { index: 2, title: 'European', language: 'por' },
            { index: 3, title: 'Brazilian', language: 'por' },
            { index: 4, title: 'English SDH', language: 'eng' },
        ] }, watch.currentUrl, true);
        if (label === 'Off') captions.off();
        else captions.choices()[0].select();
        watch.startTranscodeSession = async () => '/converted';
        watch.playHls = () => {
            const handlers = {};
            captions.bindHls({ on(event, fn) { handlers[event] = fn; } }, { MANIFEST_PARSED: 'parsed' });
            handlers.parsed('parsed', {});
        };
        await watch.selectAudioTrack(1);
        assert.equal(captions.remoteTracks.findIndex(t => t.track.mode === 'showing'), expected, label);
        assert.equal(native.mode, 'disabled');
    }
});
