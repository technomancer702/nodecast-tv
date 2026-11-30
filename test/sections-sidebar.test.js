const test = require('node:test');
const assert = require('node:assert'); // loose deepEqual: arrays come from a separate vm realm
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadSections() {
    const context = { console };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/js/components/Sections.js'), 'utf8'), context);
    return context.Sections;
}
const Sections = loadSections();

// channels: groupName -> [names]; ids are assigned sequentially per source 1.
function fixture(groups) {
    const channels = [];
    const catIds = {};
    let cat = 100, stream = 1000;
    for (const [group, names] of Object.entries(groups)) {
        catIds[group] = String(cat++);
        for (const name of names) {
            const streamId = String(stream++);
            channels.push({ id: `xtream_1_${streamId}`, streamId, name, groupTitle: group,
                groupId: `xtream_1_${catIds[group]}`, sourceId: 1, sourceType: 'xtream' });
        }
    }
    const grouped = {};
    for (const ch of channels) (grouped[ch.groupTitle] ||= []).push(ch);
    return { channels, grouped, catIds };
}
const sec = (id, name, fx, groupNames, extraChannels = []) => ({
    id, name,
    groups: groupNames.map(g => ({ sourceId: 1, categoryId: fx.catIds[g], name: g })),
    channels: [...fx.channels.filter(c => groupNames.includes(c.groupTitle)), ...extraChannels]
        .map(c => ({ sourceId: 1, streamId: c.streamId }))
});

const base = () => fixture({ 'US| NBA': ['Lakers', 'Bulls'], 'US| NFL': ['Chiefs'], 'UK| Sport': ['Sky 1', 'Sky 2'], 'Other': ['Real Other Chan'], 'Zed': ['Z1'] });

test('orders Favorites, sections in server order, then a collapsed Other', () => {
    const fx = base();
    const fav = [fx.channels[0]];
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, favorites: fav,
        sections: [sec(2, 'NFL', fx, ['US| NFL']), sec(1, 'NBA', fx, ['US| NBA'])], otherExpanded: false });
    assert.deepEqual(m.keys, ['Favorites', Sections.sectionKey(2), Sections.sectionKey(1), Sections.OTHER_KEY]);
    assert.deepEqual(m.groupedChannels[Sections.sectionKey(1)].map(c => c.name), ['Lakers', 'Bulls']);
    assert.equal(m.meta[Sections.sectionKey(2)].name, 'NFL');
    assert.equal(m.hasSections, true);
});

test('collapsed Other lists no unsectioned groups; expanded Other lists them alphabetically, nested', () => {
    const fx = base();
    const sections = [sec(1, 'NBA', fx, ['US| NBA']), sec(2, 'NFL', fx, ['US| NFL'])];
    const collapsed = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections });
    assert.deepEqual(collapsed.keys.filter(k => !Sections.isSectionKey(k)), [Sections.OTHER_KEY]);
    assert.equal(collapsed.meta[Sections.OTHER_KEY].groupCount, 3);
    assert.equal(collapsed.meta[Sections.OTHER_KEY].expanded, false);
    for (const g of ['UK| Sport', 'Other', 'Zed']) assert.equal(g in collapsed.groupedChannels, false);

    const open = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections, otherExpanded: true });
    assert.deepEqual(open.keys.slice(3), ['Other', 'UK| Sport', 'Zed']);
    assert.ok(open.keys.indexOf(Sections.OTHER_KEY) < open.keys.indexOf('Other'));
    assert.equal(open.meta['UK| Sport'].nested, true);
    assert.deepEqual([open.meta['UK| Sport'].sourceId, open.meta['UK| Sport'].categoryId], [1, fx.catIds['UK| Sport']]);
    // Fully-included groups never appear in Other
    assert.equal('US| NBA' in open.groupedChannels, false);
});

test('a literal group named "Other" does not collide with the Other bucket', () => {
    const fx = base();
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped,
        sections: [sec(1, 'Other', fx, ['US| NBA'])], otherExpanded: true });
    assert.notEqual(Sections.OTHER_KEY, 'Other');
    assert.notEqual(Sections.sectionKey(1), 'Other');
    assert.equal(m.keys.filter(k => k === 'Other').length, 1); // the real group
    assert.equal(m.meta['Other'].kind, 'group');
    assert.equal(m.meta[Sections.OTHER_KEY].kind, 'other');
    assert.equal(m.meta[Sections.sectionKey(1)].name, 'Other');
    assert.deepEqual(m.groupedChannels['Other'].map(c => c.name), ['Real Other Chan']);
});

