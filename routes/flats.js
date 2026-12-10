const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const { randomUUID } = require('crypto');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const nodemailer = require('nodemailer');
const { Flat } = require('../models/Flat.js');
const { Backup, Month } = require('../models/Backup.js');
const { createFolder, uploadFile, getFile } = require('../utils/googleDrive.js');
const { checkPassword, usernames, isAdmin } = require('../lib/auth');

// Files stay in memory and go straight to Google Drive: Vercel has no writable disk,
// and the old ./uploads folder kept every passport scan forever.
// Vercel caps a request body at 4.5 MB, so keep the three files under that together.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024 } });
const cpUpload = upload.fields([
    { name: 'passportFront', maxCount: 1 },
    { name: 'passportBack', maxCount: 1 },
    { name: 'qrid', maxCount: 1 },
]);

const DRIVE_PARENT_FOLDER_ID = process.env.DRIVE_PARENT_FOLDER_ID || '1LlADbdd8NzANTgi39p5Hnc6XIASyKjxy';
const MONTH_RE = /^(0[1-9]|1[0-2])\/\d{4}$/;

const mailTransporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_EMAIL, pass: process.env.GMAIL_PASSWORD },
});

/* ---------- helpers ---------- */

// Parses a money value; returns null when it is not a finite number.
function toMoney(value) {
    if (value === '' || value === null || value === undefined) return null;
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

async function uploadDocs(files, folderId) {
    const out = {};
    for (const field of ['passportFront', 'passportBack', 'qrid']) {
        const f = files?.[field]?.[0];
        if (f) out[field] = await uploadFile(f.buffer, folderId, field, f.mimetype);
    }
    return out;
}

const findPerson = (flat, personId) => flat?.persons.find((p) => p.id === personId);

const toNumber = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
};

// Some older records hold rent/pending as text ("1750"), and MongoDB refuses $inc on
// text. When that happens, store that one person's rent/pending as numbers (same
// values) and run the update again.
async function withNumericBalance(flatName, personId, update) {
    try {
        return await update();
    } catch (err) {
        if (err.code !== 14) throw err; // 14 = TypeMismatch
        const raw = await Flat.collection.findOne({ name: flatName });
        const p = raw?.persons?.find((x) => x.id === personId);
        if (!p) throw err;
        await Flat.collection.updateOne(
            { name: flatName, persons: { $elemMatch: { id: personId, pending: p.pending, rent: p.rent } } },
            { $set: { 'persons.$.pending': toNumber(p.pending), 'persons.$.rent': toNumber(p.rent) } }
        );
        return update();
    }
}

/* ---------- flats ---------- */

router.post('/flats', async (req, res) => {
    try {
        const name = str(req.body.name, 100);
        if (!name) return res.status(400).json({ message: 'Flat name is required' });
        if (await Flat.exists({ name })) return res.json({ status: 'error', message: 'Flat name already exist' });
        const savedFlat = await Flat.create({ name, persons: [] });
        res.status(201).json(savedFlat);
    } catch (err) {
        if (err.code === 11000) return res.json({ status: 'error', message: 'Flat name already exist' });
        console.log(err.message);
        res.status(500).json({ message: err.message });
    }
});

// Payment histories are most of the data and only the History panel needs them,
// so the flats list leaves them out; the panel loads one person's history from
// /flats/:flat/persons/:id/history.
const NO_HISTORY = { 'persons.history': 0 };

const latestMonthName = async () =>
    (await Month.findOne({}, { month: 1 }).sort({ date: -1 }).lean())?.month;

router.get('/flats', async (req, res) => {
    try {
        const { username } = req.session;
        const admin = isAdmin(username);
        const { month } = req.query;
        if (month) {
            let flats;
            const latest = await latestMonthName();
            if (!latest || latest === month) flats = await Flat.find({}, NO_HISTORY);
            else {
                const oldMonth = await Month.findOne({ month }, { 'data.persons.history': 0 }).lean();
                flats = oldMonth ? oldMonth.data : [];
            }
            return res.json({ flats, username, isAdmin: admin });
        }
        // Not .lean(): some stored rent/pending values are text ("1750"); a hydrated
        // document casts them to numbers through the schema before they reach the page.
        const [flats, monthDocs] = await Promise.all([
            Flat.find({}, NO_HISTORY),
            Month.find({}, { month: 1 }).sort({ date: -1 }).lean(),
        ]);
        const months = monthDocs.map((m) => m.month);
        res.json({ flats, username, isAdmin: admin, months });
    } catch (err) {
        console.log(err.message);
        res.status(500).json({ message: err.message });
    }
});

