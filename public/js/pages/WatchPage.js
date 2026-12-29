/**
 * Watch Page Controller
 * Handles VOD (Movies/Series) playback with streaming service-style UI
 */

class WatchPage {
    constructor(app) {
        this.app = app;

        // Video elements
        this.video = document.getElementById('watch-video');
        this.overlay = document.getElementById('watch-overlay');

        // iOS: ensure inline playback (not fullscreen by default)
        if (this.video) {
            this.video.setAttribute('playsinline', '');
            this.video.setAttribute('webkit-playsinline', '');
        }

        // Top bar
        this.backBtn = document.getElementById('watch-back-btn');
        this.titleEl = document.getElementById('watch-title');
        this.subtitleEl = document.getElementById('watch-subtitle');

        // Controls
        this.centerPlayBtn = document.getElementById('watch-center-play');
        this.playPauseBtn = document.getElementById('watch-play-pause');
        this.skipBackBtn = document.getElementById('watch-skip-back');
        this.skipFwdBtn = document.getElementById('watch-skip-fwd');
        this.muteBtn = document.getElementById('watch-mute');
        this.volumeSlider = document.getElementById('watch-volume');
        this.fullscreenBtn = document.getElementById('watch-fullscreen');
        this.overflowMenu = document.getElementById('watch-overflow-menu');
        this.audioMenu = document.getElementById('watch-audio-menu');
        this.audioSelect = document.getElementById('watch-audio-track');
        this.progressSlider = document.getElementById('watch-progress');
        this.timeCurrent = document.getElementById('watch-time-current');
        this.timeTotal = document.getElementById('watch-time-total');
        this.scrollHint = document.getElementById('watch-scroll-hint');
        this.loadingSpinner = document.getElementById('watch-loading');

        // Next episode
        this.nextEpisodePanel = document.getElementById('watch-next-episode');
        this.nextEpisodeTitle = document.getElementById('next-episode-title');
        this.nextCountdown = document.getElementById('next-countdown');
        this.nextPlayNowBtn = document.getElementById('next-play-now');
        this.nextCancelBtn = document.getElementById('next-cancel');

        // Details section
        this.posterEl = document.getElementById('watch-poster');
        this.contentTitleEl = document.getElementById('watch-content-title');
        this.yearEl = document.getElementById('watch-year');
        this.ratingEl = document.getElementById('watch-rating');
        this.durationEl = document.getElementById('watch-duration');
        this.descriptionEl = document.getElementById('watch-description');
        this.playBtn = document.getElementById('watch-play-btn');
        this.playBtnText = document.getElementById('watch-play-btn-text');
        this.favoriteBtn = document.getElementById('watch-favorite-btn');

        // Recommended / Episodes
        this.recommendedSection = document.getElementById('watch-recommended');
        this.recommendedGrid = document.getElementById('watch-recommended-grid');
        this.episodesSection = document.getElementById('watch-episodes');
        this.seasonsContainer = document.getElementById('watch-seasons');

        // Captions
        this.captionsBtn = document.getElementById('watch-captions-btn');
        this.captionsMenu = document.getElementById('watch-captions-menu');
        this.captionsList = document.getElementById('watch-captions-list');
        this.captionsSelect = document.getElementById('watch-subtitles-select');

        // Transcode Status
        this.transcodeStatusEx = document.getElementById('watch-transcode-status');
        this.qualityBadgeEl = document.getElementById('watch-quality-badge');

        // State
        this.hls = null;
        this.content = null;
        this.contentType = null; // 'movie' or 'series'
        this.seriesInfo = null;
        this.currentSeason = null;
        this.currentEpisode = null;
        this.isFavorite = false;
        this.returnPage = null;
        this.captionsMenuOpen = false;

        // Overlay timer
        this.overlayTimeout = null;
        this.overlayVisible = true;

        // Next episode
        this.nextEpisodeTimeout = null;
        this.nextEpisodeCountdown = 10;
        this.nextEpisodeInterval = null;
        this.nextEpisodeShowing = false;
        this.nextEpisodeDismissed = false;

        // Watch history
        this.historyInterval = null;

        this.init();
    }

