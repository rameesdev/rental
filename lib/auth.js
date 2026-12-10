const crypto = require('crypto');

// Constant-time comparison against the shared PASSWORD env var.
function checkPassword(given) {
    const expected = process.env.PASSWORD;
    if (typeof given !== 'string' || !given || !expected) return false;
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(a, b);
}

function listEnv(name, fallback = '') {
    return (process.env[name] || fallback)
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
}

const usernames = () => listEnv('USERNAMES');
// Users allowed to delete payments. Defaults to "B", which was hardcoded before.
const adminUsers = () => listEnv('ADMIN_USERS', 'B');
const isAdmin = (username) => adminUsers().includes(username);

module.exports = { checkPassword, usernames, isAdmin };
