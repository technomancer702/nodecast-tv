const { gzip, constants } = require('node:zlib');

// Large playlists and guide windows are repetitive. Compress off the event
// loop and leave media, including HLS segments, out of this path.
function sendCatalog(req, res, data) {
    res.vary('Accept-Encoding');
    if (req.acceptsEncodings('gzip', 'identity') !== 'gzip') return res.json(data);

    const json = JSON.stringify(data);
    res.type('json');
    if (json.length < 4096) return res.send(json);
    gzip(json, { level: constants.Z_BEST_SPEED }, (err, body) => {
        if (res.destroyed) return;
        if (err) return res.send(json);
        res.set('Content-Encoding', 'gzip').send(body);
    });
}

module.exports = sendCatalog;
