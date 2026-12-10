const mongoose = require('mongoose');
const { Month } = require('../models/Backup');

// Serverless functions (Vercel) reuse the module between warm invocations, so the
// connection is cached on `global` and every request awaits the same promise.
const cached = global.__rentalDb || (global.__rentalDb = { promise: null });

function currentMonthStr(now = new Date()) {
    return `${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
}

// Makes sure at least one Month document exists (first run on an empty database).
async function ensureMonthExists() {
    if (await Month.exists({})) return; // exists() avoids loading a whole month snapshot
    const month = currentMonthStr();
    try {
        await Month.create({ month, date: new Date(), data: [] });
        console.log(`Created first month document for ${month}`);
    } catch (err) {
        if (err.code !== 11000) throw err; // another instance created it at the same time
    }
}

function connectDB() {
    if (!cached.promise) {
        if (!process.env.URI) throw new Error('URI (MongoDB connection string) is not set');
        cached.promise = mongoose
            .connect(process.env.URI, { serverSelectionTimeoutMS: 10000 })
            .then(async () => {
                console.log('Connected to MongoDB');
                await ensureMonthExists();
                return mongoose.connection;
            })
            .catch((err) => {
                cached.promise = null; // allow the next request to retry
                throw err;
            });
    }
    return cached.promise;
}

module.exports = { connectDB, currentMonthStr };
