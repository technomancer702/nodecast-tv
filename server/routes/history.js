const express = require('express');
const router = express.Router();
const { getDb } = require('../db/sqlite');
const { requireAuth } = require('../auth');

router.use(requireAuth);

// A second tab can change the session cookie. The ID is a precondition only.
// Ownership always comes from the authenticated request, including for older clients.
router.use((req, res, next) => {
    const expected = req.get('X-NodeCast-Profile');
    if (expected !== undefined && expected !== String(req.user.id)) {
        return res.status(409).set('Cache-Control', 'no-store').json({
            code: 'HISTORY_PROFILE_CHANGED', error: 'The active profile changed. Reload this page.'
        });
    }
    next();
});

const threshold = 0.95;
const validId = id => (typeof id === 'string' && id.trim().length > 0 && id.length <= 256) ||
    (Number.isSafeInteger(id) && id >= 0);
const validSource = value => (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) &&
    Number.isSafeInteger(Number(value)) && Number(value) > 0;
const validType = type => type === 'movie' || type === 'episode';
const fieldsMatch = 'user_id = ? AND source_id IS ? AND item_type = ? AND item_id = ?';
const sourceOf = 'COALESCE(h.source_id, legacy_history_source(h.data))';
const historyMatch = `h.user_id = ? AND ${sourceOf} IS ? AND h.item_type = ? AND h.item_id = ?`;
const sameItem = `w.user_id = h.user_id AND w.source_id = ${sourceOf} AND w.item_type = h.item_type AND w.item_id = h.item_id`;
const setMarker = `
    INSERT INTO watched_items (user_id, source_id, item_type, item_id, watched)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, source_id, item_type, item_id) DO UPDATE SET watched = excluded.watched
`;

// A marker can exist without progress. Read old completions in place without
// changing their positions or importing titles, posters or URLs into the marker table.
router.get('/watched', (req, res) => {
    try {
        const user = req.user.id;
        const rows = getDb().prepare(`
            SELECT source_id, item_type, item_id FROM watched_items WHERE user_id = ? AND watched = 1
            UNION
            SELECT ${sourceOf} AS source_id, h.item_type, h.item_id FROM watch_history h
            WHERE h.user_id = ? AND h.item_type IN ('movie','episode') AND ${sourceOf} IS NOT NULL
              AND h.duration > 0 AND h.progress >= ? * h.duration
              AND NOT EXISTS (SELECT 1 FROM watched_items w WHERE ${sameItem})
        `).all(user, user, threshold);
        res.set('Cache-Control', 'private, no-store').json(rows);
    } catch {
        res.status(500).json({ error: 'Failed to load watched items' });
    }
});

router.post('/watched', (req, res) => {
    const { id, sourceId, type, watched } = req.body || {};
    if (!validId(id) || !validSource(sourceId) || !validType(type) || typeof watched !== 'boolean') {
        return res.status(400).json({ error: 'Invalid watched item' });
    }
    try {
        getDb().prepare(setMarker).run(req.user.id, Number(sourceId), type, String(id), Number(watched));
        res.json({ success: true, watched });
    } catch {
        res.status(500).json({ error: 'Failed to update watched item' });
    }
});

router.get('/', (req, res) => {
    try {
        const db = getDb();
        const limit = parseInt(req.query.limit, 10) || 20;
        const rows = req.query.continue === '1'
            ? db.prepare(`
                SELECT h.* FROM watch_history h
                WHERE h.user_id = ? AND h.progress > 0 AND h.duration > 0 AND h.progress < ? * h.duration
                  AND NOT EXISTS (SELECT 1 FROM watched_items w WHERE ${sameItem} AND w.watched = 1)
                ORDER BY h.updated_at DESC LIMIT ?
            `).all(req.user.id, threshold, limit)
            : db.prepare('SELECT * FROM watch_history WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?')
                .all(req.user.id, limit);
        res.set('Cache-Control', 'private, no-store').json(rows.map(row => ({
            ...row, data: JSON.parse(row.data || '{}')
        })));
    } catch {
        res.status(500).json({ error: 'Failed to fetch history' });
    }
});

router.post('/', (req, res) => {
    const { id, type, parentId, progress = 0, duration = 0, data, sourceId } = req.body || {};
    if (!validId(id) || !validType(type) || (sourceId != null && !validSource(sourceId)) ||
        !Number.isFinite(progress) || !Number.isFinite(duration) || progress < 0 || duration < 0) {
        return res.status(400).json({ error: 'Invalid history item' });
    }
    const user = req.user.id;
    const origin = sourceId ?? data?.sourceId;
    const source = validSource(origin) ? Number(origin) : null;
    const key = [user, source, type, String(id)];
    const timestamp = Date.now();
    try {
        const db = getDb();
        const watched = db.transaction(() => {
            // Keep the primary key of an existing row, including legacy user:item rows.
            const old = db.prepare(`SELECT id, progress, duration FROM watch_history h WHERE ${historyMatch}`).get(...key);
            // A previous release can still resume the first item with this ID.
            // Only a real collision needs the longer composite key.
            const legacyId = `${user}:${id}`;
            const rowId = old?.id ?? (db.prepare('SELECT 1 FROM watch_history WHERE id = ?').get(legacyId)
                ? JSON.stringify(key) : legacyId);
            db.prepare(`
                INSERT INTO watch_history (id,user_id,source_id,item_type,item_id,parent_id,progress,duration,updated_at,data)
                VALUES (?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET source_id = excluded.source_id,
                    parent_id = COALESCE(excluded.parent_id,watch_history.parent_id),
                    progress = excluded.progress, duration = excluded.duration,
                    updated_at = excluded.updated_at, data = excluded.data
            `).run(rowId, ...key, parentId == null ? null : String(parentId),
                progress, duration, timestamp, JSON.stringify(data || {}));
            if (source == null) return false;
            const previous = db.prepare(`SELECT watched FROM watched_items WHERE ${fieldsMatch}`).get(...key);
            const wasComplete = old?.duration > 0 && old.progress >= threshold * old.duration;
            const complete = duration > 0 && progress >= threshold * duration;
            // Remember a completion on replay. A manual uncheck survives duplicate
            // saves from the credits until another viewing crosses the threshold.
            if ((complete && !wasComplete) || (previous == null && wasComplete)) {
                db.prepare(setMarker).run(...key, 1);
                return true;
            }
            return !!previous?.watched;
        })();
        res.json({ success: true, timestamp, watched });
    } catch {
        res.status(500).json({ error: 'Failed to save progress' });
    }
});

router.delete('/:itemId', (req, res) => {
    const { type, sourceId } = req.query;
    const scoped = type !== undefined || sourceId !== undefined;
    if (scoped && (!validType(type) || !validSource(sourceId))) {
        return res.status(400).json({ error: 'Specify both source and type' });
    }
    try {
        const db = getDb();
        const rows = scoped
            ? db.prepare(`SELECT id FROM watch_history h WHERE ${historyMatch}`).all(req.user.id, Number(sourceId), type, req.params.itemId)
            : db.prepare('SELECT id FROM watch_history WHERE user_id = ? AND item_id = ?').all(req.user.id, req.params.itemId);
        if (!rows.length) return res.status(404).json({ error: 'Item not found in history' });
        if (rows.length !== 1) return res.status(409).json({ error: 'Specify both source and type' });
        db.prepare('DELETE FROM watch_history WHERE id = ? AND user_id = ?').run(rows[0].id, req.user.id);
        res.json({ success: true });
    } catch {
        res.status(500).json({ error: 'Failed to delete history item' });
    }
});

module.exports = router;
