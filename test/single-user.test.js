const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

async function startServer(t, seedDb) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodecast-single-user-test-'));
    if (seedDb) fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(seedDb));
    const child = spawn(process.execPath, ['server/index.js'], { cwd: path.join(__dirname, '..'),
        env: { ...process.env, PORT: '0', NODECAST_DATA_DIR: dir, SINGLE_USER_MODE: 'true',
            NODECAST_DISABLE_BACKGROUND_JOBS: 'true', JWT_SECRET: '', SESSION_SECRET: '', OIDC_ISSUER_URL: '' },
        stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(async () => {
        if (child.exitCode === null) {
            const closed = new Promise(resolve => child.once('close', resolve));
            child.kill();
            await closed;
        }
        fs.rmSync(dir, { recursive: true, force: true });
    });
    let output = '';
    const base = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 15000);
        child.stdout.on('data', chunk => {
            output += chunk;
            const match = output.match(/server running on http:\/\/localhost:(\d+)/);
            if (match) { clearTimeout(timer); resolve(`http://127.0.0.1:${match[1]}`); }
        });
        child.stderr.on('data', chunk => { output += chunk; });
        child.once('exit', code => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${output}`)); });
    });
    return (endpoint, options = {}) => fetch(`${base}${endpoint}`, { redirect: 'manual', ...options });
}

test('single-user mode serves the API without login and hides account management', async t => {
    const request = await startServer(t);

    for (const route of ['/api/sources', '/api/settings', '/api/history', '/api/favorites']) {
        assert.equal((await request(route)).status, 200, route);
    }

    const me = await (await request('/api/auth/me')).json();
    assert.deepEqual(me, { id: me.id, username: 'owner', role: 'admin', singleUser: true });
    assert.equal((await (await request('/api/auth/setup-required')).json()).setupRequired, false);

    // Concurrent first requests must not create a second account.
    await Promise.all(Array.from({ length: 5 }, () => request('/api/sources')));
    assert.equal((await (await request('/api/auth/me')).json()).id, me.id);

    for (const route of ['/api/auth/users', '/api/auth/2fa/status']) {
        assert.equal((await request(route)).status, 404, route);
    }
    assert.equal((await request('/api/auth/login', { method: 'POST' })).status, 404);

    const login = await request('/login.html');
    assert.equal(login.status, 302);
    assert.equal(login.headers.get('location'), '/');

    // Cross-site protection still applies without authentication.
    assert.equal((await request('/api/sources', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
});

test('single-user mode reuses the existing admin so favorites and history are kept', async t => {
    const request = await startServer(t, {
        sources: [], hiddenItems: [], favorites: [], nextId: 3,
        users: [
            { id: 1, username: 'viewer1', role: 'viewer', passwordHash: null },
            { id: 2, username: 'mark', role: 'admin', passwordHash: null }
        ]
    });
    const me = await (await request('/api/auth/me')).json();
    assert.equal(me.id, 2);
    assert.equal(me.username, 'mark');
});
