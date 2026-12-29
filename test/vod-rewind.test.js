const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
    const window = {};
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../public/js/pages/WatchPage.js'),'utf8'),{window});
    const replaced = [], watch = Object.create(window.WatchPage.prototype);
    Object.assign(watch, {
        currentUrl:'http://example.invalid/fixture.mkv', currentSessionId:'same', sourceDuration:240,
        playbackTimeOffset:0, currentTranscodeOptions:{videoMode:'copy'}, hls:{},
        video:{ currentTime:27, readyState:4, paused:false,
            buffered:{length:1,start:()=>0.021,end:()=>31} },
        async replacePlaybackSession(position,options,{autoplay}) {
            replaced.push({position,autoplay});
        }
    });
    return {watch,replaced};
}

test('two quick ten-second rewinds reuse the session even while the first frame is decoding', async () => {
    const {watch,replaced} = fixture();
    await watch.skip(-10);
    assert.equal(watch.video.currentTime,17);
    Object.assign(watch.video,{readyState:1,seeking:true});
    await watch.skip(-10);
    assert.equal(watch.video.currentTime,7);
    await watch.skip(-10);
    assert.equal(watch.video.currentTime,0.021);
    assert.deepEqual(replaced,[]);
});

test('rewinding after switching audio reuses earlier local segments even if the previous audio was flushed', async () => {
    const {watch,replaced} = fixture();
    watch.currentTranscodeOptions = {videoMode:'copy',dualAudio:true,audioTrack:1};
    watch.video.buffered.start = ()=>24;
    watch.hls = {loadLevel:0,levels:[{details:{fragments:[{start:16,duration:4}]}}]};
    await watch.skip(-10);
    assert.equal(watch.video.currentTime,17);
    assert.deepEqual(replaced,[]);
    watch.video.paused = true;
    watch.playbackTimeOffset = 51;
    await watch.skip(-10);
    assert.deepEqual(replaced,[{position:58,autoplay:false}]);
});

test('a rewind before this session or inside an actual gap keeps the absolute clock and pause state', async () => {
    const {watch,replaced} = fixture();
    watch.video.paused = true;
    watch.video.buffered = { length:2, start:i=>[0,20][i], end:i=>[10,32][i] };
    watch.playbackTimeOffset = 100;
    await watch.skip(-10);
    watch.video.currentTime = 5;
    await watch.skip(-10);
    assert.deepEqual(replaced, [{position:117,autoplay:false},{position:95,autoplay:false}]);
});

test('the time bar seeks inside the same file even with an in-flight seek and skips damaged media', async () => {
    const {watch,replaced} = fixture();
    watch.currentTranscodeOptions.dualAudio = true;
    Object.assign(watch.video,{readyState:1,seeking:true});
    await watch.seek(5);
    assert.equal(watch.video.currentTime,12);
    watch.video.error = {code:3};
    await watch.seek(7.5);
    assert.deepEqual(replaced, [{position:18,autoplay:true}]);
});

test('a language change can leave a temporary audio hole over a known local video segment', async () => {
    const {watch,replaced} = fixture();
    watch.currentTranscodeOptions = {videoMode:'copy',dualAudio:true,audioTrack:1};
    watch.video.buffered = {length:2, start:i=>[0.02,24][i],end:i=>[4,36][i]};
    watch.hls = {loadLevel:0,levels:[{details:{fragments:[{start:16,duration:4},{start:4,duration:4,gap:true}]}}]};
    await watch.skip(-10);
    assert.equal(watch.video.currentTime,17);
    assert.deepEqual(replaced,[]);
    await watch.skip(-10);
    assert.deepEqual(replaced,[{position:7,autoplay:true}]);
});