    init() {
        if (window.PlaybackCues && document.getElementById('watch-cue')) this.cues = new window.PlaybackCues(this);

        // iOS Safari: detect and compensate for floating bottom toolbar
        const updateIosUiBottom = () => {
            let uiBottom = 0;
            if (window.visualViewport) {
                const vv = window.visualViewport;
                uiBottom = Math.max(0, window.innerHeight - (vv.height + vv.offsetTop));
            }
            document.documentElement.style.setProperty('--ios-ui-bottom', uiBottom + 'px');
        };

        updateIosUiBottom();

        if (window.visualViewport) {
            window.visualViewport.addEventListener('resize', updateIosUiBottom);
            window.visualViewport.addEventListener('scroll', updateIosUiBottom);
        } else {
            window.addEventListener('resize', updateIosUiBottom);
        }

        // Apply safe area + iOS toolbar padding to overlay
        if (this.overlay) {
            this.overlay.style.paddingBottom = 'calc(env(safe-area-inset-bottom, 0px) + var(--ios-ui-bottom, 0px) + 12px)';
        }

        // Back button
        this.backBtn?.addEventListener('click', () => this.goBack());

        // Play/Pause
        this.centerPlayBtn?.addEventListener('click', () => this.togglePlay());
        this.playPauseBtn?.addEventListener('click', () => this.togglePlay());
        this.video?.addEventListener('click', () => this.togglePlay());

        // Skip buttons
        this.skipBackBtn?.addEventListener('click', () => this.skip(-10));
        this.skipFwdBtn?.addEventListener('click', () => this.skip(10));

        // Volume
        this.muteBtn?.addEventListener('click', () => this.toggleMute());
        this.volumeSlider?.addEventListener('input', (e) => this.setVolume(e.target.value));

        // Fullscreen
        this.fullscreenBtn?.addEventListener('click', () => this.toggleFullscreen());

        // Picture-in-Picture
        const pipBtn = document.getElementById('watch-pip');
        pipBtn?.addEventListener('click', () => this.togglePictureInPicture());

        // Overflow Menu
        const overflowBtn = document.getElementById('watch-overflow');
        const overflowMenu = this.overflowMenu;
        const closeOverflowMenu = () => {
            overflowMenu?.classList.add('hidden');
            this.cues?.refresh();
            this.startOverlayTimer();
        };

        overflowBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            overflowMenu?.classList.toggle('hidden');
            this.cues?.refresh();
            this.showOverlay();
            if (overflowMenu && !overflowMenu.classList.contains('hidden')) {
                this.closeCaptionsMenu();
                this.updateCaptionsTracks();
                this.probeAudioOnDemand();
            }
        });

        this.audioSelect?.addEventListener('change', (event) => this.selectAudioTrack(Number(event.currentTarget.value)));
        ['addtrack', 'removetrack', 'change'].forEach(event => {
            this.video?.audioTracks?.addEventListener?.(event, () => this.updateAudioMenu());
        });

        // Copy Stream URL
        const copyUrlBtn = document.getElementById('watch-copy-url');
        copyUrlBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.copyStreamUrl();
            closeOverflowMenu();
        });

        // Close overflow menu when clicking outside
        document.addEventListener('click', (e) => {
            if (overflowMenu && !overflowMenu.classList.contains('hidden') &&
                !overflowMenu.contains(e.target) && e.target !== overflowBtn) {
                closeOverflowMenu();
            }
        });

        // Progress bar
        // A held range input must stay visible until release. Hiding it can
        // commit the seek early and turn pointerup into a click on the video.
        const finishScrub = () => {
            if (!this.progressScrubbing) return;
            this.progressScrubbing = false;
            this.startOverlayTimer();
        };
        this.progressSlider?.addEventListener('pointerdown', event => {
            if (event.button !== 0 || !event.isPrimary) return;
            this.progressScrubbing = true;
            this.showOverlay();
        });
        for (const event of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) {
            this.progressSlider?.addEventListener(event, finishScrub);
        }
        this.progressSlider?.addEventListener('input', e => {
            this.progressScrubbing = true;
            this.timeCurrent.textContent = this.formatTime(this.getPlaybackDuration() * Number(e.target.value) / 100);
        });
        this.progressSlider?.addEventListener('change', e => {
            finishScrub();
            this.seek(e.target.value);
        });

        // Video events
        this.video?.addEventListener('timeupdate', () => this.updateProgress());
        this.video?.addEventListener('loadedmetadata', () => this.onMetadataLoaded());
        this.video?.addEventListener('play', () => this.onPlay());
        this.video?.addEventListener('pause', () => this.onPause());
        this.video?.addEventListener('ended', () => this.onEnded());
        this.video?.addEventListener('error', (e) => this.onError(e));
        this.video?.addEventListener('waiting', () => this.showLoading());
        this.video?.addEventListener('canplay', () => this.hideLoading());

        // Overlay auto-hide + click to toggle play
        const watchSection = document.querySelector('.watch-video-section');
        watchSection?.addEventListener('mousemove', () => this.showOverlay());
        watchSection?.addEventListener('touchstart', () => this.showOverlay());
        watchSection?.addEventListener('click', (e) => {
            this.showOverlay();
            // Only toggle play if clicking on video area (not controls)
            if (e.target === this.video || e.target === watchSection ||
                e.target.classList.contains('watch-overlay') || e.target === this.overlay) {
                this.togglePlay();
            }
        });

        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => this.handleKeyboard(e));

        // Details section buttons
        this.playBtn?.addEventListener('click', () => this.scrollToVideo());
        this.favoriteBtn?.addEventListener('click', () => this.toggleFavorite());

        // Next episode buttons
        this.nextPlayNowBtn?.addEventListener('click', () => this.playNextEpisode());
        this.nextCancelBtn?.addEventListener('click', () => this.cancelNextEpisode());

        // Captions toggle
        this.captionsBtn?.addEventListener('click', (e) => {
            e.stopPropagation();
            closeOverflowMenu();
            this.toggleCaptionsMenu();
            this.cues?.refresh();
        });

        // Close captions menu when clicking outside
        document.addEventListener('click', (e) => {
            if (this.captionsMenuOpen && !this.captionsMenu?.contains(e.target) && e.target !== this.captionsBtn) {
                this.closeCaptionsMenu();
            }
        });

        // Hide scroll hint after scrolling
        const watchPage = document.getElementById('page-watch');
        watchPage?.addEventListener('scroll', () => {
            if (watchPage.scrollTop > 50) {
                this.scrollHint?.classList.add('hidden');
            } else {
                this.scrollHint?.classList.remove('hidden');
            }
        });
    }

    /**
     * Main entry point - play content
     * @param {Object} content - Movie or episode info
     * @param {string} streamUrl - Stream URL
     */
    async play(content, streamUrl) {
        this.stop();
        this.sourceDuration = 0;
        this.content = content;
        this.contentType = content.type;
        this.seriesInfo = content.seriesInfo || null;
        this.currentSeason = content.currentSeason ?? null;
        this.currentEpisode = content.currentEpisode || null;
        this.resumeTime = content.resumeTime || 0;
        this.containerExtension = content.containerExtension || 'mp4';
        this.returnPage = content.type === 'movie' ? 'movies' : 'series';

        // Stop any Live TV playback before starting movie/series
        this.app?.player?.stop?.();

        // Reset state
        this.cancelNextEpisode();
        this.nextEpisodeDismissed = false;

        // Navigate to watch page
        this.app.navigateTo('watch', true);

        // Scroll to top
        document.getElementById('page-watch')?.scrollTo(0, 0);

        // Update title bar
        this.titleEl.textContent = content.title || '';
        this.subtitleEl.textContent = content.subtitle || '';

        // Load video
        const loading = this.loadVideo(streamUrl);
        const generation = this.playbackGeneration;
        await loading;
        if (this.playbackGeneration !== generation) return;

        // Show Now Playing indicator in navbar
        this.showNowPlaying(content.title);

        // Populate details section
        this.renderDetails();

        // Load recommended (movies) or episodes (series)
        if (content.type === 'movie') {
            this.episodesSection?.classList.add('hidden');
            this.recommendedSection?.classList.remove('hidden');
            await this.loadRecommended(content.sourceId, content.categoryId);
        } else {
            this.recommendedSection?.classList.add('hidden');
            this.episodesSection?.classList.remove('hidden');
            this.renderEpisodes();
        }

        // Check favorite status
        await this.checkFavorite();
        // Show overlay initially
        this.showOverlay();

        // Start watch history tracking
        this.startHistoryTracking();
    }

    /**
     * Show Now Playing indicator in navbar
     */
    showNowPlaying(title) {
        const indicator = document.getElementById('now-playing-indicator');
        const textEl = document.getElementById('now-playing-text');
        if (indicator && textEl) {
            textEl.textContent = title || 'Now Playing';
            indicator.classList.remove('hidden');
        }
    }

    /**
     * Hide Now Playing indicator in navbar
     */
    hideNowPlaying() {
        const indicator = document.getElementById('now-playing-indicator');
        if (indicator) {
            indicator.classList.add('hidden');
        }
    }

    /**
     * Start a HLS transcode session
     */
    async startTranscodeSession(url, options = {}) {
        const generation = this.playbackGeneration;
        this.playbackSessions ||= new PlaybackSessions(false);
        const sessionOptions = { seekOffset: this.resumeTime, ...options };
        try {
            const session = await this.playbackSessions.create(url, sessionOptions);
            if (generation !== this.playbackGeneration) return null;
            this.currentSessionId = session.sessionId;
            this.playbackTimeOffset = Number(sessionOptions.seekOffset) || 0;
            this.resumeTime = 0;
            if (sessionOptions.dualAudio) sessionOptions.dualAudio = session.dualAudio === true;
            this.currentTranscodeOptions = sessionOptions;
            return session.playlistUrl;
        } catch (error) {
            if (error.name !== 'AbortError' && generation === this.playbackGeneration) {
                if (sessionOptions.dualAudio) {
                    return this.startTranscodeSession(url, { ...sessionOptions, dualAudio: false });
                }
                this.stopTranscodeSession();
                console.error('Unable to start playback:', error.message);
                this.updateTranscodeStatus('error', 'Unable to start playback');
                this.loadingSpinner?.classList.remove('show');
            }
            return null;
        }
    }

    stopTranscodeSession() {
        this.playbackSessions?.stop();
        this.currentSessionId = null;
        this.playbackTimeOffset = 0;
    }

    async updateTranscodeStatus(mode, text) {
        if (!this.transcodeStatusEx) return;

        this.transcodeStatusEx.className = 'transcode-status'; // Reset classes

        if (mode === 'hidden') {
            this.transcodeStatusEx.classList.add('hidden');
            return;
        }

        this.transcodeStatusEx.textContent = text || mode;
        this.transcodeStatusEx.classList.add(mode);

        // Ensure it's visible
        this.transcodeStatusEx.classList.remove('hidden');
    }

    /**
     * Get quality label from video height
     */
    getQualityLabel(height) {
        if (height >= 2160) return '4K';
        if (height >= 1440) return '1440p';
        if (height >= 1080) return '1080p';
        if (height >= 720) return '720p';
        if (height >= 480) return '480p';
        if (height > 0) return `${height}p`;
        return null;
    }

    /**
     * Update quality badge display
     */
    updateQualityBadge() {
        if (!this.qualityBadgeEl) return;

        if (this.currentStreamInfo?.height > 0) {
            this.qualityBadgeEl.textContent = this.getQualityLabel(this.currentStreamInfo.height);
            this.qualityBadgeEl.classList.remove('hidden');
        } else {
            this.qualityBadgeEl.classList.add('hidden');
        }
    }

    async loadVideo(url) {
        // Store the URL for copy functionality
        this.currentUrl = url;

        // Stop any existing playback
        const knownDuration = this.sourceDuration;
        this.stop();
        this.cues?.begin();
        this.setSourceDuration(VodDuration.firstValid(VodDuration.fromContent(this.content || {}), knownDuration));
        const playbackGeneration = this.playbackGeneration;
        const program = this.content?.program ?? this.content?.data?.program ?? null;
        let probeInfo = null;

        // Show loading spinner
        this.showLoading();

        // Get settings for proxy/transcode
        let settings = {};
        try {
            settings = await API.settings.get();
        } catch (e) {
            console.warn('Could not load settings');
        }

        if (this.playbackGeneration !== playbackGeneration) return;
        // Detect stream type
        const looksLikeHls = url.includes('.m3u8') || url.includes('m3u8');
        this.inputIsHls = looksLikeHls;
        const userAgent = settings.userAgentPreset === 'custom' ? settings.userAgentCustom : settings.userAgentPreset;
        const probeOptions = { program, userAgent: userAgent || '' };
        this.audioProbeOptions = probeOptions;
        const isRawTs = url.includes('.ts') && !url.includes('.m3u8');
        const isDirectVideo = url.includes('.mp4') || url.includes('.mkv') || url.includes('.avi');

        // Priority 0: Auto Transcode (Smart) - probe first, then decide
        if (settings.autoTranscode) {
            console.log('[WatchPage] Auto Transcode enabled. Probing stream...');
            try {
                const info = await (this.playbackProbe ||= new PlaybackProbe(fetch)).read(url, probeOptions);
                if (this.playbackGeneration !== playbackGeneration) return;
                probeInfo = info;
                this.rememberTrackProbe(info, url);
                this.setSourceDuration(info.duration);
                console.log(`[WatchPage] Probe result: video=${info.video}, audio=${info.audio}, ${info.width}x${info.height}, compatible=${info.compatible}`);

                // Store early probe info for quality display
                this.currentStreamInfo = info;
                this.updateQualityBadge();

                if (info.needsTranscode || settings.upscaleEnabled) {
                    console.log(`[WatchPage] Auto: Using HLS transcode session (${settings.upscaleEnabled ? 'Upscaling' : 'Incompatible audio/video'})`);

                    // Heuristic: If video is h264/compat, copy video. Usage: Audio fix. 
                    // BUT: If upscaling is enabled, we MUST encode.
                    const videoMode = (info.video && info.video.includes('h264') && !settings.upscaleEnabled) ? 'copy' : 'encode';
                    const statusText = videoMode === 'copy' ? 'Transcoding (Audio)' : (settings.upscaleEnabled ? 'Upscaling' : 'Transcoding (Video)');
                    const statusMode = settings.upscaleEnabled ? 'upscaling' : 'transcoding';

                    this.updateTranscodeStatus(statusMode, statusText);
                    if (this.playbackGeneration !== playbackGeneration) return;
                    const playlistUrl = await this.startTranscodeSession(url, {
                        program,
                        videoMode,
                        dualAudio: !program && this.containerExtension === 'mkv' && videoMode === 'copy' &&
                            info.video === 'h264' && info.audioTracks?.length === 2 &&
                            info.audioTracks.every(track => track.codec === 'aac' && track.channels === 2),
                        seekOffset: this.resumeTime, // Ensure seekOffset is passed
                        videoCodec: info.video,
                        audioCodec: info.audio,
                        audioChannels: info.audioChannels,
                        videoHeight: info.height
                    });
                    if (!playlistUrl || this.playbackGeneration !== playbackGeneration) return;
                    this.playHls(playlistUrl);
                    this.setVolumeFromStorage();
                    return;
                } else if (info.needsRemux) {
                    console.log('[WatchPage] Auto: Using seekable remux session');
                    this.updateTranscodeStatus('remuxing', 'Remux (Auto)');
                    await this.playRemuxSession(url, info, program, playbackGeneration);
                    return;
                }
                // Compatible - fall through to normal playback
                console.log('[WatchPage] Auto: Using normal playback (compatible)');
            } catch (err) {
                if (err.name === 'AbortError') return;
                console.warn('[WatchPage] Probe failed, using normal playback:', err.message);
                // Continue with normal playback on probe failure
            }
        }

        if (this.playbackGeneration !== playbackGeneration) return;
        // Priority 1: Force Video Transcode (Full) or Upscaling
        if (settings.forceVideoTranscode || settings.upscaleEnabled) {
            const statusText = settings.upscaleEnabled ? 'Upscaling' : 'Transcoding (Video)';
            const statusMode = settings.upscaleEnabled ? 'upscaling' : 'transcoding';
            console.log(`[WatchPage] ${statusText} enabled. Starting session (encode)...`);
            this.updateTranscodeStatus(statusMode, statusText);
            if (this.playbackGeneration !== playbackGeneration) return;
            const playlistUrl = await this.startTranscodeSession(url, {
                program,
                videoMode: 'encode',
                seekOffset: this.resumeTime
            });
            if (!playlistUrl || this.playbackGeneration !== playbackGeneration) return;
            this.playHls(playlistUrl);
            this.setVolumeFromStorage();
            return;
        }

        if (settings.forceTranscode) {
            console.log('[WatchPage] Force Audio Transcode enabled. Starting session (copy)...');
            this.updateTranscodeStatus('transcoding', 'Transcoding (Audio)');

            // Probe to get video codec for HEVC tag handling
            let videoCodec = 'unknown';
            try {
                const info = await (this.playbackProbe ||= new PlaybackProbe(fetch)).read(url, probeOptions);
                if (this.playbackGeneration !== playbackGeneration) return;
                videoCodec = info.video;
                this.rememberTrackProbe(info, url);
            } catch (e) { if (e.name === 'AbortError') return; console.warn('Probe failed for force audio, assuming h264'); }

            if (this.playbackGeneration !== playbackGeneration) return;
            const playlistUrl = await this.startTranscodeSession(url, {
                program,
                videoMode: 'copy',
                videoCodec,
                seekOffset: this.resumeTime
            });
            if (!playlistUrl || this.playbackGeneration !== playbackGeneration) return;
            this.playHls(playlistUrl);
            this.setVolumeFromStorage();
            return;
        }

        // Priority 2: Force Remux for raw TS streams
        if ((settings.forceRemux && isRawTs) || (program !== null && !looksLikeHls)) {
            console.log('[WatchPage] Force Remux enabled');
            this.updateTranscodeStatus('remuxing', settings.forceRemux ? 'Remux (Force)' : 'Remux (Program)');
            if (!probeInfo) {
                try {
                    probeInfo = await (this.playbackProbe ||= new PlaybackProbe(fetch)).read(url, probeOptions);
                } catch (error) {
                    if (error.name === 'AbortError') return;
                    console.warn('[WatchPage] Remux probe failed:', error.message);
                }
            }
            if (this.playbackGeneration !== playbackGeneration) return;
            await this.playRemuxSession(url, probeInfo, program, playbackGeneration);
            return;
        }

        // Determine if proxy is needed
        const proxyRequiredDomains = ['pluto.tv'];
        const needsProxy = settings.forceProxy || proxyRequiredDomains.some(domain => url.includes(domain));
        const finalUrl = needsProxy ? `/api/proxy/stream?url=${encodeURIComponent(url)}` : url;

        console.log('[WatchPage] Playing:', { url, needsProxy, looksLikeHls });

        // Use HLS.js for HLS streams
        if (looksLikeHls && Hls.isSupported()) {
            this.updateTranscodeStatus('direct', 'Direct HLS');
            this.playHls(finalUrl);
        } else {
            // Direct playback for mp4/mkv/avi
            this.updateTranscodeStatus('direct', 'Direct Play');
            this.getCaptionTracks().useNative({ allowProbe: !looksLikeHls });
            this.video.src = finalUrl;
            this.video.play().catch(e => {
                if (e.name !== 'AbortError') console.error('[WatchPage] Autoplay error:', e);
            });
        }

        this.setVolumeFromStorage();
    }

    /** Start a seekable VOD session without re-encoding compatible video. */
    async playRemuxSession(url, info, program, generation) {
        this.rememberTrackProbe(info, url);
        const playlist = await this.startTranscodeSession(url, {
            program, videoMode: 'copy', seekOffset: this.resumeTime,
            videoCodec: info?.video, audioCodec: info?.audio,
            audioChannels: info?.audioChannels, videoHeight: info?.height
        });
        if (!playlist || this.playbackGeneration !== generation) return;
        this.playHls(playlist);
        this.setVolumeFromStorage();
    }

    playHls(url, { autoplay = true, startPosition = 0, retryEarlier = null } = {}) {
        if (this.hls) {
            this.captionTracks?.captureRemoteSelection();
            this.hls.destroy();
        }

        this.hls = new Hls({
            maxBufferLength: 30,
            maxMaxBufferLength: 60,
            ...(this.currentSessionId ? { startPosition } : {}),
            startLevel: -1,
            enableWorker: true,
            renderTextTracksNatively: false,
        });

        const hls = this.hls, generation = this.playbackGeneration;
        const embeddedTrack = this.currentSessionId && this.currentTranscodeOptions?.dualAudio
            ? (this.currentTranscodeOptions.audioTrack ?? 0) : null;
        this.audioRecovery?.dispose();
        this.audioRecovery = new HlsAudioRecovery(hls, this.video, Hls.Events,
            () => this.hls === hls && this.playbackGeneration === generation,
            { beforeRecovery: () => this.getCaptionTracks().prepareMediaRecovery() });
        this.getCaptionTracks().setTimeOffset(this.currentSessionId ? this.playbackTimeOffset : 0);
        this.getCaptionTracks().bindHls(hls, Hls.Events);
        if (embeddedTrack !== null && Hls.Events.AUDIO_TRACK_SWITCHED && Hls.Events.BUFFER_FLUSHING) {
            // On the first switch away from muxed audio, HLS.js can retain
            // samples from the old language before and after the playhead.
            // Flush only audio when the new rendition is ready to append.
            hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_, data) => {
                if (this.hls !== hls || this.playbackGeneration !== generation) return;
                if (hls.audioTracks?.[data.id]?.url) {
                    hls.trigger(Hls.Events.BUFFER_FLUSHING, { startOffset: 0, endOffset: Infinity, type: 'audio' });
                }
            });
        }
        for (const event of [Hls.Events.AUDIO_TRACKS_UPDATED, Hls.Events.AUDIO_TRACK_SWITCHED]) {
            if (event) hls.on(event, () => { if (this.hls === hls) this.updateAudioMenu(); });
        }
        if (startPosition > 0 && Hls.Events.BUFFER_APPENDED) {
            // A copy can start with audio only. A paused element cannot advance
            // across that gap by itself, so seek once to a decodable frame.
            const positionVideo = () => {
                if (this.hls !== hls || this.playbackGeneration !== generation) return;
                const ranges = this.video.buffered;
                for (let i = 0; i < ranges.length; i++) {
                    if (ranges.end(i) <= startPosition) continue;
                    hls.off(Hls.Events.BUFFER_APPENDED, positionVideo);
                    if (retryEarlier && ranges.start(i) > startPosition + 0.25) {
                        // A long GOP left the requested frame before the first buffered video.
                        queueMicrotask(() => {
                            if (this.hls === hls && this.playbackGeneration === generation) retryEarlier();
                        });
                        return;
                    }
                    const target = Math.max(startPosition, ranges.start(i));
                    if (this.video.currentTime < target) this.video.currentTime = target;
                    return;
                }
            };
            hls.on(Hls.Events.BUFFER_APPENDED, positionVideo);
        }
        this.hls.loadSource(url);
        this.hls.attachMedia(this.video);

        this.hls.on(Hls.Events.MANIFEST_PARSED, () => {
            if (this.hls !== hls || this.playbackGeneration !== generation) return;
            this.updateAudioMenu();
            if (!autoplay) return;
            this.video.play().catch(e => {
                if (e.name !== 'AbortError') console.error('[WatchPage] Autoplay error:', e);
            });
        });

        this.hls.on(Hls.Events.LEVEL_LOADED, (event, data) => {
            if (this.hls !== hls || this.playbackGeneration !== generation) return;
            // A partial playlist is not the movie's total. Only learn an unknown duration at ENDLIST.
            const duration = Number(data?.details?.totalduration);
            if (this.currentSessionId && !this.sourceDuration && data?.details?.live === false && Number.isFinite(duration) && duration > 0) {
                this.setSourceDuration((this.playbackTimeOffset || 0) + duration);
            }
        });

        this.hls.on(Hls.Events.ERROR, (event, data) => {
            if (this.hls !== hls || this.playbackGeneration !== generation) return;
            const audioFailure = data.context?.type === 'audioTrack' || data.frag?.type === 'audio';
            if (data.fatal && audioFailure && embeddedTrack !== null) {
                // HLS stops loading on fatal errors. Resume the embedded stream once
                // its error handlers finish, without requesting a new provider session.
                queueMicrotask(() => {
                    if (this.hls !== hls || this.playbackGeneration !== generation) return;
                    this.currentTranscodeOptions.audioTrack = embeddedTrack;
                    hls.audioTrack = embeddedTrack;
                    hls.startLoad(this.video.currentTime);
                    this.updateAudioMenu();
                    this.updateTranscodeStatus('error', 'Audio switch failed. Previous track restored.');
                });
                return;
            }
            const mediaError = data.type === Hls.ErrorTypes.MEDIA_ERROR;
            const needsRecovery = mediaError && (data.fatal || ['bufferAppendError', 'bufferAppendingError', 'fragParsingError'].includes(data.details));
            if (needsRecovery && this.audioRecovery.requestRecovery('media error')) return;
            if (data.fatal) {
                console.error('[WatchPage] HLS fatal error:', data);
                // Try proxy on CORS error (only if not already proxied/transcoded)
                // Note: Transcoded streams are local, so no CORS issues usually
                if (!url.startsWith('/api/') && (data.type === Hls.ErrorTypes.NETWORK_ERROR)) {
                    console.log('[WatchPage] Retrying via proxy...');
                    this.playHls(`/api/proxy/stream?url=${encodeURIComponent(this.currentUrl)}`, { autoplay });
                } else {
                    this.hls.destroy();
                    this.stopTranscodeSession();
                }
            }
        });
    }

    setVolumeFromStorage() {
        const savedVolume = localStorage.getItem('nodecast-volume') || '80';
        this.video.volume = parseInt(savedVolume) / 100;
        if (this.volumeSlider) this.volumeSlider.value = savedVolume;
    }

    getRemuxUrl(url, audioCodecs = [], program = null) {
        const selection = program == null ? '' : '&program=' + encodeURIComponent(program);
        return `/api/remux?url=${encodeURIComponent(url)}&audioCodecs=${encodeURIComponent(audioCodecs.join(','))}${selection}`;
    }

    stop() {
        this.cues?.stop();
        // Ignore a pending seek before clearing its flags and changing the playback generation.
        this.stopHistoryTracking();
        this.saveProgress({ final: true });
        this.pendingReplacement = null;
        this.playbackProbe?.cancel();
        this.playbackGeneration = (this.playbackGeneration || 0) + 1;
        this.audioRecovery?.dispose();
        this.audioRecovery = null;
        this.sourceDuration = 0;
        this.durationReady = false;
        this.pendingSeekProgress = null;
        this.progressScrubbing = false;
        this.audioProbeInfo = null;
        this.audioProbeOptions = null;
        this.audioProbePending = false;
        this.audioSwitching = false;
        this.currentTranscodeOptions = null;
        if (this.timeTotal) {
            this.timeTotal.textContent = '';
            this.timeTotal.classList.add('hidden');
        }
        if (this.durationEl) this.durationEl.textContent = '';

        // Cleanup transcode session if exists
        this.stopTranscodeSession();
        this.updateTranscodeStatus('hidden');

        // Hide quality badge
        this.currentStreamInfo = null;
        if (this.qualityBadgeEl) {
            this.qualityBadgeEl.classList.add('hidden');
        }

        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
        this.getCaptionTracks().reset();
        this.closeCaptionsMenu();
        this.audioMenu?.classList.add('hidden');
        this.overflowMenu?.classList.add('hidden');
        if (this.video) {
            this.video.pause();
            this.video.src = '';
            this.video.load();
        }

        this.hideNowPlaying();
    }

    // === Playback Controls ===

    togglePlay() {
        if (this.video.paused) {
            this.video.play().catch(console.error);
        } else {
            this.video.pause();
        }
    }

    skip(seconds) {
        return this.seekToContentTime(this.getCurrentPlaybackTime() + seconds);
    }

    seek(percent) {
        return this.seekToContentTime(Number(percent) * this.getPlaybackDuration() / 100);
    }

    getCurrentPlaybackTime() {
        if (Number.isFinite(this.pendingSeekProgress)) return this.pendingSeekProgress;
        const relative = Number(this.video?.currentTime) || 0;
        return relative + (this.currentSessionId ? this.playbackTimeOffset || 0 : 0);
    }

    isFileRewindOrMultiAudio(target) {
        const file = this.containerExtension === 'mkv' || /\.(?:mkv|mp4)(?:[?#]|$)/i.test(this.currentUrl);
        return file && (target < this.getCurrentPlaybackTime() || this.audioProbeInfo?.audioTracks?.length > 1);
    }

    async seekToContentTime(requestedTime) {
        if (!this.video || this.audioSwitching) return;
        const duration = this.getPlaybackDuration();
        if (!duration || !Number.isFinite(requestedTime)) return;
        const target = Math.max(0, Math.min(requestedTime, Math.max(0, duration - 0.25)));
        if (!this.currentSessionId) { this.video.currentTime = target; return; }
        // Chrome briefly reports HAVE_METADATA during a seek. A second press
        // may still land in buffered media belonging to this same session.
        const relative = target - this.playbackTimeOffset;
        const video = this.video, ranges = video.buffered;
        const tracks = this.currentTranscodeOptions;
        const file = this.isFileRewindOrMultiAudio(target);
        if (this.hls && (tracks?.dualAudio || tracks?.audioTrack != null || file) && !Number.isFinite(this.pendingSeekProgress) &&
            !video.error && (video.readyState >= 2 || (video.readyState === 1 && video.seeking))) {
            for (let i = 0; i < (ranges?.length || 0); i++) {
                const start = ranges.start(i);
                const atStart = i === 0 && relative === 0 && start < 0.1;
                if ((relative >= start || atStart) && relative < ranges.end(i) - 0.25) {
                    video.currentTime = Math.max(relative, start);
                    return;
                }
            }
            // Changing language can flush earlier audio while the local HLS
            // playlist still holds the segments. Let HLS reload those in place.
            if (this.currentTranscodeOptions?.dualAudio && ranges?.length && relative >= 0 &&
                relative < video.currentTime && video.currentTime - relative <= 31 &&
                this.hls.levels?.[this.hls.loadLevel]?.details?.fragments?.some(f =>
                    !f.gap && (relative >= f.start || (relative === 0 && f.start < 0.1)) && relative < f.start + f.duration)) {
                video.currentTime = relative;
                return;
            }
        }
        // The first replacement pauses the element while the new session is negotiated.
        const autoplay = this.pendingReplacement?.autoplay ?? !this.video.paused;
        await this.replacePlaybackSession(target, this.currentTranscodeOptions, { autoplay });
    }

    async replacePlaybackSession(target, options, { autoplay = true, restoreOptions = null, extended = false } = {}) {
        const generation = this.playbackGeneration;
        const keepDirect = restoreOptions && !this.currentSessionId && !this.hls;
        const file = this.isFileRewindOrMultiAudio(target);
        const attempt = this.pendingReplacement = { autoplay };
        this.pendingSeekProgress = target;
        this.updateAudioMenu();
        this.captionTracks?.captureRemoteSelection();
        this.hls?.destroy();
        this.hls = null;
        this.video.pause();
        this.showLoading();
        // A copied stream may only be decodable at the next keyframe. Start
        // one segment earlier, then allow one wider window for long GOPs.
        const copyAudio = options.videoMode === 'copy' && (extended || restoreOptions || options.audioTrack != null || file);
        const startPosition = copyAudio ? Math.min(extended ? 24 : 4, target) : 0;
        const seekOffset = target - startPosition;
        const playReplacement = (url, selected, fallback = null) => {
            const retryEarlier = copyAudio && !extended && seekOffset > 0
                ? () => this.replacePlaybackSession(target, selected, { autoplay, restoreOptions: fallback, extended: true })
                : null;
            this.playHls(url, { autoplay, startPosition, retryEarlier });
        };
        const playlist = await this.startTranscodeSession(this.currentUrl, { ...options, seekOffset });
        if (generation !== this.playbackGeneration || this.pendingReplacement !== attempt) return false;
        if (playlist) {
            this.pendingReplacement = null;
            playReplacement(playlist, options, restoreOptions);
            return true;
        }
        if (keepDirect) {
            // The original element is still attached. A second conversion would
            // fail for the same reason and unnecessarily interrupt direct playback.
            this.pendingReplacement = null;
            this.pendingSeekProgress = null;
            this.hideLoading();
            this.updateTranscodeStatus('error', 'Audio switch failed. Original audio kept.');
            if (autoplay) {
                try { await this.video.play(); }
                catch (error) {
                    if (error.name !== 'AbortError' && generation === this.playbackGeneration) {
                        this.centerPlayBtn?.classList.add('show');
                    }
                }
            }
            return false;
        }
        if (restoreOptions) {
            this.hideLoading();
            this.showLoading();
            const restored = await this.startTranscodeSession(this.currentUrl, { ...restoreOptions, seekOffset });
            if (generation !== this.playbackGeneration || this.pendingReplacement !== attempt) return false;
            if (restored) {
                playReplacement(restored, restoreOptions);
                this.updateTranscodeStatus('error', 'Audio switch failed. Previous track restored.');
                this.pendingReplacement = null;
                return false;
            }
        }
        this.pendingSeekProgress = null;
        this.pendingReplacement = null;
        this.updateAudioMenu();
        return false;
    }

    rememberTrackProbe(info, url, mediaReady = false) {
        this.audioProbeInfo = info?.error ? null : info;
        this.cues?.refresh();
        this.getCaptionTracks().setProbe(info, url, mediaReady);
        this.updateAudioMenu();
    }

    async probeAudioOnDemand() {
        const directHls = this.inputIsHls && !this.currentSessionId;
        if (directHls || this.audioProbeInfo || this.audioProbePending || !this.audioProbeOptions ||
            this.video.readyState < 1 || this.video.audioTracks?.length > 1) return;
        const generation = this.playbackGeneration;
        this.audioProbePending = true;
        try {
            const info = await (this.playbackProbe ||= new PlaybackProbe(fetch)).read(this.currentUrl, this.audioProbeOptions);
            if (generation === this.playbackGeneration) this.rememberTrackProbe(info, this.currentUrl, true);
        } catch (error) {
            if (error.name !== 'AbortError') console.warn('[WatchPage] Unable to inspect audio tracks');
        } finally {
            if (generation === this.playbackGeneration) this.audioProbePending = false;
        }
    }

    getAudioChoices() {
        if (this.currentSessionId && this.currentTranscodeOptions?.dualAudio) {
            return { tracks: this.audioProbeInfo?.audioTracks || [],
                selected: this.currentTranscodeOptions.audioTrack ?? 0, mode: 'dual' };
        }
        if (!this.currentSessionId && this.hls?.audioTracks?.length > 1) {
            const tracks = this.hls.audioTracks.map(track => ({ title: track.name, language: track.lang }));
            return { tracks, selected: this.hls.audioTrack, mode: 'hls' };
        }
        const nativeTracks = !this.currentSessionId && !this.hls ? Array.from(this.video?.audioTracks || []) : [];
        if (nativeTracks.length > 1) {
            const tracks = nativeTracks.map(track => ({ title: track.label, language: track.language }));
            return { tracks, selected: nativeTracks.findIndex(track => track.enabled), mode: 'native' };
        }
        const canSwitchFile = this.currentSessionId || (!this.inputIsHls && typeof Hls !== 'undefined' && Hls.isSupported());
        const tracks = canSwitchFile ? this.audioProbeInfo?.audioTracks || [] : [];
        const selected = this.currentSessionId ? this.currentTranscodeOptions?.audioTrack ?? 0 : Math.max(0, tracks.findIndex(track => track.default));
        return { tracks, selected, mode: 'session' };
    }

    updateAudioMenu() {
        if (!this.audioMenu || !this.audioSelect) return;
        const { tracks, selected, mode } = this.getAudioChoices();
        this.audioMenu.classList.toggle('hidden', tracks.length < 2);
        if (tracks.length < 2) return;
        const languages = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames(['en'], { type: 'language' }) : null;
        const labels = tracks.map((track, index) => {
            if (!track.language || track.language.toLowerCase() === 'und') return track.title || `Track ${index + 1}`;
            let language = track.language;
            try { language = languages?.of(language) || language; } catch { /* Keep the supplied tag. */ }
            if (!track.title) return language;
            return track.title.toLowerCase().includes(language.toLowerCase()) ? track.title : `${language} (${track.title})`;
        });
        this.audioSelect.replaceChildren(...labels.map((label, index) => {
            const option = document.createElement('option');
            option.value = index;
            option.textContent = labels.indexOf(label) === labels.lastIndexOf(label) ? label : `${label} (Track ${index + 1})`;
            return option;
        }));
        this.audioSelect.selectedIndex = selected;
        this.audioSelect.disabled = this.audioSwitching || Number.isFinite(this.pendingSeekProgress) ||
            (mode === 'dual' && this.hls?.audioTracks?.length !== 2);
    }

    async selectAudioTrack(index) {
        if (this.audioSwitching || Number.isFinite(this.pendingSeekProgress)) return;
        const { tracks, selected, mode } = this.getAudioChoices();
        const track = tracks[index];
        if (!track || index === selected) return;
        if (mode === 'dual') {
            if (this.hls?.audioTracks?.length !== 2) return;
            this.hls.audioTrack = index;
            this.currentTranscodeOptions.audioTrack = index;
            this.updateTranscodeStatus('transcoding', 'Transcoding (Audio)');
            this.updateAudioMenu();
            return;
        }
        if (mode === 'hls') { this.hls.audioTrack = index; return; }
        if (mode === 'native') {
            Array.from(this.video.audioTracks).forEach((audio, ordinal) => { audio.enabled = ordinal === index; });
            return;
        }

        const generation = this.playbackGeneration;
        const oldTrack = tracks[selected];
        const info = this.audioProbeInfo;
        const previous = this.currentSessionId ? this.currentTranscodeOptions : {
            program: this.audioProbeOptions?.program,
            videoMode: info.video === 'h264' ? 'copy' : 'encode',
            videoCodec: info.video, videoHeight: info.height,
            audioTrack: oldTrack.index, audioCodec: oldTrack.codec, audioChannels: oldTrack.channels,
        };
        const options = { ...previous, audioTrack: track.index, audioCodec: track.codec, audioChannels: track.channels };
        const autoplay = !this.video.paused;
        const target = this.getCurrentPlaybackTime();
        const wasUpscaling = this.transcodeStatusEx?.classList.contains('upscaling');
        this.audioSwitching = true;
        this.updateTranscodeStatus('transcoding', 'Switching audio…');
        try {
            const switched = await this.replacePlaybackSession(target, options, { autoplay, restoreOptions: previous });
            if (switched) {
                this.updateTranscodeStatus(wasUpscaling ? 'upscaling' : 'transcoding',
                    wasUpscaling ? 'Upscaling' : options.videoMode === 'copy' ? 'Transcoding (Audio)' : 'Transcoding (Video)');
            }
        } finally {
            if (generation === this.playbackGeneration) {
                this.audioSwitching = false;
                this.updateAudioMenu();
            }
        }
    }

    toggleMute() {
        if (this.video) {
            this.video.muted = !this.video.muted;
            this.updateVolumeUI();
        }
    }

    setVolume(value) {
        if (this.video) {
            this.video.volume = value / 100;
            this.video.muted = false;
            localStorage.setItem('nodecast-volume', value);
            this.updateVolumeUI();
        }
    }

    toggleFullscreen() {
        return PlayerFullscreen.toggle(this.video, document.querySelector('.watch-video-section'), document);
    }

    async togglePictureInPicture() {
        try {
            // Standard PiP API (Chrome, Edge, Firefox)
            if (document.pictureInPictureElement) {
                await document.exitPictureInPicture();
            } else if (document.pictureInPictureEnabled && this.video.readyState >= 2) {
                await this.video.requestPictureInPicture();
            }
            // Safari fallback using webkitPresentationMode
            else if (typeof this.video.webkitSetPresentationMode === 'function') {
                const mode = this.video.webkitPresentationMode;
                this.video.webkitSetPresentationMode(mode === 'picture-in-picture' ? 'inline' : 'picture-in-picture');
            }
        } catch (err) {
            if (err.name !== 'NotAllowedError') {
                console.error('Picture-in-Picture error:', err);
            }
        }
    }

    /**
     * Copy current stream URL to clipboard
     */
    copyStreamUrl() {
        if (!this.currentUrl) {
            console.warn('[WatchPage] No stream URL to copy');
            return;
        }

        let streamUrl = this.currentUrl;

        // If it's a relative URL, make it absolute
        if (streamUrl.startsWith('/')) {
            streamUrl = window.location.origin + streamUrl;
        }

        const showPromptFallback = () => {
            prompt('Copy this URL:', streamUrl);
        };

        // navigator.clipboard is only available in secure contexts (HTTPS/localhost)
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(streamUrl).then(() => {
                // Show brief feedback
                const btn = document.getElementById('watch-copy-url');
                if (btn) {
                    btn.textContent = '✓ Copied!';
                    setTimeout(() => {
                        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon"><path d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"/></svg> Copy Stream URL`;
                    }, 1500);
                }
                console.log('[WatchPage] Stream URL copied:', streamUrl);
            }).catch(() => {
                showPromptFallback();
            });
        } else {
            // Fallback for insecure contexts (HTTP)
            showPromptFallback();
        }
    }

    // === UI Updates ===

    getPlaybackDuration() {
        if (this.sourceDuration > 0) return this.sourceDuration;
        return !this.currentSessionId && this.durationReady ? VodDuration.parse(this.video?.duration) : 0;
    }

    setSourceDuration(value) {
        const duration = VodDuration.parse(value);
        if (duration > 0) this.sourceDuration = duration;
        this.updateDurationDisplay();
    }

    updateDurationDisplay() {
        const duration = this.getPlaybackDuration();
        const label = duration > 0 ? this.formatTime(duration) : '';
        if (this.timeTotal) {
            this.timeTotal.textContent = label;
            this.timeTotal.classList.toggle('hidden', !label);
        }
        if (this.durationEl) this.durationEl.textContent = label;
    }

    updateProgress() {
        if (!this.video) return;
        this.updateDurationDisplay();
        const currentTime = this.getCurrentPlaybackTime(), duration = this.getPlaybackDuration();
        this.cues?.update(currentTime, duration);
        if (!this.progressScrubbing) {
            this.progressSlider.value = duration > 0 ? Math.min(100, currentTime / duration * 100) : 0;
            this.timeCurrent.textContent = this.formatTime(currentTime);
        }

        // Show "Up Next" panel early for series (like streaming services do during credits)
        // Only show if auto-play next episode is enabled
        const autoPlayEnabled = this.app?.player?.settings?.autoPlayNextEpisode;
        if (autoPlayEnabled && this.contentType === 'series' && this.seriesInfo && !this.nextEpisodeShowing && !this.nextEpisodeDismissed) {
            const duration = this.getPlaybackDuration();
            const currentTime = this.getCurrentPlaybackTime();

            // Only proceed if we have reliable duration data
            if (isFinite(duration) && duration >= 180 && currentTime >= 120) {
                const timeRemaining = duration - currentTime;
                const creditsThreshold = 10; // seconds before end to show "Up Next"

                if (timeRemaining <= creditsThreshold && timeRemaining > 0) {
                    const nextEp = this.getNextEpisode();
                    if (nextEp) {
                        this.nextEpisodeShowing = true;
                        this.showNextEpisodePanel(nextEp);
                    }
                }
            }
        }
    }

    onMetadataLoaded() {
        this.pendingSeekProgress = null;
        this.updateAudioMenu();
        if (this.overflowMenu && !this.overflowMenu.classList.contains('hidden')) this.probeAudioOnDemand();
        this.durationReady = true;
        if (!this.currentSessionId) this.setSourceDuration(this.video?.duration);
        else this.updateDurationDisplay();
        // Detect resolution
        if (this.video && this.video.videoHeight > 0) {
            this.currentStreamInfo = {
                width: this.video.videoWidth,
                height: this.video.videoHeight
            };
            this.updateQualityBadge();
        }

        // Handle resumption
        if (this.resumeTime > 0 && this.video) {
            const duration = this.video.duration;
            // Only resume if not near the end (95%)
            if (!duration || this.resumeTime < duration * 0.95) {
                console.log(`[WatchPage] Resuming at ${this.resumeTime}s`);
                this.video.currentTime = this.resumeTime;
            }
            this.resumeTime = 0; // Reset after use
        }
    }

    onPlay() {
        // Update play/pause button icons
        this.playPauseBtn?.querySelector('.icon-play')?.classList.add('hidden');
        this.playPauseBtn?.querySelector('.icon-pause')?.classList.remove('hidden');
        this.centerPlayBtn?.classList.remove('show');

        // Start overlay auto-hide
        this.startOverlayTimer();
    }

    onPause() {
        this.playPauseBtn?.querySelector('.icon-play')?.classList.remove('hidden');
        this.playPauseBtn?.querySelector('.icon-pause')?.classList.add('hidden');
        this.centerPlayBtn?.classList.add('show');

        // Keep overlay visible when paused
        this.showOverlay();
        clearTimeout(this.overlayTimeout);
    }

    onEnded() {
        this.saveProgress({ final: true });
        // For series, show next episode panel if not already showing and auto-play is enabled
        const autoPlayEnabled = this.app?.player?.settings?.autoPlayNextEpisode;
        if (autoPlayEnabled && this.contentType === 'series' && this.seriesInfo && !this.nextEpisodeShowing) {
            const nextEp = this.getNextEpisode();
            if (nextEp) {
                this.nextEpisodeShowing = true;
                this.showNextEpisodePanel(nextEp);
            }
        }
    }

    onError(e) {
        // Only log actual fatal errors, not benign stream recovery events
        const error = this.video?.error;
        if (error && error.code) {
            console.error('[WatchPage] Video error:', error.code, error.message);
        }
    }

    updateVolumeUI() {
        const isMuted = this.video?.muted || this.video?.volume === 0;
        this.muteBtn?.querySelector('.icon-vol')?.classList.toggle('hidden', isMuted);
        this.muteBtn?.querySelector('.icon-muted')?.classList.toggle('hidden', !isMuted);
    }

    formatTime(seconds) {
        if (!Number.isFinite(Number(seconds)) || Number(seconds) < 0) return '0:00';
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        if (h > 0) {
            return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        }
        return `${m}:${s.toString().padStart(2, '0')}`;
    }

    // === Loading Spinner ===

    showLoading() {
        this.loadingSpinner?.classList.add('show');
        this.centerPlayBtn?.classList.remove('show');
    }

    hideLoading() {
        this.loadingSpinner?.classList.remove('show');
    }

    // === Captions ===

    toggleCaptionsMenu() {
        if (this.captionsMenuOpen) {
            this.closeCaptionsMenu();
        } else {
            this.updateCaptionsTracks();
            this.captionsMenu?.classList.remove('hidden');
            this.captionsMenuOpen = true;
        }
    }

    closeCaptionsMenu() {
        const wasOpen = this.captionsMenuOpen;
        this.captionsMenu?.classList.add('hidden');
        this.captionsMenuOpen = false;
        // A paused video will not send a timeupdate after an outside click.
        if (wasOpen) this.cues?.refresh();
    }

    getCaptionTracks() {
        if (!this.captionTracks) {
            this.captionTracks = new CaptionTracks(this.video, () => this.updateCaptionsTracks());
        }
        return this.captionTracks;
    }

    updateCaptionsTracks() {
        if (!this.video || (!this.captionsList && !this.captionsSelect)) return;
        const captions = this.getCaptionTracks();
        if (this.captionsList) captions.render(this.captionsList, () => this.closeCaptionsMenu());
        if (this.captionsSelect) captions.renderSelect(this.captionsSelect);
    }

    // === Overlay Auto-Hide ===

    showOverlay() {
        this.overlay?.classList.remove('hidden');
        this.overlayVisible = true;
        this.startOverlayTimer();
    }

    hideOverlay() {
        if (this.progressScrubbing) return;
        if (this.overflowMenu && !this.overflowMenu.classList.contains('hidden')) return;
        if (!this.video?.paused) {
            this.overlay?.classList.add('hidden');
            this.overlayVisible = false;
        }
    }

    startOverlayTimer() {
        clearTimeout(this.overlayTimeout);
        this.overlayTimeout = setTimeout(() => this.hideOverlay(), 3000);
    }

    // === Keyboard Shortcuts ===

    handleKeyboard(e) {
        // Only handle when watch page is active
        const watchPage = document.getElementById('page-watch');
        if (!watchPage?.classList.contains('active')) return;

        // Preserve native keyboard behavior in form controls.
        if (e.target.closest?.('.watched-toggle, #watch-cue, #watch-overflow-menu') || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

        switch (e.key) {
            case ' ':
            case 'k':
                e.preventDefault();
                this.togglePlay();
                break;
            case 'ArrowLeft':
                e.preventDefault();
                this.skip(-10);
                this.showOverlay();
                break;
            case 'ArrowRight':
                e.preventDefault();
                this.skip(10);
                this.showOverlay();
                break;
            case 'ArrowUp':
                e.preventDefault();
                this.setVolume(Math.min(100, parseInt(this.volumeSlider.value) + 10));
                this.volumeSlider.value = Math.min(100, parseInt(this.volumeSlider.value) + 10);
                this.showOverlay();
                break;
            case 'ArrowDown':
                e.preventDefault();
                this.setVolume(Math.max(0, parseInt(this.volumeSlider.value) - 10));
                this.volumeSlider.value = Math.max(0, parseInt(this.volumeSlider.value) - 10);
                this.showOverlay();
                break;
            case 'f':
                e.preventDefault();
                this.toggleFullscreen();
                break;
            case 'm':
                e.preventDefault();
                this.toggleMute();
                this.showOverlay();
                break;
            case 'Escape':
                if (document.fullscreenElement) {
                    document.exitFullscreen();
                } else {
                    this.goBack();
                }
                break;
        }
    }

    // === Details Section ===

    renderDetails() {
        if (!this.content) return;

        const isChannel = this.content.type === 'channel' || !this.content.type; // Default to channel if unknown
        const fallback = isChannel ? '/img/placeholder.png' : '/img/poster-placeholder.jpg';

        this.posterEl.onerror = () => {
            this.posterEl.onerror = null;
            this.posterEl.src = fallback;
        };
        this.posterEl.src = this.content.poster || fallback;
        this.posterEl.alt = this.content.title || '';
        this.contentTitleEl.textContent = this.content.title || '';
        this.yearEl.textContent = this.content.year || '';
        this.ratingEl.textContent = this.content.rating ? `★ ${this.content.rating}` : '';
        this.descriptionEl.textContent = this.content.description || '';
        this.updateDurationDisplay();

        // Update play button text
        if (this.playBtnText) {
            this.playBtnText.textContent = 'Play';
        }
    }

    async checkFavorite() {
        if (!this.content) return;

        try {
            const itemId = this.contentType === 'movie' ? this.content.id : this.content.seriesId;
            const itemType = this.contentType === 'movie' ? 'movie' : 'series';
            const result = await API.favorites.check(this.content.sourceId, itemId, itemType);
            this.isFavorite = result?.isFavorite || false;
            this.updateFavoriteUI();
        } catch (e) {
            console.warn('Could not check favorite status');
        }
    }

    async toggleFavorite() {
        if (!this.content) return;

        const itemId = this.contentType === 'movie' ? this.content.id : this.content.seriesId;
        const itemType = this.contentType === 'movie' ? 'movie' : 'series';

        try {
            if (this.isFavorite) {
                await API.favorites.remove(this.content.sourceId, itemId, itemType);
                this.isFavorite = false;
            } else {
                await API.favorites.add(this.content.sourceId, itemId, itemType);
                this.isFavorite = true;
            }
            this.updateFavoriteUI();
        } catch (e) {
            console.error('Error toggling favorite:', e);
        }
    }

    updateFavoriteUI() {
        const outlineIcon = this.favoriteBtn?.querySelector('.icon-fav-outline');
        const filledIcon = this.favoriteBtn?.querySelector('.icon-fav-filled');

        outlineIcon?.classList.toggle('hidden', this.isFavorite);
        filledIcon?.classList.toggle('hidden', !this.isFavorite);
    }

    scrollToVideo() {
        document.getElementById('page-watch')?.scrollTo({ top: 0, behavior: 'smooth' });
        if (this.video?.paused) {
            this.video.play().catch(console.error);
        }
    }

    // === Recommended Movies ===

    async loadRecommended(sourceId, categoryId) {
        if (!sourceId || !categoryId) {
            this.recommendedSection?.classList.add('hidden');
            return;
        }

        try {
            const movies = await API.proxy.xtream.vodStreams(sourceId, categoryId);
            if (!movies || movies.length === 0) {
                this.recommendedSection?.classList.add('hidden');
                return;
            }

            // Filter out current movie, take first 12
            const filtered = movies
                .filter(m => m.stream_id !== this.content?.id)
                .slice(0, 12);

            this.renderRecommendedGrid(filtered, sourceId);
        } catch (e) {
            console.error('Error loading recommended:', e);
            this.recommendedSection?.classList.add('hidden');
        }
    }

    renderRecommendedGrid(movies, sourceId) {
        if (!this.recommendedGrid) return;

        this.recommendedGrid.innerHTML = movies.map(movie => `
            <div class="watch-recommended-card" data-id="${movie.stream_id}" data-source="${sourceId}">
                <img src="${movie.stream_icon || movie.cover || '/img/placeholder.png'}" 
                     alt="${movie.name}" 
                     onerror="this.onerror=null;this.src='/img/placeholder.png'" loading="lazy">
                <p>${movie.name}</p>
            </div>
        `).join('');

        // Click handlers
        this.recommendedGrid.querySelectorAll('.watch-recommended-card').forEach(card => {
            card.addEventListener('click', () => this.playRecommendedMovie(card.dataset.id, parseInt(card.dataset.source)));
        });
    }

    async playRecommendedMovie(streamId, sourceId) {
        try {
            // Fetch movie details
            const movies = await API.proxy.xtream.vodStreams(sourceId);
            const movie = movies?.find(m => m.stream_id == streamId);

            if (!movie) return;

            const container = movie.container_extension || 'mp4';
            const result = await API.proxy.xtream.getStreamUrl(sourceId, streamId, 'movie', container);

            if (result?.url) {
                this.play({
                    type: 'movie',
                    id: movie.stream_id,
                    title: movie.name,
                    poster: movie.stream_icon || movie.cover,
                    description: movie.plot || '',
                    year: movie.year,
                    rating: movie.rating,
                    sourceId: sourceId,
                    categoryId: movie.category_id,
                    duration: VodDuration.fromContent(movie)
                }, result.url);
            }
        } catch (e) {
            console.error('Error playing recommended movie:', e);
        }
    }

    // === Series Episodes ===

    renderEpisodes() {
        if (!this.seriesInfo?.episodes || !this.seasonsContainer) return;

        const seasons = Object.keys(this.seriesInfo.episodes).sort((a, b) => parseInt(a) - parseInt(b));

        this.seasonsContainer.innerHTML = seasons.map(seasonNum => {
            const episodes = this.seriesInfo.episodes[seasonNum];
            const isCurrentSeason = parseInt(seasonNum) === parseInt(this.currentSeason);

            return `
                <div class="watch-season-group">
                    <div class="watch-season-header ${isCurrentSeason ? '' : 'collapsed'}">
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" class="icon">
                            <path d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"/>
                        </svg>
                        <span class="watch-season-name">Season ${seasonNum}</span>
                        <span class="watch-season-count watched-count"></span>
                    </div>
                    <div class="watch-episode-list">
                        ${episodes.map(ep => {
                const isActive = parseInt(seasonNum) === parseInt(this.currentSeason) &&
                    parseInt(ep.episode_num) === parseInt(this.currentEpisode);
                return `
                                <div class="watch-episode-item ${isActive ? 'active' : ''}" 
                                     data-episode-id="${ep.id}" 
                                     data-season="${seasonNum}"
                                     data-episode="${ep.episode_num}"
                                     data-container="${ep.container_extension || 'mp4'}">
                                    <span class="watch-episode-num">E${ep.episode_num}</span>
                                    <span class="watch-episode-title">${ep.title || `Episode ${ep.episode_num}`}</span>
                                    <span class="watch-episode-duration">${ep.duration || ''}</span>
                                </div>
                            `;
            }).join('')}
                    </div>
                </div>
            `;
        }).join('');

        if (window.Watched) {
            window.Watched.episodes(this.seasonsContainer, this.content?.sourceId);
            window.Watched.load(this.historySave);
        }
        // Season header toggle
        this.seasonsContainer.querySelectorAll('.watch-season-header').forEach(header => {
            header.addEventListener('click', () => {
                header.classList.toggle('collapsed');
            });
        });

        // Episode click handlers
        this.seasonsContainer.querySelectorAll('.watch-episode-item').forEach(ep => {
            ep.addEventListener('click', () => this.playEpisodeFromList(ep));
        });
    }

    async playEpisodeFromList(episodeEl) {
        const episodeId = episodeEl.dataset.episodeId;
        const seasonNum = episodeEl.dataset.season;
        const episodeNum = episodeEl.dataset.episode;
        const episode = this.seriesInfo?.episodes?.[seasonNum]?.find(ep => String(ep.id) === String(episodeId));
        const container = episodeEl.dataset.container || 'mp4';

        try {
            const result = await API.proxy.xtream.getStreamUrl(this.content.sourceId, episodeId, 'series', container);

            if (result?.url) {
                const episodeTitle = episodeEl.querySelector('.watch-episode-title')?.textContent || `Episode ${episodeNum}`;

                this.play({
                    type: 'series',
                    id: episodeId,
                    title: this.content.title,
                    subtitle: `S${seasonNum} E${episodeNum} - ${episodeTitle}`,
                    poster: this.content.poster,
                    description: this.content.description,
                    year: this.content.year,
                    rating: this.content.rating,
                    sourceId: this.content.sourceId,
                    seriesId: this.content.seriesId,
                    seriesInfo: this.seriesInfo,
                    currentSeason: seasonNum,
                    currentEpisode: episodeNum,
                    containerExtension: container,
                    duration: VodDuration.fromContent(episode || {})
                }, result.url);
            }
        } catch (e) {
            console.error('Error playing episode:', e);
        }
    }

    // === Next Episode ===

    getNextEpisode() {
        if (!this.seriesInfo?.episodes || !this.currentSeason || !this.currentEpisode) return null;

        const seasons = Object.keys(this.seriesInfo.episodes).sort((a, b) => parseInt(a) - parseInt(b));
        const currentSeasonEpisodes = this.seriesInfo.episodes[this.currentSeason] || [];

        // Find next episode in current season
        const currentEpIndex = currentSeasonEpisodes.findIndex(ep =>
            parseInt(ep.episode_num) === parseInt(this.currentEpisode)
        );

        if (currentEpIndex >= 0 && currentEpIndex < currentSeasonEpisodes.length - 1) {
            return {
                ...currentSeasonEpisodes[currentEpIndex + 1],
                seasonNum: this.currentSeason
            };
        }

        // Try next season
        const currentSeasonIndex = seasons.indexOf(String(this.currentSeason));
        if (currentSeasonIndex >= 0 && currentSeasonIndex < seasons.length - 1) {
            const nextSeason = seasons[currentSeasonIndex + 1];
            const nextSeasonEpisodes = this.seriesInfo.episodes[nextSeason];
            if (nextSeasonEpisodes?.length > 0) {
                return {
                    ...nextSeasonEpisodes[0],
                    seasonNum: nextSeason
                };
            }
        }

        return null;
    }

    showNextEpisodePanel(nextEp) {
        if (!this.nextEpisodePanel) return;

        this.nextEpisodeTitle.textContent = `S${nextEp.seasonNum} E${nextEp.episode_num} - ${nextEp.title || `Episode ${nextEp.episode_num}`}`;
        this.nextEpisodePanel.classList.remove('hidden');
        this.nextEpisodePanel.nextEpisodeData = nextEp;

        // Start countdown
        this.nextEpisodeCountdown = 10;
        this.nextCountdown.textContent = this.nextEpisodeCountdown;

        this.nextEpisodeInterval = setInterval(() => {
            this.nextEpisodeCountdown--;
            this.nextCountdown.textContent = this.nextEpisodeCountdown;

            if (this.nextEpisodeCountdown <= 0) {
                this.playNextEpisode();
            }
        }, 1000);
    }

    async playNextEpisode() {
        // Save next episode data BEFORE canceling (cancel clears the data)
        const nextEp = this.nextEpisodePanel?.nextEpisodeData;

        this.cancelNextEpisode();

        if (!nextEp) return;

        try {
            const container = nextEp.container_extension || 'mp4';
            const result = await API.proxy.xtream.getStreamUrl(this.content.sourceId, nextEp.id, 'series', container);

            if (result?.url) {
                this.play({
                    type: 'series',
                    id: nextEp.id,
                    title: this.content.title,
                    subtitle: `S${nextEp.seasonNum} E${nextEp.episode_num} - ${nextEp.title || `Episode ${nextEp.episode_num}`}`,
                    poster: this.content.poster,
                    description: this.content.description,
                    year: this.content.year,
                    rating: this.content.rating,
                    sourceId: this.content.sourceId,
                    seriesId: this.content.seriesId,
                    seriesInfo: this.seriesInfo,
                    currentSeason: nextEp.seasonNum,
                    currentEpisode: nextEp.episode_num,
                    containerExtension: container,
                    duration: VodDuration.fromContent(nextEp)
                }, result.url);
            }
        } catch (e) {
            console.error('Error playing next episode:', e);
        }
    }

    cancelNextEpisode() {
        clearInterval(this.nextEpisodeInterval);
        this.nextEpisodePanel?.classList.add('hidden');
        this.nextEpisodeShowing = false;
        this.nextEpisodeDismissed = true; // Prevent re-triggering
        if (this.nextEpisodePanel) {
            this.nextEpisodePanel.nextEpisodeData = null;
        }
    }

    // === Navigation ===

    goBack() {
        this.stop();
        this.cancelNextEpisode();

        // Navigate to the page we came from (stored in returnPage)
        // We don't use history.back() because we used replaceHistory when navigating here
        this.app.navigateTo(this.returnPage || 'movies');
    }

    show() {
        // Called when page becomes visible
    }

    hide() {
        // Called when page becomes hidden
        // Don't stop playback here - allow background playback
        this.cancelNextEpisode();
    }
    // ============================================================
    // Watch History Tracking
    // ============================================================

    startHistoryTracking() {
        this.stopHistoryTracking(); // Clear existing if any
        this.historyInterval = setInterval(() => this.saveProgress(), 10000); // 10s
    }

    stopHistoryTracking() {
        if (this.historyInterval) {
            clearInterval(this.historyInterval);
            this.historyInterval = null;
        }
    }

    saveProgress({ final = false } = {}) {
        if (!this.content || !this.video?.src || (this.video.paused && !final)) return;
        if (this.pendingReplacement || Number.isFinite(this.pendingSeekProgress) ||
            this.video.seeking || this.video.error || (final && !this.video.ended && this.video.readyState < 2)) return;

        const progress = Math.floor(this.getCurrentPlaybackTime());
        const duration = Math.floor(this.getPlaybackDuration());

        if (!Number.isFinite(progress) || !Number.isFinite(duration) || duration <= 0 || progress <= 0) return;

        // Calling stop twice must not replace an in-flight save with an empty one.
        this.historySave = this.persistProgress(progress, duration);
        return this.historySave;
    }

    async persistProgress(progress, duration) {
        try {
            const data = {
                title: this.content.title || 'Unknown Title',
                subtitle: this.content.subtitle || (this.content.type === 'movie' ? 'Movie' : 'Series'),
                poster: this.content.poster,
                sourceId: this.content.sourceId,
                containerExtension: this.containerExtension,
                // Series-specific fields for next episode functionality
                seriesId: this.content.seriesId || null,
                currentSeason: this.currentSeason || null,
                currentEpisode: this.currentEpisode || null
            };

            const generation = this.playbackGeneration;
            const { id, sourceId } = this.content;
            const type = this.content.type === 'movie' ? 'movie' : 'episode';
            const revision = window.Watched?.revision?.(sourceId, type, id);
            const result = await window.API.request('POST', '/history', {
                id, type, sourceId,
                progress,
                duration,
                data
            });
            if (result?.watched && generation === this.playbackGeneration) {
                window.Watched?.record(sourceId, type, id, revision);
            }
        } catch (err) {
            console.warn('[History] Failed to save progress:', err);
        }
    }
}

window.WatchPage = WatchPage;