test('partially covered groups stay in Other with only their uncovered state intact', () => {
    const fx = base();
    // section has one channel from Zed but not the whole group
    const s = { id: 1, name: 'Mix', groups: [], channels: [{ sourceId: 1, streamId: fx.grouped['Zed'][0].streamId }] };
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: [s], otherExpanded: true });
    assert.ok(m.keys.includes('Zed'));
    assert.equal(m.meta[Sections.OTHER_KEY].groupCount, 5);
});

test('search flattens: matching section channels first, then all matching groups, no Other wrapper', () => {
    const fx = base();
    const sections = [sec(1, 'NBA', fx, ['US| NBA']), sec(2, 'UK', fx, ['UK| Sport'])];
    const term = 'sky';
    const matching = fx.channels.filter(c => c.name.toLowerCase().includes(term));
    const grouped = {};
    for (const ch of matching) (grouped[ch.groupTitle] ||= []).push(ch);
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: grouped, sections, searchTerm: term });
    assert.deepEqual(m.keys, [Sections.sectionKey(2), 'UK| Sport']); // NBA section has no match -> omitted
    assert.equal(m.keys.includes(Sections.OTHER_KEY), false);
    assert.deepEqual(m.groupedChannels[Sections.sectionKey(2)].map(c => c.name), ['Sky 1', 'Sky 2']);

    // Unsectioned channels are still found
    const zg = { Zed: fx.grouped.Zed };
    const z = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: zg, sections, searchTerm: 'z1' });
    assert.deepEqual(z.keys, ['Zed']);
    assert.equal(z.meta['Zed'].nested, undefined);
});

test('no sections: plain alphabetical groups with a hint', () => {
    const fx = base();
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: [], favorites: [fx.channels[0]] });
    assert.deepEqual(m.keys, ['Favorites', 'Other', 'UK| Sport', 'US| NBA', 'US| NFL', 'Zed']);
    assert.equal(m.hasSections, false);
    assert.equal(m.showHint, true);
    assert.equal(m.meta['US| NBA'].categoryId, fx.catIds['US| NBA']);
    assert.match(Sections.hintHtml(), /right-click a group or channel/);
    // search never shows the hint
    assert.equal(Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: [], searchTerm: 'a' }).showHint, false);
});

test('hidden channels are filtered everywhere; empty sections/groups are dropped', () => {
    const fx = base();
    const hidden = new Set(['Lakers', 'Chiefs', 'Z1']);
    const isVisible = ch => !hidden.has(ch.name);
    const sections = [sec(1, 'NBA', fx, ['US| NBA']), sec(2, 'NFL', fx, ['US| NFL'])];
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections, otherExpanded: true, isVisible });
    assert.deepEqual(m.groupedChannels[Sections.sectionKey(1)].map(c => c.name), ['Bulls']);
    assert.equal(Sections.sectionKey(2) in m.groupedChannels, false);
    assert.equal(m.keys.includes('Zed'), false);
    assert.equal(m.meta[Sections.OTHER_KEY].groupCount, 2);
});

test('section channels outside any fully-included group still show; unknown ids are skipped', () => {
    const fx = base();
    const s = { id: 7, name: 'Picks', groups: [], channels: [
        { sourceId: 1, streamId: fx.grouped['Zed'][0].streamId }, { sourceId: 1, streamId: 'gone' }] };
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: [s] });
    assert.deepEqual(m.groupedChannels[Sections.sectionKey(7)].map(c => c.name), ['Z1']);
});

