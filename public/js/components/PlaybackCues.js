// VOD prompts use the original media clock even when FFmpeg starts at an offset.
class PlaybackCues {
    static key(user, c) {
        let season = c?.currentSeason;
        const seasons = c?.seriesInfo?.episodes;
        // Old resume entries can contain the default season instead of the actual season.
        if (seasons && c?.id != null) {
            const contains = rows => Array.isArray(rows) && rows.some(ep => String(ep?.id) === String(c.id));
            if (!contains(seasons[season])) {
                const matches = Object.keys(seasons).filter(n => contains(seasons[n]));
                if (matches.length === 1) season = matches[0];
            }
        }
        if (![user, c?.sourceId, c?.seriesId, season].every(n =>
            (typeof n === 'number' || (typeof n === 'string' && /^\d+$/.test(n))) &&
            Number.isSafeInteger(Number(n)) && Number(n) >= 0)) return null;
        return 'nodecast.intro.v1.' + [user,c.sourceId,c.seriesId,season].map(Number).join('.');
    }

    static valid(c, duration) {
        return Number.isFinite(c?.start) && Number.isFinite(c.end) && c.start >= 0 &&
            c.end - c.start >= 4 && c.end - c.start <= 240 &&
            c.start <= Math.min(900, duration * 0.45) && c.end < duration - 3;
    }