// One person's payment history. ?month= picks a closed month's snapshot;
// without it, or for the latest month, the live history is returned.
router.get('/flats/:flatName/persons/:personId/history', async (req, res) => {
    try {
        const { flatName, personId } = req.params;
        const { month } = req.query;
        const latest = month ? await latestMonthName() : null;
        let person;
        if (month && latest && month !== latest) {
            const doc = await Month.findOne({ month }, { data: { $elemMatch: { name: flatName } } }).lean();
            person = doc?.data?.[0]?.persons?.find((p) => p.id === personId);
        } else {
            const flat = await Flat.findOne({ name: flatName }, { persons: { $elemMatch: { id: personId } } });
            person = flat?.persons?.[0];
        }
        if (!person) return res.status(404).json({ message: 'Person not found' });
        res.json({ history: person.history || [] });
    } catch (err) {
        console.log(err.message);
        res.status(500).json({ message: err.message });
    }
});

// Keeps only the history entries dated inside `month` (MM/YYYY) in the browser's
// time zone (tz = Date.getTimezoneOffset(), in minutes), which is all the
// statistics page uses.
function onlyMonthPayments(flats, month, tz) {
    const [m, y] = month.split('/').map(Number);
    const offset = (Number.isFinite(tz) ? tz : 0) * 60000;
    const start = Date.UTC(y, m - 1, 1) + offset;
    const end = Date.UTC(y, m, 1) + offset;
    return flats.map((f) => ({
        ...f,
        persons: (f.persons || []).map((p) => ({
            ...p,
            history: (p.history || []).filter((h) => {
                const t = new Date(h.date).getTime();
                return t >= start && t < end;
            }),
        })),
    }));
}

// Statistics load one month at a time (every snapshot holds all flats with their
// full history, so sending all months at once grows with every month).
// Without ?month=: the list of months plus the latest month.
// The latest month has no stored snapshot until it is closed, so it is filled
// with the live data here (this replaces the old MongoDB change stream).
router.get('/month-statitics', async (req, res) => {
    try {
        const monthDocs = await Month.find({}, { month: 1 }).sort({ date: -1 }).lean();
        const months = monthDocs.map((m) => m.month);
        const latest = months[0];
        const wanted = typeof req.query.month === 'string' ? req.query.month : latest;
        if (!wanted) return res.json({ months, data: [] });

        let data;
        if (wanted === latest) data = (await Flat.find()).map((f) => f.toJSON());
        else {
            const doc = await Month.findOne({ month: wanted }, { data: 1 }).lean();
            if (!doc) return res.status(404).json({ message: 'Month not found' });
            data = doc.data || [];
        }
        data = onlyMonthPayments(data, wanted, Number(req.query.tz));
        res.json({ months, data: [{ month: wanted, data }] });
    } catch (err) {
        console.log(err.message);
        res.status(500).json({ message: err.message });
    }
});

/* ---------- persons ---------- */

router.post('/flats/:flatName/persons', cpUpload, async (req, res) => {
    try {
        const { flatName } = req.params;
        const name = str(req.body.name);
        const mobile = str(req.body.mobile, 50);
        const rent = toMoney(req.body.rent);
        if (!name) return res.status(400).json({ message: 'Name is required' });
        if (rent === null || rent < 0) return res.status(400).json({ message: 'Rent must be a valid number' });

        if (!(await Flat.exists({ name: flatName }))) return res.status(404).json({ message: 'Flat not found' });

        const folderData = await createFolder(name, DRIVE_PARENT_FOLDER_ID);
        const docs = await uploadDocs(req.files, folderData.id);

        const newPerson = {
            id: randomUUID(),
            name,
            mobile,
            rent,
            pending: rent,
            history: [],
            folderId: folderData.id,
            ...docs,
        };
        await Flat.updateOne({ name: flatName }, { $push: { persons: newPerson } });
        res.status(201).json(newPerson);
    } catch (err) {
        console.log(err.message);
        res.status(500).json({ message: err.message });
    }
});

router.put('/flats/:flatId/persons/:personId', cpUpload, async (req, res) => {
    try {
        const { flatId, personId } = req.params;
        const name = str(req.body.name);
        const mobile = str(req.body.mobile, 50);
        const rent = toMoney(req.body.rent);
        const pending = toMoney(req.body.pending);
        if (!name) return res.status(400).json({ message: 'Name is required' });
        if (rent === null || rent < 0) return res.status(400).json({ message: 'Rent must be a valid number' });
        if (pending === null) return res.status(400).json({ message: 'Pending must be a valid number' });

        const flat = await Flat.findOne({ name: flatId }).lean();
        if (!flat) return res.status(404).json({ message: 'Flat not found' });
        const person = findPerson(flat, personId);
        if (!person) return res.status(404).json({ message: 'Person not found' });

        const set = {
            'persons.$.name': name,
            'persons.$.mobile': mobile,
            'persons.$.rent': rent,
            'persons.$.pending': pending,
        };
        if (req.files && Object.keys(req.files).length) {
            const folderId = person.folderId || (await createFolder(name, DRIVE_PARENT_FOLDER_ID)).id;
            set['persons.$.folderId'] = folderId;
            const docs = await uploadDocs(req.files, folderId);
            for (const [k, v] of Object.entries(docs)) set[`persons.$.${k}`] = v;
        }

        // Positional update: only this person's fields change, so a payment that
        // lands at the same moment is not overwritten by a whole-document save.
        const updatedFlat = await Flat.findOneAndUpdate(
            { name: flatId, 'persons.id': personId },
            { $set: set },
            { new: true }
        );
        res.json(updatedFlat);
    } catch (err) {
        console.log(err.message);
        res.status(500).json({ message: err.message });
    }
});

