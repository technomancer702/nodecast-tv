// One season in memory. Each half-second is reduced to 16 relative energy bits.
// There is no media request, audio recording, persistent fingerprint or audio output.
class IntroMatch {
    constructor() { this.reset(); }

    reset() {
        this.key=null;
        this.previous=null;
        this.current=null;
        this.template=null;
    }

    static similar(a,b) {
        if (!a || !b) return false;
        let bits=a^b;
        for (let i=0;i<3 && bits;i++) bits &= bits-1;
        return !bits;
    }

    // Compare a short window, tolerating a few background voices or missed samples.
    static matches(a, i, b, j, length, required) {
        if (i<0 || j<0 || i+length>a.length || j+length>b.length) return false;
        let miss=0;
        for (let k=0;k<length;k++) {
            if (!this.similar(a[i+k],b[j+k]) && ++miss > length-required) return false;
        }
        return true;
    }

    episode(key,id) {
        if (key!==this.key) { this.reset(); this.key=key; }
        if (this.current?.id===id) return this.current.reader;
        if (this.current?.useful>=40) this.previous=this.current;
        const other=this.previous?.id!==id ? this.previous?.bins : null;
        const existing=this.template;
        const bins=new Uint16Array(720);
        const state=this.current={id,bins,useful:0};
        let last=-1, candidate=null;
        state.reader={sample:(time,value)=>{
            const i=Math.floor(time*2);
            if (i<0 || i>=bins.length || i===last || this.current!==state) return null;
            if (last!==i-1) candidate=null;
            last=i;
            bins[i]=value;
            if (value) state.useful++;
            // Confirm the opening in the current episode. Its location can move.
            if (existing && !existing.ids.includes(id) && i>=15 &&
                IntroMatch.matches(bins,i-15,existing.bins,0,16,13)) {
                const start=(i-15)/2;
                // Round toward the theme, leaving half a second for timing jitter.
                return {start,end:start+(existing.bins.length-1)/2};
            }
            if (!other || i<15 || this.template) return null;
            if (candidate) {
                if (IntroMatch.similar(value,other[i+candidate.offset])) {
                    if (IntroMatch.matches(bins,i-2,other,i+candidate.offset-2,3,2)) candidate.last=i;
                    candidate.hits++;
                }
                // A lone matching pulse after the theme must not drag the cut into the story.
                if (i-candidate.last>=4) {
                    const length=candidate.last-candidate.start+1;
                    const clip=bins.slice(candidate.start,candidate.last+1);
                    if (length>=40 && length<=360 && candidate.hits>=length*.76 &&
                        new Set(clip).size>=10 && new Set(clip.slice(0,16)).size>=5) {
                        this.template={bins:clip,ids:[this.previous.id,id]};
                    }
                    candidate=null;
                }
                return null;
            }
            if (!value || new Set(bins.subarray(i-15,i+1)).size<5) return null;
            for (let j=15;j<other.length;j++) {
                if (IntroMatch.similar(value,other[j]) &&
                    IntroMatch.matches(bins,i-15,other,j-15,4,4) &&
                    IntroMatch.matches(bins,i-15,other,j-15,16,13)) {
                    candidate={start:i-15,offset:j-i,last:i,hits:13};
                    break;
                }
            }
            return null;
        }};
        return state.reader;
    }

    static supported(video) {
        return !!(video?.captureStream && window.AudioContext && window.MediaStream);
    }

    static listen(video,clock,reader,done) {
        let stream,ctx,source,analyser,timer,closed=false;
        const dispose=()=>{
            if (closed) return;
            closed=true;
            clearInterval(timer);
            source?.disconnect();
            stream?.getTracks().forEach(t=>t.stop());
            ctx?.close().catch(()=>{});
        };
        try {
            stream=video.captureStream();
            stream.getVideoTracks().forEach(t=>t.stop());
            const audio=stream.getAudioTracks()[0];
            if (!audio) throw Error('No audio stream');
            ctx=new AudioContext({latencyHint:'playback'});
            source=ctx.createMediaStreamSource(new MediaStream([audio]));
            analyser=ctx.createAnalyser();
            analyser.fftSize=1024;
            analyser.smoothingTimeConstant=0.25;
            source.connect(analyser);
            const data=new Uint8Array(analyser.frequencyBinCount);
            const edges=[80,160,250,350,475,600,750,925,1125,1375,1675,2050,2500,3000,3650,4400,5300,6500]
                .map(f=>Math.round(f*1024/ctx.sampleRate));
            const bands=new Float32Array(17);
            let slice=-1,count=0;
            const fail=()=>{ if (!closed) done(null); };
            ctx.resume().catch(fail);
            timer=setInterval(()=>{
                if (closed) return;
                if (document.hidden) return;
                if (ctx.state!=='running' || audio.readyState!=='live') return fail();
                if (video.paused || video.seeking || video.readyState<3) return;
                const now=clock(),i=Math.floor(2*now);
                if (now>=360) return fail();
                if (slice!==i) {
                    let sig=0;
                    if (count && Math.max(...bands)>count*12) {
                        for (let k=0;k<16;k++) if (bands[k]>bands[k+1]) sig|=1<<k;
                    }
                    if (slice>=0 && count) {
                        const suggestion=reader.sample(slice/2,sig);
                        if (suggestion) { done(suggestion); return; }
                    }
                    slice=i;
                    bands.fill(0);
                    count=0;
                }
                analyser.getByteFrequencyData(data);
                for (let k=0;k<17;k++) {
                    let sum=0;
                    for (let j=edges[k];j<edges[k+1];j++) sum+=data[j];
                    bands[k]+=sum/Math.max(1,edges[k+1]-edges[k]);
                }
                count++;
            },100);
            return dispose;
        } catch (error) {
            dispose();
            throw error;
        }
    }
}
if (typeof module!=='undefined') module.exports=IntroMatch;
if (typeof window!=='undefined') window.IntroMatch=IntroMatch;