test('default collapse: sections over 50 channels start collapsed, small ones expanded, decided once', () => {
    const big = fixture({ Big: Array.from({ length: 60 }, (_, i) => `c${i}`), Small: ['a', 'b'] });
    const sections = [sec(1, 'Big', big, ['Big']), sec(2, 'Small', big, ['Small'])];
    const m = Sections.buildSidebarModel({ channels: big.channels, groupedChannels: big.grouped, sections });
    const collapsed = new Set([Sections.sectionKey(2)]); // e.g. blanket first-load collapse
    const seen = new Set();
    assert.equal(Sections.applyDefaultCollapse(m, collapsed, seen), true);
    assert.deepEqual([...collapsed], [Sections.sectionKey(1)]);
    // user later expands Big; it must not be re-collapsed
    collapsed.clear();
    assert.equal(Sections.applyDefaultCollapse(m, collapsed, seen), false);
    assert.equal(collapsed.size, 0);
});

test('header helpers and guide filter', () => {
    const fx = base();
    const e = Sections.headerExtras(Sections.sectionKey(3), { kind: 'section', sectionId: 3, name: 'A<b>' });
    assert.equal(e.label, 'A&lt;b&gt;');
    assert.match(e.attrs, /data-section-id="3"/);
    const g = Sections.headerExtras('US| NBA', { kind: 'group', sourceId: 1, categoryId: '100', nested: true });
    assert.match(g.attrs, /data-source-id="1" data-category-id="100"/);
    assert.equal(g.cls, 'nested-group');

    const s = sec(1, 'NBA', fx, ['US| NBA']);
    const picked = Sections.filterForGuide(fx.channels, 'section:1', [s], () => false);
    assert.deepEqual(picked.map(c => c.name), ['Lakers', 'Bulls']);
    assert.equal(Sections.filterForGuide(fx.channels, 'all', [s], () => false).length, fx.channels.length);
    assert.deepEqual(Sections.filterForGuide(fx.channels, 'favorites', [s], c => c.name === 'Z1').map(c => c.name), ['Z1']);
    assert.equal(Sections.parseGroupId('m3u_4_abc_def').categoryId, 'abc_def');
    assert.equal(Sections.parseGroupId('xtream_1_undefined'), null);
});

test('legacy Favorites pseudo-group in groupedChannels is never a provider group or search match', () => {
    const fx = base();
    const lakers = fx.channels.find(c => c.name === 'Lakers');
    const chiefs = fx.channels.find(c => c.name === 'Chiefs');
    const sections = [sec(1, 'NBA', fx, ['US| NBA']), sec(2, 'NFL', fx, ['US| NFL'])];
    // ChannelList passes groupedChannels with an unfiltered 'Favorites' key alongside search-filtered groups.
    const searchGrouped = { 'UK| Sport': fx.grouped['UK| Sport'].filter(c => c.name === 'Sky 1'), Favorites: [lakers, chiefs] };
    const searched = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: searchGrouped,
        favorites: [lakers, chiefs], sections, searchTerm: 'sky 1' });
    assert.deepEqual([...searched.keys], ['UK| Sport'], 'favorites/sections only show search matches; Favorites not duplicated');

    const idle = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: { ...fx.grouped, Favorites: [lakers] },
        favorites: [lakers], sections, otherExpanded: true });
    assert.equal(idle.keys.filter(k => k === 'Favorites').length, 1);
    assert.equal(idle.keys[0], 'Favorites');
    assert.equal(idle.meta['\u001fother'].groupCount, 3, 'Other counts provider groups only');
});

// Tree fixture: "Regional" parent (own group Zed) with children "Bay" (US| NBA) and "SoCal" (US| NFL).
function tree(fx) {
    const bay = { ...sec(11, 'Bay', fx, ['US| NBA']), parentId: 10 };
    const so = { ...sec(12, 'SoCal', fx, ['US| NFL']), parentId: 10 };
    const parentGroups = ['Zed', 'US| NBA', 'US| NFL'];
    const parent = { ...sec(10, 'Regional', fx, parentGroups), parentId: null, childIds: [11, 12] };
    return [parent, bay, so];
}

test('folder: collapsed shows only the folder header (combined count) and nothing below it', () => {
    const fx = base();
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: tree(fx) });
    assert.deepEqual(m.keys, [Sections.folderKey(10), Sections.OTHER_KEY]);
    assert.equal(m.meta[Sections.folderKey(10)].kind, 'folder');
    assert.equal(m.meta[Sections.folderKey(10)].channelCount, 4); // Zed(1) + Bay/NBA(2) + SoCal/NFL(1), combined
});