router.delete('/flats/:flatName/persons/:personId', async (req, res) => {
    try {
        const { flatName, personId } = req.params;
        const { password } = req.body || {};
        if (!password) return res.status(404).json({ message: 'password required' });
        if (!checkPassword(password)) return res.status(400).json({ message: 'wrong password' });

        const result = await Flat.updateOne({ name: flatName }, { $pull: { persons: { id: personId } } });
        if (!result.matchedCount) return res.status(404).json({ message: 'Flat not found' });
        res.json('success');
    } catch (err) {
        console.log(err.message);
        res.status(500).json({ message: err.message });
    }
});

/* ---------- payments ---------- */

router.post('/flats/:flatName/persons/:personId/payment', async (req, res) => {
    try {
        const { flatName, personId } = req.params;
        const amount = toMoney(req.body.amount);
        const method = str(req.body.method, 50);
        const transactionId = str(req.body.transactionId);
        const requestId = str(req.body.requestId, 100);
        if (amount === null) return res.status(400).json({ message: 'Amount must be a valid number' });
        if (!method) return res.status(400).json({ message: 'Payment method is required' });

        const entry = { date: new Date(), amount, method, transactionId, by: req.session.username };
        if (requestId) entry.requestId = requestId;

        // One atomic update: the balance change and the history entry are applied
        // together, and a repeated requestId (double click, retry) matches nothing.
        const personMatch = requestId
            ? { id: personId, 'history.requestId': { $ne: requestId } }
            : { id: personId };
        const updated = await withNumericBalance(flatName, personId, () =>
            Flat.findOneAndUpdate(
                { name: flatName, persons: { $elemMatch: personMatch } },
                { $inc: { 'persons.$.pending': -amount }, $push: { 'persons.$.history': entry } },
                { new: true }
            )
        );

        if (updated) return res.status(200).json(findPerson(updated, personId));

        const flat = await Flat.findOne({ name: flatName });
        if (!flat) return res.status(404).json({ message: 'Flat not found' });
        const person = findPerson(flat, personId);
        if (!person) return res.status(404).json({ message: 'Person not found' });
        // Same requestId already recorded: report success without charging again.
        return res.status(200).json(person);
    } catch (err) {
        console.log(err.message);
        res.status(500).json({ message: err.message });
    }
});

router.delete('/flats/:flatName/persons/:personId/payment/:paymentId', async (req, res) => {
    try {
        const { flatName, personId, paymentId } = req.params;
        const { password } = req.body || {};

        if (!isAdmin(req.session.username)) {
            return res.status(403).json({ message: 'Unauthorized to delete payment' });
        }
        if (!checkPassword(password)) return res.status(400).json({ message: 'Invalid password' });
        if (!mongoose.isValidObjectId(paymentId)) return res.status(404).json({ message: 'Payment not found' });

        const flat = await Flat.findOne({ name: flatName }).lean();
        if (!flat) return res.status(404).json({ message: 'Flat not found' });
        const person = findPerson(flat, personId);
        if (!person) return res.status(404).json({ message: 'Person not found' });
        const payment = person.history.find((h) => String(h._id) === paymentId);
        if (!payment) return res.status(404).json({ message: 'Payment not found' });

        const pid = new mongoose.Types.ObjectId(paymentId);
        // Only succeeds while the payment is still there, so two deletes of the
        // same payment cannot restore the amount twice.
        const result = await withNumericBalance(flatName, personId, () =>
            Flat.updateOne(
                { name: flatName, persons: { $elemMatch: { id: personId, 'history._id': pid } } },
                {
                    $inc: { 'persons.$.pending': toNumber(payment.amount) },
                    $pull: { 'persons.$.history': { _id: pid } },
                }
            )
        );
        if (!result.modifiedCount) return res.status(404).json({ message: 'Payment not found' });
        res.status(200).json({ message: 'Payment deleted successfully' });
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ message: 'Server error' });
    }
});

/* ---------- backup & months ---------- */

