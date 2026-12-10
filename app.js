require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const path = require('path');
const { connectDB } = require('./lib/db');
const { usernames } = require('./lib/auth');

// Some local networks fail MongoDB SRV lookups; public resolvers work around it.
// Not needed (and not wanted) on Vercel.
if (!process.env.VERCEL) {
    try { require('dns').setServers(['8.8.8.8', '1.1.1.1']); } catch (_) { /* ignore */ }
}

const VIEWS = path.join(__dirname, 'views');
const app = express();
app.set('trust proxy', 1);

app.use(cookieParser());
app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ limit: '4mb', extended: true }));

app.get('/favicon.ico', (req, res) => res.sendFile(path.join(__dirname, 'bsm.PNG')));
app.get('/status', (req, res) => res.json({ status: 'ok' }));

// Connect (or reuse the cached connection) before anything touches the database.
app.use(async (req, res, next) => {
    try {
        await connectDB();
        next();
    } catch (err) {
        console.error('MongoDB connection error:', err.message);
        res.status(503).json({ message: 'Database unavailable, please retry' });
    }
});

// Auth: every route except login needs a valid JWT cookie.
app.use((req, res, next) => {
    if (req.path === '/api/login') return next();

    const isApi = req.path.startsWith('/api/');
    const reject = () =>
        isApi
            ? res.status(401).json({ message: 'Not logged in' })
            : res.sendFile(path.join(VIEWS, 'login.html'));

    const token = req.cookies?.token;
    if (!token) return reject();
    try {
        const decoded = jwt.verify(token, process.env.SECRET);
        if (!usernames().includes(decoded.username)) return reject();
        req.session = { username: decoded.username };
        return next();
    } catch (err) {
        return reject();
    }
});

app.use('/api', require('./routes/flats'));
app.get('/', (req, res) => res.sendFile(path.join(VIEWS, 'new.html')));
app.get('/new', (req, res) => res.sendFile(path.join(VIEWS, 'new.html')));
app.get('/statitics', (req, res) => res.sendFile(path.join(VIEWS, 'statitics.html')));

module.exports = app;