test('folder: expanded lists "(other)" direct channels then children nested', () => {
    const fx = base();
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: tree(fx),
        expandedFolders: new Set([10]) });
    assert.deepEqual(m.keys.slice(0, 4), [Sections.folderKey(10), Sections.sectionKey(10), Sections.sectionKey(11), Sections.sectionKey(12)]);
    assert.equal(m.meta[Sections.sectionKey(10)].name, 'Regional (other)');
    assert.equal(m.meta[Sections.sectionKey(10)].nested, true);
    assert.deepEqual(m.groupedChannels[Sections.sectionKey(10)].map(c => c.name), ['Z1']);
    assert.equal(m.meta[Sections.sectionKey(11)].nested, true);
    assert.deepEqual(m.groupedChannels[Sections.sectionKey(11)].map(c => c.name), ['Lakers', 'Bulls']);
    // groups fully included by a child never reach Other
    const open = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: tree(fx),
        expandedFolders: new Set([10]), otherExpanded: true });
    assert.deepEqual(open.keys.filter(k => !Sections.isSectionKey(k) && !Sections.isFolderKey(k)), [Sections.OTHER_KEY, 'Other', 'UK| Sport']);
});

test('folder: no "(other)" entry when every channel belongs to a child', () => {
    const fx = base();
    const [parent, bay, so] = tree(fx);
    const p2 = { ...parent, channels: [...bay.channels, ...so.channels], groups: [...bay.groups, ...so.groups] };
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: [p2, bay, so],
        expandedFolders: new Set([10]) });
    assert.deepEqual(m.keys.slice(0, 3), [Sections.folderKey(10), Sections.sectionKey(11), Sections.sectionKey(12)]);
});

test('search flattens a folder into "Parent > Child" entries plus the parent direct matches', () => {
    const fx = base();
    const term = 'l'; // Lakers, Bulls, Z1? (only names containing "l")
    const matching = fx.channels.filter(c => c.name.toLowerCase().includes(term));
    const grouped = {};
    for (const ch of matching) (grouped[ch.groupTitle] ||= []).push(ch);
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: grouped, sections: tree(fx), searchTerm: term,
        expandedFolders: new Set() });
    assert.equal(m.keys.some(k => Sections.isFolderKey(k) || k === Sections.OTHER_KEY), false);
    assert.equal(m.meta[Sections.sectionKey(11)].name, 'Regional › Bay');
    assert.deepEqual(m.groupedChannels[Sections.sectionKey(11)].map(c => c.name), ['Lakers', 'Bulls']);
    assert.equal(Sections.sectionKey(12) in m.groupedChannels, false, 'SoCal has no match for "l": omitted');
    // direct matches keep the parent name; empties omitted
    const z = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: { Zed: fx.grouped.Zed }, sections: tree(fx), searchTerm: 'z1' });
    assert.equal(z.meta[Sections.sectionKey(10)].name, 'Regional');
    assert.deepEqual(z.keys.slice(0, 1), [Sections.sectionKey(10)]);
    assert.equal(Sections.sectionKey(11) in z.groupedChannels, false);
});

test('default collapse: folders start collapsed (not in expanded set); children decided once when shown', () => {
    const fx = base();
    assert.equal(Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: tree(fx) }).meta[Sections.folderKey(10)].expanded, false);
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: tree(fx), expandedFolders: new Set([10]) });
    const collapsed = new Set(), seen = new Set();
    assert.equal(Sections.applyDefaultCollapse(m, collapsed, seen), true);
    assert.deepEqual([...seen].sort(), [10, 11, 12]);
    // subsections always start collapsed, even when small
    const childKeys = m.keys.filter(k => m.meta[k].kind === 'section' && m.meta[k].nested);
    assert.ok(childKeys.length > 0);
    assert.deepEqual([...collapsed].sort(), childKeys.sort());
    assert.equal(Sections.applyDefaultCollapse(m, collapsed, seen), false);
});

