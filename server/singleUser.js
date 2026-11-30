/**
 * Single-user mode (fork-specific).
 *
 * Enabled with SINGLE_USER_MODE=true. Every request is treated as the owner
 * account (the lowest-id admin, created automatically if no users exist), so
 * there is no login page, no user management and no 2FA. Existing favorites
 * and watch history stay attached to that account.
 *
 * Kept in its own file so merges from upstream rarely conflict.
 */
const db = require('./db');

const enabled = process.env.SINGLE_USER_MODE === 'true';
const OWNER_USERNAME = 'owner';

// /api/auth routes that still make sense with one implicit user.
const ALLOWED_AUTH_ROUTES = new Set(['/me', '/setup-required', '/session', '/logout']);

async function findOwner() {
    const admins = (await db.users.getAll()).filter(user => user.role === 'admin');
    return admins.sort((a, b) => a.id - b.id)[0] || null;
}

async function getOwner() {
    const existing = await findOwner();
    if (existing) return existing;
    try {
        await db.users.create({ username: OWNER_USERNAME, role: 'admin' }, { initialSetup: true });
    } catch (err) {
        // A concurrent request may have created it, or a non-admin user exists.
        if (!/Setup already completed|Username already exists/.test(err.message)) throw err;
    }
    const owner = await findOwner();
    if (!owner) throw new Error('Single-user mode: users exist but none is an admin');
    return owner;
}

/** Express middleware for /api: attaches the owner as the authenticated user. */
async function attachOwner(req, res, next) {
    try {
        const owner = await getOwner();
        req.user = req.authenticatedUser = { id: owner.id, username: owner.username, role: 'admin' };
        next();
    } catch (err) {
        next(err);
    }
}

/** Express middleware for /api/auth: answers /me and hides account-management routes. */
function authRoutesGuard(req, res, next) {
    if (req.method === 'GET' && req.path === '/me') {
        const { id, username, role } = req.user;
        return res.json({ id, username, role, singleUser: true });
    }
    if (ALLOWED_AUTH_ROUTES.has(req.path)) return next();
    res.status(404).json({ error: 'Not available in single-user mode' });
}

/** Registers single-user handling on the app. Must run before /api/auth is mounted. */
function install(app) {
    if (!enabled) return;
    console.log('Single-user mode enabled: authentication is disabled');
    app.get('/login.html', (req, res) => res.redirect('/'));
    app.use('/api', attachOwner);
    app.use('/api/auth', authRoutesGuard);
}

module.exports = { enabled, install, getOwner };