    static markers(chapters, duration) {
        let intro = null, credits = null;
        if (Array.isArray(chapters) && Number.isFinite(duration) && duration > 0) {
            for (const c of chapters.slice(0,256)) {
                if (typeof c?.title !== 'string' || !Number.isFinite(c.start) || !Number.isFinite(c.end) ||
                    c.start < 0 || c.end <= c.start || c.end > duration + 2) continue;
                const name = c.title.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
                    .replace(/^(?:chapter|capitulo|part)?\s*\d+\s*[-.:)]\s*/, '').trim();
                if (!intro && /^(?:opening(?: credits| theme)?|intro|op|abertura|introducao|creditos iniciais)(?:\s*\d{1,2})?$/.test(name)
                    && this.valid(c, duration)) intro = {start:c.start,end:c.end};
                // An explicitly named final chapter can be unusually long in short films.
                const terminal = c.start >= 0.5 * duration && c.end >= duration - 2 &&
                    /^(?:(?:end|ending|closing|final) credits|creditos finais|end titles|creditos de encerramento)$/.test(name);
                if (credits == null && (terminal || c.start >= 0.75 * duration) && c.start < duration &&
                    /^(?:(?:end|ending|closing|final) credits|credits|creditos(?: finais)?|encerramento|end titles|creditos de encerramento)$/.test(name)) {
                    credits = c.start;
                }
            }
        }
        return {intro,credits};
    }

    static canFinish(at, duration, credits) {
        return Number.isFinite(duration) && duration > 0 && Number.isFinite(at) &&
            at >= (credits ?? 0.90 * duration) && at < 0.95 * duration;
    }

    constructor(player) {
        this.player = player;
        this.root = document.getElementById('watch-cue');
        this.action = document.getElementById('watch-cue-action');
        this.label = document.getElementById('watch-cue-label');
        this.close = document.getElementById('watch-cue-dismiss');
        this.edit = document.getElementById('watch-intro-edit');
        this.clear = document.getElementById('watch-intro-clear');
        this.learn = document.getElementById('watch-intro-learn');
        this.message = document.getElementById('watch-cue-status');
        this.matcher = window.IntroMatch ? new window.IntroMatch() : null;
        this.action.addEventListener('click', () => this.activate());
        this.close.addEventListener('click', () => {
            if (this.draft != null) this.draft = null;
            else this.dismissed = this.kind;
            this.refresh();
        });
        this.edit.addEventListener('click', () => {
            const at = this.player.getCurrentPlaybackTime();
            if (!this.key || !this.ready()) return;
            this.hideMenu();
            if (this.draft != null) this.draft = null;
            else if (at <= Math.min(900, this.player.getPlaybackDuration() * .45)) this.draft = at;
            else this.notice('Set the start near the beginning of the episode.');
            this.refresh();
        });
        this.clear.addEventListener('click', () => {
            if (!this.key) return;
            try { localStorage.removeItem(this.key); }
            catch { this.notice('Could not remove the saved intro.'); return; }
            this.manual = this.draft = this.detected = null;
            this.hideMenu();
            this.notice('Removed the saved intro for this season.');
            this.refresh();
        });
        this.learn.addEventListener('click', () => {
            if (!this.key) return;
            this.learning = !this.learning;
            this.unavailable = false;
            try {
                if (this.learning) localStorage.setItem(this.key+'.learn','1');
                else localStorage.removeItem(this.key+'.learn');
            } catch { /* Session only */ }
            this.hideMenu();
            if (!this.learning) {
                this.stopAnalysis();
                this.matcher?.reset();
                this.reader = this.detected = null;
            } else this.notice('This tab will compare audio during playback.');
            this.refresh();
        });
        for (const event of ['seeking','waiting','stalled','emptied','error','ended']) {
            player.video.addEventListener(event, () => {
                this.draw(null);
                if (event !== 'stalled') this.stopAnalysis();
            });
        }
        document.addEventListener?.('visibilitychange', () => {
            if (!this.learning) return;
            if (document.hidden) this.stopAnalysis();
            else this.refresh();
        });
        player.video.addEventListener('pause', () => this.stopAnalysis());
        for (const event of ['seeked','playing']) player.video.addEventListener(event, () => this.refresh());
        this.stop();
    }

    hideMenu() {
        this.player.overflowMenu?.classList.add('hidden');
        this.player.startOverlayTimer();
    }

    notice(text) {
        clearTimeout(this.noticeTimeout);
        this.message.textContent = text;
        this.message.hidden = false;
        this.noticeTimeout = setTimeout(() => { this.message.hidden = true; }, 3600);
    }

    begin() {
        const p = this.player, c = p.content;
        if (!c || c.id == null) return;
        this.item = c;
        this.movie = c.type === 'movie';
        this.key = ['episode','series'].includes(c.type) ? PlaybackCues.key(p.app?.currentUser?.id,c) : null;
        if (this.matcher?.key && this.matcher.key !== this.key) this.matcher.reset();
        if (this.key) {
            try {
                this.learning = localStorage.getItem(this.key+'.learn') === '1';
                const range = JSON.parse(localStorage.getItem(this.key) || 'null');
                if (PlaybackCues.valid(range, Infinity)) this.manual = range;
            } catch { /* Private browsing or invalid local preference. */ }
        }
        this.updateMenu();
    }

    stop() {
        this.stopAnalysis();
        this.session = (this.session || 0) + 1;
        this.key = this.item = this.draft = this.dismissed = this.detected = this.manual = null;
        this.chapters = this.reader = this.chapterDuration = null;
        this.markers = {};
        this.movie = this.finished = this.saving = this.learning = this.unavailable = false;
        clearTimeout(this.noticeTimeout);
        this.message.hidden = true;
        this.draw(null);
        this.updateMenu();
    }

    updateMenu() {
        this.edit.hidden = !this.key;
        this.edit.textContent = this.draft != null ? 'Cancel marking' : 'Set intro start';
        this.clear.hidden = !this.key || !this.manual;
        this.learn.hidden = !this.key || !this.matcher || !window.IntroMatch.supported(this.player.video);
        this.learn.setAttribute('aria-pressed', String(this.learning));
        this.learn.querySelector('span').textContent = this.learning ? 'On' : 'Off';
    }

    ready() {
        const p = this.player, v = p.video;
        return !!this.item && this.item === p.content && v.readyState >= 2 &&
            !v.error && !v.ended && !v.seeking && !p.pendingReplacement &&
            !p.progressScrubbing && !Number.isFinite(p.pendingSeekProgress) && !p.audioSwitching;
    }

    draw(kind) {
        if (kind === this.kind && this.action.disabled === !!this.saving) return;
        this.kind = kind;
        this.root.hidden = !kind;
        this.action.disabled = !!this.saving;
        this.close.hidden = !!this.saving;
        if (!kind) return;
        this.action.setAttribute('data-action', kind);
        this.label.textContent = kind === 'done' ? (this.saving ? 'Saving…' : 'Mark as watched') :
            kind === 'set' ? 'Set intro end' : 'Skip intro';
        this.close.setAttribute('aria-label',kind === 'set' ? 'Cancel marking' : 'Dismiss');
    }

    refresh() {
        this.updateMenu();
        this.update(this.player.getCurrentPlaybackTime(), this.player.getPlaybackDuration());
    }

    update(at,duration) {
        if (!this.ready() || !Number.isFinite(duration) || duration<=0) return this.draw(null);
        const p=this.player;
        const chapters=p.audioProbeInfo?.chapters;
        if (chapters!==this.chapters || duration!==this.chapterDuration) {
            this.chapters=chapters;
            this.chapterDuration=duration;
            this.markers=PlaybackCues.markers(chapters,duration);
        }
        const range=this.markers.intro ?? this.manual ?? this.detected;
        let kind=null;
        if (this.movie) {
            const c=this.item;
            if (c.sourceId && !this.finished && !window.Watched?.has(c.sourceId,'movie',c.id) &&
                PlaybackCues.canFinish(at,duration,this.markers.credits)) kind='done';
        } else if (['episode','series'].includes(this.item.type)) {
            if (this.draft!=null) kind='set';
            else if (PlaybackCues.valid(range,duration) && at>=range.start && at<range.end-0.25) {
                kind='skip';
                this.target=range.end;
            }
            this.checkAnalysis(at,range);
        }
        if (!kind) this.dismissed=null;
        const blocked=p.captionsMenuOpen || (p.overflowMenu && !p.overflowMenu.classList.contains('hidden')) ||
            p.nextEpisodeShowing;
        this.draw(blocked || this.dismissed===kind ? null : kind);
    }

    async activate() {
        const kind=this.kind, p=this.player, c=this.item;
        if (!kind || this.saving) return;
        this.refresh();
        if (kind!==this.kind) return;
        if (kind==='skip') {
            this.draw(null);
            await p.seekToContentTime(this.target);
        } else if (kind==='set') {
            const range={start:this.draft,end:p.getCurrentPlaybackTime()};
            if (!PlaybackCues.valid(range,p.getPlaybackDuration())) {
                this.notice('Set the end between 4 seconds and 4 minutes after the start.');
                return;
            }
            try { localStorage.setItem(this.key,JSON.stringify(range)); }
            catch { this.notice('Storage is unavailable in this browser.'); return; }
            this.manual=range;
            this.draft=null;
            this.notice('Intro saved for this season.');
            this.refresh();
        } else if (kind==='done') {
            const session=this.session;
            this.saving=true;
            this.draw('done');
            try {
                const answer=await window.API.request('POST','/history/watched',
                    {sourceId:c.sourceId,type:'movie',id:c.id,watched:true});
                if (session!==this.session) return;
                if (answer?.watched!==true) throw Error('Save failed');
                this.finished=true;
                window.Watched?.record(c.sourceId,'movie',c.id);
                this.notice('Movie marked as watched.');
            } catch {
                if (session===this.session) this.notice('Could not save. Try again.');
            } finally {
                if (session===this.session) { this.saving=false; this.refresh(); }
            }
        }
    }

    stopAnalysis() {
        this.cancelAnalysis?.();
        this.cancelAnalysis=null;
    }

    checkAnalysis(at,range) {
        const p=this.player;
        if (!this.learning || !this.key || !this.matcher || range || this.unavailable ||
            !window.IntroMatch.supported(p.video) || this.draft!=null || at>=360 ||
            p.video.paused || p.video.readyState<3 || document.hidden) {
            if (this.cancelAnalysis) this.stopAnalysis();
            return;
        }
        if (this.cancelAnalysis || at<0.75) return;
        this.reader ||= this.matcher.episode(this.key,String(this.item.id));
        const session=this.session;
        try {
            this.cancelAnalysis=window.IntroMatch.listen(p.video,()=>p.getCurrentPlaybackTime(),this.reader,range=>{
                if (session!==this.session) return;
                this.stopAnalysis();
                if (range) this.detected=range;
                else this.unavailable=true;
                this.refresh();
            });
        } catch {
            this.unavailable=true;
        }
    }
}
if (typeof module!=='undefined') module.exports=PlaybackCues;
if (typeof window!=='undefined') window.PlaybackCues=PlaybackCues;
