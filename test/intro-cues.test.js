const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

test('An existing FFprobe invocation returns just the selected chapter fields', async () => {
    const filename = path.resolve(__dirname, '../server/routes/probe.js');
    const normalRequire = createRequire(filename);
    const calls = [];
    const mock = { spawn(cmd,args) {
        calls.push(args);
        const p=Object.assign(new EventEmitter(), {stdout:new PassThrough(),stderr:new PassThrough()});
        setImmediate(()=>{
            p.stdout.end(JSON.stringify({format:{duration:'900'},streams:[],chapters:[
                {start_time:'35.1',end_time:'110.25',tags:{title:'Intro',other:'private'}},
                {start_time:'n/a',end_time:'500',tags:{title:'Opening'}},
                {start_time:'4',end_time:'5'}]}));
            p.emit('close',0);
        });
        return p;
    }};
    const ctx={module:{},require:n=>n==='child_process'?mock:normalRequire(n),setTimeout,clearTimeout,console,URL};
    vm.runInNewContext(fs.readFileSync(filename,'utf8')+'\nthis.read=probeStream;this.analyze=analyzeProbeResult;',ctx);
    const input='https://example.invalid/video.mkv';
    const info=ctx.analyze(await ctx.read(input,'ffprobe'),input);
    assert.equal(calls.length,1);
    assert.ok(calls[0].includes('-show_chapters'));
    assert.deepEqual(JSON.parse(JSON.stringify(info.chapters)),[{start:35.1,end:110.25,title:'Intro'}]);
});
test('Season 2 in the Portuguese episode list is not saved under season 1', async () => {
    let choice;
    const window={};
    const API={proxy:{xtream:{getStreamUrl:async()=>({url:'local'})}}};
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../public/js/pages/SeriesPage.js'),'utf8'),
        {window,API,VodDuration:{fromContent:()=>900},console});
    const page=Object.create(window.SeriesPage.prototype);
    page.app={pages:{watch:{play:c=>{choice=c;}}}};
    page.currentSeries={series_id:7};
    await page.playEpisode({dataset:{episodeId:'44',sourceId:'1',season:'2'},closest:()=>({querySelector:()=>({textContent:'Temporada 2'})}),
        querySelector:()=>({textContent:'E3'})});
    assert.equal(choice?.currentSeason,'2');
});
const cues=()=>require('../public/js/components/PlaybackCues.js');
test('Silence and a temporarily hidden tab do not disable comparison for the episode', () => {
    const ticks=[];
    let now=0, finished=0, released=0;
    const document={hidden:false};
    class AudioContext {
        constructor(){ this.state='running'; this.sampleRate=48000; }
        createMediaStreamSource(){return {connect(){},disconnect(){}}}
        createAnalyser(){return {frequencyBinCount:512,getByteFrequencyData(data){
            if(now>16) data[3]=255;
        }}}
        resume(){return Promise.resolve()}
        close(){return Promise.resolve()}
    }
    const window={};
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../public/js/components/IntroMatch.js'),'utf8'),
        {document,window,AudioContext,MediaStream:class{},setInterval:fn=>ticks.push(fn),clearInterval(){}});
    const video={paused:false,seeking:false,readyState:4,captureStream:()=>({
        getTracks:()=>[{stop(){released++}}],getAudioTracks:()=>[{readyState:'live'}],getVideoTracks:()=>[]
    })};
    const samples=[];
    const stop=window.IntroMatch.listen(video,()=>now,{sample:(t,sig)=>{samples.push([t,sig]);}},()=>{finished++});
    for(now=0;now<=15;now+=.5) ticks[0]();
    assert.equal(finished,0,'Silent start is not a failure');
    document.hidden=true; ticks[0]();
    assert.equal(finished,0,'Switching tabs is not a failure');
    document.hidden=false;
    for(now=16;now<=20;now+=.5)ticks[0]();
    assert.ok(samples.some(([,sig])=>sig>0));
    stop();
    assert.equal(released,1);
});
test('Explicit terminal credits can cover over a quarter of a short film', () => {
    const C=cues();
    const chapter={title:'Créditos finais',start:870,end:1200};
    assert.equal(C.markers([chapter],1200).credits,870);
    assert.equal(C.markers([{...chapter,title:'End credits'}],1200).credits,870);
    assert.equal(C.markers([{...chapter,title:'Credits'}],1200).credits,null);
    assert.equal(C.markers([{...chapter,start:0}],1200).credits,null);
    assert.equal(C.markers([{...chapter,end:950}],1200).credits,null);
});
test('Disabling audio and switching seasons release the in-memory comparison', () => {
    const callbacks = {};
    const window = {IntroMatch:class extends require('../public/js/components/IntroMatch.js') {
        static supported() {return true;}
    }};
    const document = {getElementById:id=>({
        addEventListener:(event,cb)=>{callbacks[id+event]=cb;},
        setAttribute(){}, querySelector:()=>({})
    })};
    const storage=new Map();
    const localStorage={getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../public/js/components/PlaybackCues.js'),'utf8'),
        {window,document,localStorage,clearTimeout,setTimeout});
    const p={app:{currentUser:{id:1}},video:{addEventListener(){}},startOverlayTimer(){},
        content:{type:'series',id:11,sourceId:5,seriesId:1,currentSeason:2},
        getCurrentPlaybackTime:()=>0,getPlaybackDuration:()=>600};
    const ctrl=new window.PlaybackCues(p);
    ctrl.begin();
    ctrl.learning=true;
    ctrl.reader=ctrl.matcher.episode(ctrl.key,'11');
    ctrl.unavailable=true;
    callbacks['watch-intro-learnclick']();
    assert.equal(ctrl.reader,null);
    assert.equal(ctrl.unavailable,false);
    assert.equal(ctrl.matcher.current,null);
    ctrl.reader=ctrl.matcher.episode(ctrl.key,'11');
    ctrl.stop();
    p.content.currentSeason=3;
    ctrl.begin();
    assert.equal(ctrl.matcher.current,null);
});
test('Only explicit opening and final credits chapters qualify, with sane bounds',()=>{
    const C=cues();
    for(const title of ['OP','Abertura','Opening credits','Intro','Opening 2','Introdução']){
        assert.deepEqual(C.markers([{title,start:35,end:110}],900).intro,{start:35,end:110});
    }
    for(const title of ['Chapter 1','Cold open','Recap','Previously on','Opening scene','Opening the vault']) {
        assert.equal(C.markers([{title,start:35,end:110}],900).intro,null);
    }
    for(const [start,end] of [[-1,15],[30,30],[50,20],[30,NaN],[0,800],[330,450],[0,905]]){
        assert.equal(C.markers([{title:'Intro',start,end}],400).intro,null);
    }
    assert.equal(C.markers([{title:'Créditos finais',start:5300,end:6000}],6000).credits,5300);
    assert.equal(C.markers([{title:'Opening credits',start:0,end:90}],6000).credits,null);
    assert.equal(C.markers([{title:'Credits',start:1000,end:1060}],6000).credits,null);
    assert.equal(C.markers([],0).intro,null);
});
test('Manual timings are scoped to profile, source, series and season, not a title',()=>{
    const C=cues(), c={sourceId:4,seriesId:7,currentSeason:1,id:'A'};
    const first=C.key(1,c);
    assert.ok(first);
    assert.equal(C.key(1,{...c,id:'B',currentSeason:'01'}),first);
    assert.notEqual(C.key(2,c),first);
    for (const k of ['seriesId','sourceId','currentSeason']) assert.notEqual(C.key(1,{...c,[k]:9}),first);
    assert.equal(C.key(null,c),null);
    assert.equal(C.key(1,{...c,currentSeason:null}),null);
});
test('Repeated sound requires two distinct examples and confirmation in a later episode',()=>{
    const Match=require('../public/js/components/IntroMatch.js');
    const match=new Match();
    const symbol=i=>((i*7369+5173)^(i*i*83))&65535;
    function episode(id,start,count,kind='theme'){
        const reader=match.episode('season-a',id);
        let found=null;
        for(let i=0;i<count;i++){
            const k=i-start;
            const sig=kind==='silence'?0:kind==='constant'?1234:
                k>=0&&k<64?symbol(k):symbol(i+Number(id)*331);
            found=reader.sample(i/2,sig)||found;
        }
        return found;
    }
    assert.equal(episode('1',20,130),null);
    assert.equal(episode('2',34,140),null);
    assert.equal(episode('3',30,48,'constant'),null);
    assert.equal(episode('4',10,60,'silence'),null);
    const result=episode('5',40,64);
    assert.ok(result && Math.abs(result.end-52)<=1,JSON.stringify(result));
    assert.notEqual(match.episode('other','6').sample(12,symbol(0))?.end,52);
});
test('A film at 90 percent offers a choice, the automatic threshold stays at 95 percent',()=>{
    const C=cues();
    for(const [at,credit,expected] of [[5399,null,false],[5400,null,true],[5699,null,true],[5700,null,false],[5100,5100,true],[5400,5600,false],[5600,5600,true]]){
        assert.equal(C.canFinish(at,6000,credit),expected);
    }
    assert.equal(C.canFinish(0,0,null),false);
    assert.equal(C.canFinish(200,Infinity,null),false);
});

