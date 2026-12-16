/**
 * Guide Page Controller
 */

class GuidePage {
    constructor(app) {
        this.app = app;
    }

    async init() {
        // EPG guide will lazy load when shown
    }

    async show() {
        await this.app.channelList.ensureLoaded();
        if (this.app.currentPage === 'guide') await this.app.epgGuide.loadEpg();
    }

    hide() {
        // Page is hidden
    }
}

window.GuidePage = GuidePage;
