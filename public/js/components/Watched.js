// A single snapshot per view. Authentication and item identity are enforced by the server.
window.Watched = (() => {
    const key = (source, type, id) => JSON.stringify([Number(source), type, String(id)]);
    let seen = new Set(), version = 0, noticeTimer, changesDuringRead;
    const pending = new Set();
    const edits = new Map();
    const revision = (source, type, id) => edits.get(key(source, type, id)) || 0;
    const has = (source, type, id) => seen.has(key(source, type, id));

    function notice(message) {
        let el = document.getElementById('watched-notice');
        if (!el) {
            el = document.createElement('div');
            el.id = 'watched-notice';
            el.setAttribute('role', 'status');
            document.body.append(el);
        }
        clearTimeout(noticeTimer);
        el.textContent = message;
        el.hidden = false;
        noticeTimer = setTimeout(() => { el.hidden = true; }, 4200);
    }

    function paint(btn) {
        const marked = seen.has(btn.dataset.watchedKey);
        const action = marked ? 'Mark as unwatched' : 'Mark as watched';
        btn.setAttribute('aria-pressed', String(marked));
        btn.setAttribute('aria-label', action + ' · ' + btn.dataset.watchedTitle);
        btn.title = action;
        btn.disabled = pending.has(btn.dataset.watchedKey);
    }

    function updateTotals(root) {
        for (const group of root.querySelectorAll('.season-group, .watch-season-group')) {
            const count = group.querySelector('.watched-count');
            if (!count) continue;
            const buttons = group.querySelectorAll('.watched-toggle');
            const watched = group.querySelectorAll('.watched-toggle[aria-pressed="true"]').length;
            count.textContent = watched + '/' + buttons.length + ' watched';
        }
    }

    function repaint() {
        document.querySelectorAll('.watched-toggle').forEach(paint);
        updateTotals(document);
    }

    async function load(lastSave) {
        const snapshot = ++version;
        await lastSave;
        if (snapshot !== version) return;
        const changes = changesDuringRead = new Map();
        try {
            const list = await window.API.request('GET', '/history/watched');
            if (snapshot !== version) return;
            seen = new Set(list.map(r => key(r.source_id, r.item_type, r.item_id)));
            // Keep this read's other items when a newer click or playback
            // completion arrives before the server snapshot does.
            for (const [k, marked] of changes) {
                if (marked) seen.add(k);
                else seen.delete(k);
            }
            repaint();
        } catch {
            if (snapshot === version) notice('Could not load watched items.');
        } finally {
            if (changesDuringRead === changes) changesDuringRead = null;
        }
    }

    function record(source, type, id, startedAt) {
        // A newer successful toggle takes priority over an older progress response.
        if (startedAt !== undefined && startedAt !== revision(source, type, id)) return;
        const k = key(source, type, id);
        if (pending.has(k)) return;
        changesDuringRead?.set(k, true);
        if (seen.has(k)) return;
        seen.add(k);
        repaint();
    }

    function button(source, type, id, title, onChange) {
        const btn = document.createElement('button');
        const k = key(source, type, id);
        btn.type = 'button';
        btn.className = 'watched-toggle';
        btn.dataset.watchedKey = k;
        btn.dataset.watchedTitle = title;
        btn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7"/></svg>';
        paint(btn);
        btn.addEventListener('click', async event => {
            event.stopPropagation();
            if (pending.has(k)) return;
            const watched = !seen.has(k);
            pending.add(k);
            btn.disabled = true;
            let saved = false;
            try {
                const answer = await window.API.request('POST', '/history/watched', {sourceId:source, type, id, watched});
                if (answer?.watched !== watched) throw new Error('Marker was not saved');
                edits.set(k, (edits.get(k) || 0) + 1);
                changesDuringRead?.set(k, watched);
                if (watched) seen.add(k);
                else seen.delete(k);
                saved = true;
            } catch {
                notice('Could not save. Try again.');
            } finally {
                pending.delete(k);
                repaint();
            }
            if (saved) onChange?.();
        });
        return btn;
    }

    function episodes(container, source) {
        if (!source) return;
        for (const row of container.querySelectorAll('[data-episode-id]')) {
            const title = row.querySelector('.episode-title, .watch-episode-title')?.textContent || row.dataset.episodeId;
            row.append(button(source, 'episode', row.dataset.episodeId, title));
        }
        updateTotals(container);
    }
    return { has, load, record, button, episodes, revision };
})();