test('Isolated sound matches either side of the intro must not extend the suggested interval',()=>{
    const Match=require('../public/js/components/IntroMatch.js');
    const m=new Match();
    const common=k=>((k*7369+5173)^(k*k*83))&65535;
    function feed(id,start,n) {
        const reader=m.episode('demo',id);
        let result=null;
        for(let i=0;i<n;i++){
            const k=i-start;
            const v=k>=0&&k<48 ? common(k) : [-4,-2,48,53].includes(k)?common(k+100):[0x0ff0,0x00ff,0xff00][id];
            result=reader.sample(i/2,v)||result;
        }
        return result;
    }
    assert.equal(feed(0,6,66),null);
    assert.equal(feed(1,12,66),null);
    const result=feed(2,8,32);
    assert.ok(result && result.end<=28.5 && result.end>=27,JSON.stringify(result));
});

test('A resume row labelled season 1 can recover season 2 from the current episode list',()=>{
    const C=cues();
    const old={sourceId:4,seriesId:7,id:44,currentSeason:'1',seriesInfo:{episodes:{1:[{id:42}],2:[{id:'44'}]}}};
    assert.equal(C.key(1,old),C.key(1,{sourceId:4,seriesId:7,currentSeason:2}));
    assert.equal(C.key(1,{...old,seriesInfo:{episodes:{1:[{id:44}],2:[{id:44}]}}}),C.key(1,{sourceId:4,seriesId:7,currentSeason:1}));
});
test('A blocked or unavailable audio context stays optional and never mutes the element',()=>{
    const M=require('../public/js/components/IntroMatch.js');
    const before=global.AudioContext;
    let orphaned=true;
    const video={muted:false,captureStream(){return {getAudioTracks:()=>[{id:'test'}],getVideoTracks:()=>[],
        getTracks:()=>[{stop:()=>{orphaned=false}}]}}};
    try {
        global.AudioContext=class {constructor(){throw Error('blocked')}};
        assert.throws(()=>M.listen(video,()=>0,{},()=>{}),/blocked/);
        assert.ok(!orphaned && !video.muted);
    }finally{global.AudioContext=before}
});
