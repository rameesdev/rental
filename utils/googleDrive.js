// @googleapis/drive instead of the full googleapis package: it loads in ~0.2 s
// instead of ~2 s, which is paid on every Vercel cold start.
const { drive: driveApi, auth: googleAuth } = require('@googleapis/drive');
const path = require('path');
const { Readable } = require('stream');

// Credentials: on Vercel put the service-account JSON in GOOGLE_SERVICE_ACCOUNT_JSON
// (raw JSON or base64). Locally driveKey.json still works.
const SCOPES = ['https://www.googleapis.com/auth/drive'];

function createAuth() {
    const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    if (raw) {
        const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
        const key = JSON.parse(text);
        return new googleAuth.JWT({ email: key.client_email, key: key.private_key, scopes: SCOPES });
    }
    return new googleAuth.GoogleAuth({ keyFile: path.join(__dirname, '..', 'driveKey.json'), scopes: SCOPES });
}

let drive;
function getDrive() {
    if (!drive) drive = driveApi({ version: 'v3', auth: createAuth() });
    return drive;
}

// Uploads an in-memory file (multer memoryStorage) — nothing is written to disk.
async function uploadFile(buffer, folderId, fileName, mimeType) {
    const response = await getDrive().files.create({
        requestBody: { name: fileName, parents: [folderId] },
        media: { mimeType: mimeType || 'image/jpeg', body: Readable.from(buffer) },
        fields: 'id, webViewLink, webContentLink',
    });
    return response.data;
}

async function createFolder(folderName, parentFolderId) {
    const folder = await getDrive().files.create({
        requestBody: {
            name: folderName,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [parentFolderId],
        },
        fields: 'id',
    });
    return folder.data;
}

async function getFile(fileId) {
    const response = await getDrive().files.get({ fileId, alt: 'media' }, { responseType: 'arraybuffer' });
    return response.data;
}

module.exports = { createFolder, uploadFile, getFile };