test('a parent without children renders as a plain section; folder header html', () => {
    const fx = base();
    const solo = { ...sec(1, 'Solo', fx, ['US| NFL']), parentId: null };
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, sections: [solo] });
    assert.equal(m.meta[Sections.sectionKey(1)].kind, 'section');
    assert.match(Sections.otherHeaderHtml({ kind: 'folder', sectionId: 9, name: 'A<b>', channelCount: 4, expanded: false }, ''),
        /folder-header[^"]*collapsed[\s\S]*A&lt;b&gt;[\s\S]*>4</);
});

// ---- reserved "Favorites" section ----
const K = Sections;
const favSec = (fx, extra = {}) => ({ ...sec(20, 'Favorites', fx, ['Zed']), parentId: null, ...extra });

test('reserved Favorites without children: one entry, starred first then section order, deduped, no legacy key', () => {
    const fx = base();
    const starred = [fx.channels.find(c => c.name === 'Lakers'), fx.grouped['Zed'][0]]; // Z1 is also in the section
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: { ...fx.grouped, Favorites: starred },
        favorites: starred, sections: [favSec(fx), sec(1, 'NFL', fx, ['US| NFL'])] });
    assert.deepEqual(m.keys.slice(0, 2), [K.sectionKey(20), K.sectionKey(1)]);
    assert.equal(m.keys.includes('Favorites'), false);
    assert.deepEqual(m.groupedChannels[K.sectionKey(20)].map(c => c.name), ['Lakers', 'Z1']);
    assert.equal(m.meta[K.sectionKey(20)].name, 'Favorites');
    assert.equal(m.meta[K.sectionKey(20)].reserved, true);
    // not listed again among normal sections
    assert.equal(m.keys.filter(k => k === K.sectionKey(20)).length, 1);
});

test('reserved Favorites with children: expanded folder at top with Starred, (other), children', () => {
    const fx = base();
    const bay = { ...sec(21, 'Suns', fx, ['US| NBA']), parentId: 20 };
    const den = { ...sec(22, 'Denver', fx, ['US| NFL']), parentId: 20 };
    const parent = { ...favSec(fx, { childIds: [21, 22] }), channels: [...sec(20, 'x', fx, ['Zed', 'US| NBA', 'US| NFL']).channels], groups: [] };
    const starred = [fx.channels.find(c => c.name === 'Sky 1')];
    const args = { channels: fx.channels, groupedChannels: { ...fx.grouped, Favorites: starred }, favorites: starred,
        sections: [sec(1, 'Other sec', fx, ['UK| Sport']), parent, bay, den] };
    const collapsed = Sections.buildSidebarModel(args);
    assert.deepEqual(collapsed.keys.slice(0, 2), [K.folderKey(20), K.sectionKey(1)]);
    assert.equal(collapsed.meta[K.folderKey(20)].channelCount, 5); // Sky 1 + Z1 + 2 + 1
    assert.equal(collapsed.meta[K.folderKey(20)].reserved, true);
    assert.equal(collapsed.keys.includes(K.STARRED_KEY), false);

    const m = Sections.buildSidebarModel({ ...args, expandedFolders: new Set([20]) });
    assert.deepEqual(m.keys.slice(0, 5), [K.folderKey(20), K.STARRED_KEY, K.sectionKey(20), K.sectionKey(21), K.sectionKey(22)]);
    assert.equal(m.meta[K.sectionKey(20)].name, 'Favorites (other)');
    assert.deepEqual(m.groupedChannels[K.STARRED_KEY].map(c => c.name), ['Sky 1']);
    assert.deepEqual(m.groupedChannels[K.sectionKey(20)].map(c => c.name), ['Z1']);

    // defaults: Favorites/Starred expanded, children collapsed, decided once
    const col = new Set([K.STARRED_KEY, K.sectionKey(20)]), seen = new Set();
    Sections.applyDefaultCollapse(m, col, seen);
    assert.equal(col.has(K.STARRED_KEY), false);
    assert.equal(col.has(K.sectionKey(21)), true);
    assert.equal(col.has(K.sectionKey(22)), true);

    // no hearts: Starred omitted
    const none = Sections.buildSidebarModel({ ...args, favorites: [], groupedChannels: fx.grouped, expandedFolders: new Set([20]) });
    assert.equal(none.keys.includes(K.STARRED_KEY), false);
    assert.equal(none.meta[K.folderKey(20)].channelCount, 4);
});

