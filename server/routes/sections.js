/** Sections API (fork-specific). Semantics: docs/SECTIONS_API.md */
const express = require('express');
const svc = require('../services/sections');

const router = express.Router();

const wrap = fn => (req, res, next) => {
    try {
        const out = fn(req, res);
        if (out !== undefined) res.json(out);
    } catch (err) {
        if (err instanceof svc.HttpError) return res.status(err.status).json({ error: err.message });
        next(err);
    }
};

router.get('/', wrap(() => svc.list()));
router.get('/resolved', wrap(() => svc.listResolved()));
router.get('/groups', wrap(req => svc.groups({ search: req.query.search, limit: req.query.limit })));
router.get('/config', wrap(() => svc.exportConfig()));
router.put('/config', wrap(req => svc.importConfig(req.body, req.query.dryRun === 'true' || req.query.dryRun === '1')));
router.put('/order', wrap(req => { svc.reorder(req.body); return svc.list(); }));
router.post('/preview', wrap(req => svc.preview(req.body)));

router.post('/', wrap((req, res) => {
    const id = svc.create(req.body);
    res.status(201);
    return svc.summaryFor(id);
}));
router.get('/:id', wrap(req => svc.detail(svc.parseId(req.params.id))));
router.patch('/:id', wrap(req => {
    const id = svc.parseId(req.params.id);
    svc.patch(id, req.body);
    return svc.summaryFor(id);
}));
router.delete('/:id', wrap(req => {
    svc.remove(svc.parseId(req.params.id), req.query.cascade === 'true');
    return { ok: true };
}));
router.post('/:id/items', wrap(req => {
    const id = svc.parseId(req.params.id);
    svc.upsertItem(id, req.body);
    return svc.summaryFor(id);
}));
router.delete('/:id/items', wrap(req => {
    const id = svc.parseId(req.params.id);
    svc.removeItem(id, { ...req.query, ...(req.body && typeof req.body === 'object' ? req.body : {}) });
    return svc.summaryFor(id);
}));

module.exports = router;
