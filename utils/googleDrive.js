const { google } = require('googleapis');
const path = require('path');
const { Readable } = require('stream');

// Credentials: on Vercel put the service-account JSON in GOOGLE_SERVICE_ACCOUNT_JSON
// (raw JSON or base64). Locally driveKey.json still works.
function authOptions() {
    const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
    const scopes = ['https://www.googleapis.com/auth/drive'];
    if (raw) {
        const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
        return { credentials: JSON.parse(text), scopes };
    }
    return { keyFile: path.join(__dirname, '..', 'driveKey.json'), scopes };
}

let drive;
function getDrive() {
    if (!drive) drive = google.drive({ version: 'v3', auth: new google.auth.GoogleAuth(authOptions()) });
    return drive;
}

// Uploads an in-memory file (multer memoryStorage) — nothing is written to disk.
async function uploadFile(buffer, folderId, fileName, mimeType) {
    const response = await getDrive().files.create({
        resource: { name: fileName, parents: [folderId] },
        media: { mimeType: mimeType || 'image/jpeg', body: Readable.from(buffer) },
        fields: 'id, webViewLink, webContentLink',
    });
    return response.data;
}

async function createFolder(folderName, parentFolderId) {
    const folder = await getDrive().files.create({
        resource: {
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
