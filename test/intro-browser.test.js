const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { once } = require('node:events');
const express = require('express');
const { execFileSync } = require('node:child_process');

test('Real player: one probe, no automatic skips, saved season, mobile menu, credits and failures', {
    skip:process.env.NODECAST_BROWSER_TESTS!=='1',timeout:65000
}, async t=>{
    const folder=path.join(__dirname,'..','public');
    const shell=fs.readFileSync(path.join(folder,'index.html'),'utf8');
    // Only load player scripts from the actual page, no external assets.
    const html=shell.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,s=>
        /src="\/js\/(icons|components\/(Watched|PlaybackCues|IntroMatch|PlaybackSessions|PlaybackProbe|CaptionTracks|VodDuration|HlsAudioRecovery)|pages\/WatchPage)\.js/.test(s)?s:'')
        .replace(/<link[^>]+>/gi,s=>s.includes('css/main.css')?s:'');
    const site=express();
    const media=path.join(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'nodecast-cues-')),'test.mp4');
    t.after(()=>{if(fs.existsSync(media)) fs.unlinkSync(media);fs.rmdirSync(path.dirname(media));});
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=5',
        '-f','lavfi','-i','sine=frequency=400:sample_rate=16000','-t','120','-c:v','libx264','-g','5','-threads','1',
        '-c:a','aac','-movflags','faststart',media],{maxBuffer:4e6,timeout:25000,windowsHide:true});
    let probes=0,mediaReads=0;
    let chapters=[{title:'Opening',start:3,end:27}];
    site.get('/',(req,res)=>res.type('html').send(html));
    site.get('/api/probe',(req,res)=>{probes++;res.json({chapters,duration:120,compatible:true,audioTracks:[],subtitles:[]});});
    site.get('/video.mp4',(req,res)=>{mediaReads++;res.sendFile(media);});
    site.use(express.static(folder));
    const server=site.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    const {chromium}=require('playwright');
    const browser=await chromium.launch({executablePath:process.env.NODECAST_BROWSER_EXECUTABLE});
    t.after(()=>browser.close());
    const page=await browser.newPage({viewport:{width:1120,height:680}});
    page.setDefaultTimeout(4500);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const base='http://127.0.0.1:'+server.address().port;
    await page.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort());
    await page.goto(base);
    await page.evaluate(()=>{
        for (const p of document.querySelectorAll('.page')) p.classList.toggle('active',p.id==='page-watch');
        window.writes=[];window.rejectSave=false;
        window.API={settings:{get:async()=>({autoTranscode:true})},request:async(method,p,body)=>{
            if(method==='POST'&&p==='/history/watched'){
                writes.push(body);if(rejectSave)throw Error('offline');return {watched:true};
            }
        }};
        const app={currentUser:{id:1},navigateTo:()=>{},player:{settings:{}}};
        window.w=new WatchPage(app);
        for(const f of ['renderDetails','loadRecommended','renderEpisodes','checkFavorite'])w[f]=()=>{};
        w.video.muted=true;
        window.begin=(id,type='series',currentSeason='2')=>w.play({type,title:'Example',id,sourceId:1,seriesId:5,currentSeason,duration:120},location.origin+'/video.mp4');
    });
    const start=async(id,type='series',season='2')=>{
        await page.evaluate(args=>begin(...args),[id,type,season]);
        await page.waitForFunction(()=>w.video.readyState>=2&&!w.video.paused&&w.video.currentTime>0);
    };
    const at=async seconds=>{
        await page.evaluate(s=>{w.video.pause();w.video.currentTime=s;w.showOverlay();},seconds);
        await page.waitForFunction(s=>!w.video.seeking&&w.video.readyState>=2&&Math.abs(w.video.currentTime-s)<0.25,seconds);
        await page.evaluate(()=>w.updateProgress());
    };
    const showMenu=async()=>{await page.evaluate(()=>w.showOverlay());await page.locator('#watch-overflow').click();};
    const skip=page.getByRole('button',{name:'Skip intro',exact:true});
    const finish=page.getByRole('button',{name:'Mark as watched',exact:true});
    const manual=page.getByRole('button',{name:'Set intro start'});
    const end=page.getByRole('button',{name:'Set intro end'});
    const snap=async name=>{
        if (!process.env.NODECAST_SCREENSHOTS) return;
        const clip = name === 'intro-settings'
            ? {x:50, y:440, width:340, height:240}
            : {x:780, y:415, width:340, height:145};
        await page.screenshot({path:path.join(process.env.NODECAST_SCREENSHOTS, name+'.png'), clip});
    };
    await start('1');
    await at(1);assert.ok(!await skip.isVisible());
    await at(10);
    await skip.waitFor();
    assert.equal(await page.evaluate(()=>w.video.currentTime),10);
    assert.equal(probes,1);
    assert.equal(mediaReads,1);
    await page.evaluate(()=>{w.video.playbackRate=1.5;w.overlay.classList.add('hidden');});
    await snap('skip-intro');
    await page.evaluate(() => w.showOverlay());
    await page.locator('#watch-captions-btn').click();
    assert.ok(!await skip.isVisible());
    await page.evaluate(() => document.body.click());
    assert.ok(await skip.isVisible(), 'Closing captions while paused should restore the skip button');
    await page.locator('#watch-cue-dismiss').click();
    await page.evaluate(() => w.updateProgress());
    assert.ok(!await skip.isVisible());
    assert.equal(await page.evaluate(() => w.video.currentTime),10);
    await at(1);
    await at(10);
    await skip.waitFor();
    await skip.click();
    await page.waitForFunction(()=>!w.video.seeking && Math.abs(w.video.currentTime-27)<0.2);
    assert.deepEqual(await page.evaluate(()=>[w.video.paused,w.video.playbackRate]),[true,1.5]);
    assert.equal(probes,1);
    await at(9);await skip.waitFor();
    await page.evaluate(()=>w.video.play());
    await skip.click();
    await page.waitForFunction(()=>!w.video.paused&&w.video.currentTime>27&&w.video.currentTime<31);
    chapters=[];
    await start('2');await at(6);
    assert.ok(!await skip.isVisible());
    await page.setViewportSize({width:390,height:690});
    await showMenu();await manual.waitFor();
    const bounds=await manual.boundingBox();
    assert.ok(bounds.x>=0&&bounds.x+bounds.width<=390&&bounds.y>0);
    await snap('intro-settings');
    await manual.click();
    await at(36);await end.click();
    await start('3');await at(8);await skip.waitFor();
    await skip.click();await page.waitForFunction(()=>!w.video.seeking&&Math.abs(w.video.currentTime-36)<0.2);
    await start('4','series','3');await at(8);
    assert.ok(!await skip.isVisible(),'Season 3 must not reuse season 2');
    await start('5');await at(7);await showMenu();
    await page.getByRole('button',{name:'Remove saved intro'}).click();
    await at(9);assert.ok(!await skip.isVisible());
    assert.equal(probes,5);
    await page.setViewportSize({width:1120,height:680});
    await start('6','movie');await at(107);assert.ok(!await finish.isVisible());
    await at(108.5);await finish.waitFor();
    assert.equal(await finish.locator('svg').isVisible(), false, 'A completion button should not display the skip symbol');
    await snap('movie-credits');
    assert.equal(await page.evaluate(()=>writes.length),0);
    await page.evaluate(()=>window.rejectSave=true);
    await finish.click();
    await page.waitForFunction(()=>writes.length===1);
    await page.evaluate(()=>window.rejectSave=false);
    await finish.click();
    await page.waitForFunction(()=>window.Watched.has(1,'movie','6'));
    assert.ok(!await finish.isVisible());
    assert.deepEqual(await page.evaluate(()=>[w.video.paused,w.video.currentTime,writes[1]]),
        [true,108.5,{sourceId:1,type:'movie',id:'6',watched:true}]);
    chapters=[{title:'Créditos finais',start:100,end:118}];
    await start('7','movie');await at(101);await finish.waitFor();
    await at(115);assert.ok(!await finish.isVisible());
    assert.equal(probes,7);
    chapters=[{title:'Créditos finais',start:87,end:120}];
    await start('8','movie');await at(86.5);assert.ok(!await finish.isVisible());
    await at(87);await finish.waitFor();
    assert.equal(await page.evaluate(()=>writes.length),2);
    assert.equal(probes,8);
    // play() and loadVideo() both stop the old element. Keep waiting for its actual save.
    chapters=[];
    await start('9');
    await at(116);
    const snapshot = await page.evaluate(async () => {
        let release, reads = 0, committed = false;
        const gate = new Promise(resolve => { release = resolve; });
        const original = window.API.request;
        window.API.request = async (method, url, data) => {
            if (method === 'POST' && url === '/history' && data.id === '9') {
                await gate;
                committed = true;
                return { watched: true };
            }
            if (method === 'GET' && url === '/history/watched') {
                reads++;
                return committed ? [{ source_id: 1, item_type: 'episode', item_id: '9' }] : [];
            }
            return original(method, url, data);
        };
        let status;
        w.renderEpisodes = () => { status = window.Watched.load(w.historySave); };
        await begin('10');
        await Promise.resolve();
        const earlyReads = reads;
        release();
        await status;
        return { earlyReads, reads, watched: window.Watched.has(1, 'episode', '9') };
    });
    assert.deepEqual(snapshot, { earlyReads: 0, reads: 1, watched: true });
    await page.evaluate(()=>w.stop());
    assert.deepEqual(errors,[]);
    t.diagnostic(JSON.stringify({probes,mediaReads}));
});