router.post('/backup', async (req, res) => {
    try {
        const { jsonData, csvContent } = req.body || {};
        if (!jsonData || typeof csvContent !== 'string') {
            return res.status(400).json({ error: 'jsonData and csvContent are required' });
        }
        // The page no longer holds payment histories, so the JSON backup is taken
        // from the database to keep it complete.
        const flats = (await Flat.find()).map((f) => f.toJSON());
        const date = jsonData.date || new Date();
        await Backup.create({ date, data: { date, flats }, csv: csvContent });

        // Awaited on purpose: a serverless function may be frozen as soon as the
        // response is sent, so a fire-and-forget email could never go out.
        let emailed = false;
        const receivers = (process.env.MANAGERS || '').split(',').map((v) => v.trim()).filter(Boolean);
        if (!receivers.length) {
            console.log('No MANAGERS emails set — skipping email');
        } else {
            try {
                await mailTransporter.sendMail({
                    from: process.env.GMAIL_EMAIL,
                    to: receivers.join(','),
                    subject: 'BSM Monthly Backup CSV',
                    text: 'Attached is the backup CSV for this month.',
                    attachments: [
                        { filename: 'backup.csv', content: Buffer.from(csvContent, 'utf8'), contentType: 'text/csv' },
                    ],
                });
                emailed = true;
            } catch (err) {
                console.log('Email send failed:', err.message);
            }
        }
        res.status(200).json({ message: 'Backup saved successfully.', emailed });
    } catch (error) {
        console.error('Error saving backup:', error.message);
        res.status(500).json({ error: 'Failed to save backup.' });
    }
});

router.post('/next-month', async (req, res) => {
    const { newMonth, password } = req.body || {};
    if (!checkPassword(password)) return res.status(400).json('wrong password');
    if (typeof newMonth !== 'string' || !MONTH_RE.test(newMonth)) return res.status(400).json('invalid month');
    try {
        if (await Month.exists({ month: newMonth })) return res.status(404).json('month already exist');

        // Freeze the month being closed: store its final state as its snapshot.
        const closing = await Month.findOne({}, { _id: 1 }).sort({ date: -1 }).lean();
        const snapshot = (await Flat.find()).map((f) => f.toJSON());

        try {
            await Month.create({ month: newMonth, date: Date.now(), data: [] });
        } catch (err) {
            // Unique index: a second click / parallel request loses here and
            // never adds the rent a second time.
            if (err.code === 11000) return res.status(404).json('month already exist');
            throw err;
        }

        if (closing) await Month.updateOne({ _id: closing._id }, { $set: { data: snapshot } });

        // Add one month's rent to every tenant's balance in a single server-side update.
        // $convert handles values stored as text ("1750"); missing/invalid count as 0.
        const num = (v) => ({ $convert: { input: v, to: 'double', onError: 0, onNull: 0 } });
        await Flat.updateMany({}, [
            {
                $set: {
                    persons: {
                        $map: {
                            input: '$persons',
                            as: 'p',
                            in: {
                                $mergeObjects: [
                                    '$$p',
                                    { pending: { $add: [num('$$p.pending'), num('$$p.rent')] } },
                                ],
                            },
                        },
                    },
                },
            },
        ]);
        res.json('success');
    } catch (err) {
        console.log('error creating new month: ' + err.message);
        res.status(500).json('server error');
    }
});

/* ---------- auth & documents ---------- */

router.get('/logout', (req, res) => {
    res.clearCookie('token');
    res.json('success');
});

router.post('/login', (req, res) => {
    try {
        const { username, password } = req.body || {};
        if (!username || !password) {
            return res.status(400).json({ status: 'error', message: 'Invalid credentials' });
        }
        if (!usernames().includes(username)) {
            return res.status(400).json({ status: 'error', message: 'User not found' });
        }
        if (!checkPassword(password)) {
            return res.status(400).json({ status: 'error', message: 'Wrong password' });
        }
        const token = jwt.sign({ username }, process.env.SECRET, { expiresIn: '14d' });
        res.cookie('token', token, {
            maxAge: 14 * 24 * 60 * 60 * 1000,
            httpOnly: true,
            sameSite: 'lax',
            secure: req.secure,
        });
        res.status(200).json({ status: 'success', message: 'Login successful' });
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ status: 'error', message: 'Server error, please try again later' });
    }
});

router.get('/documents/:id', async (req, res) => {
    try {
        const data = await getFile(req.params.id);
        res.set('Cache-Control', 'private, max-age=3600');
        res.send(Buffer.from(data));
    } catch (err) {
        const status = err.code === 404 || err.response?.status === 404 ? 404 : 500;
        console.error('Error fetching document:', err.message);
        res.status(status).json({ message: status === 404 ? 'Document not found' : 'Could not load document' });
    }
});

module.exports = router;