test('reserved Favorites search labels', () => {
    const fx = base();
    const bay = { ...sec(21, 'Suns', fx, ['US| NBA']), parentId: 20 };
    const parent = { ...favSec(fx, { childIds: [21] }), channels: sec(20, 'x', fx, ['Zed', 'US| NBA']).channels };
    const starred = [fx.grouped['Zed'][0], fx.channels.find(c => c.name === 'Chiefs')];
    const term = 'l';  // Lakers, Bulls (Suns child) ; Z1 no; Chiefs no
    const matching = fx.channels.filter(c => c.name.toLowerCase().includes(term) || c.name === 'Z1');
    const grouped = {};
    for (const ch of matching) (grouped[ch.groupTitle] ||= []).push(ch);
    grouped.Favorites = starred;
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: grouped, favorites: starred,
        sections: [parent, bay, sec(1, 'NFL', fx, ['US| NFL'])], searchTerm: term });
    assert.equal(m.meta[K.STARRED_KEY].name, 'Favorites › Starred');
    assert.deepEqual(m.groupedChannels[K.STARRED_KEY].map(c => c.name), ['Z1']); // Chiefs does not match
    assert.equal(m.meta[K.sectionKey(20)].name, 'Favorites');
    assert.deepEqual(m.groupedChannels[K.sectionKey(20)].map(c => c.name), ['Z1']);
    assert.equal(m.meta[K.sectionKey(21)].name, 'Favorites \u203a Suns');
    assert.deepEqual(m.groupedChannels[K.sectionKey(21)].map(c => c.name), ['Lakers', 'Bulls']);
    assert.ok(m.keys.indexOf(K.sectionKey(21)) < m.keys.indexOf(K.sectionKey(1)) || !m.keys.includes(K.sectionKey(1)), 'Favorites entries come first');
    assert.equal(m.keys.some(k => K.isFolderKey(k)), false);
});

test('guide filter: Favorites = starred + reserved section; reserved/children options handled by isReserved', () => {
    const fx = base();
    const parent = { ...favSec(fx, { childIds: [] }) };
    const starred = fx.channels.find(c => c.name === 'Chiefs');
    const picked = Sections.filterForGuide(fx.channels, 'favorites', [parent], ch => ch === starred);
    assert.deepEqual(picked.map(c => c.name).sort(), ['Chiefs', 'Z1']);
    // without a reserved section: just the starred ones
    assert.deepEqual(Sections.filterForGuide(fx.channels, 'favorites', [], ch => ch === starred).map(c => c.name), ['Chiefs']);
    assert.equal(Sections.isReserved({ parentId: null, name: ' FAVORITES ' }), true);
    assert.equal(Sections.isReserved({ parentId: 3, name: 'Favorites' }), false);
});

test('a provider group literally named "Favorites" does not collide with the reserved entries', () => {
    const fx = fixture({ Favorites: ['Real Fav Chan'], 'US| NFL': ['Chiefs'] });
    const lite = ch => ch;
    const m = Sections.buildSidebarModel({ channels: fx.channels, groupedChannels: fx.grouped, favorites: [fx.grouped['US| NFL'][0]],
        sections: [{ ...sec(5, 'Favorites', fx, ['US| NFL']), parentId: null }], otherExpanded: true });
    assert.equal(m.keys.includes('Favorites'), false, 'legacy key ignored; real group is not rendered under the legacy key');
    assert.ok(m.keys.includes(K.sectionKey(5)));
    assert.equal(m.meta[K.sectionKey(5)].kind, 'section');
});

test('displayName drops only the leading US/CA country tag', () => {
    assert.equal(Sections.displayName('US: ABC 15 (KNXV) PHOENIX HD'), 'ABC 15 (KNXV) PHOENIX HD');
    assert.equal(Sections.displayName('CA: TSN 1'), 'TSN 1');
    assert.equal(Sections.displayName('AT&T: PHOENIX SUNS ᴿᴬᵂ'), 'AT&T: PHOENIX SUNS ᴿᴬᵂ');
    assert.equal(Sections.displayName('NBA: PHOENIX SUNS'), 'NBA: PHOENIX SUNS');
    assert.equal(Sections.displayName('US:'), 'US:');
    assert.equal(Sections.displayName(null), '');
});
