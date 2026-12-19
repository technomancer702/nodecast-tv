const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../public/js/components/EpgGuide.js'), 'utf8');

// Loads the browser component with just enough of the page around it to run
// fetchEpgData: the sources list, one EPG response per source and favorites.
function loadGuide(sources, epgBySource) {
    const context = {
        window: {},
        console,
        API: {
            sources: { getAll: async () => sources },
            favorites: { getAll: async () => [] }
        },
        fetch: async url => {
            const id = Number(new URL(url, 'http://guide.test').pathname.split('/').pop());
            return { ok: true, json: async () => epgBySource[id] };
        }
    };
    vm.createContext(context);
    vm.runInContext(source, context);
    return Object.create(context.window.EpgGuide.prototype);
}

const slot = (channelId, start, stop, title) => ({ channelId, start, stop, title });
const tf1 = [
    slot('TF1.fr', '2026-12-19T13:40:00.000Z', '2026-12-19T14:50:00.000Z', 'Grands reportages'),
    slot('TF1.fr', '2026-12-19T14:50:00.000Z', '2026-12-19T16:20:00.000Z', 'Grands reportages')
];

test('a guide shared by an Xtream account and an EPG source shows each programme once', async () => {
    const guide = loadGuide([
        { id: 4, type: 'epg', enabled: true },
        { id: 5, type: 'xtream', enabled: true }
    ], {
        4: {
            channels: [{ id: 'TF1.fr', name: 'TF1' }],
            programmes: [slot('TF1.fr', '2026-12-18T20:00:00.000Z', '2026-12-18T21:00:00.000Z', 'Yesterday'), ...tf1]
        },
        5: { channels: [{ id: 'TF1.fr', name: 'TF1' }], programmes: tf1.map(p => ({ ...p })) }
    });

    await guide.fetchEpgData();

    // JSON copy: arrays built inside the vm context have their own prototypes.
    const kept = JSON.parse(JSON.stringify(guide.programmes.map(p => [p.channelId, p.start, p.title])));
    assert.deepEqual(kept, [
        ['TF1.fr', '2026-12-18T20:00:00.000Z', 'Yesterday'],
        ['TF1.fr', '2026-12-19T13:40:00.000Z', 'Grands reportages'],
        ['TF1.fr', '2026-12-19T14:50:00.000Z', 'Grands reportages']
    ]);
});

test('different channels and different slots are all kept', async () => {
    const guide = loadGuide([
        { id: 4, type: 'epg', enabled: true },
        { id: 5, type: 'xtream', enabled: true }
    ], {
        4: { channels: [], programmes: [tf1[0]] },
        5: {
            channels: [],
            programmes: [
                slot('TF1.be', tf1[0].start, tf1[0].stop, 'Grands reportages'),
                slot('TF1.fr', tf1[0].start, '2026-12-19T15:00:00.000Z', 'Longer cut')
            ]
        }
    });

    await guide.fetchEpgData();

    assert.equal(guide.programmes.length, 3);
});
