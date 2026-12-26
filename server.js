const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');
require('dotenv').config();

const app = express();
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://yonetim-ten.vercel.app';
app.use(cors({ origin: [FRONTEND_URL, 'http://localhost:5173'], credentials: true }));
app.use(express.json());

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

let savedTokens = null;

// Sağlık Kontrolü (Render & Uptime için)
app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'YONETIM Backend',
    googleConnected: Boolean(savedTokens),
  });
});

// 1. Google OAuth Başlatma URL'si
app.get('/api/oauth/google/url', (req, res) => {
  const scopes = [
    'https://www.googleapis.com/auth/drive.readonly',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/photospicker.mediaitems.readonly',
  ];
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: scopes,
  });
  res.json({ url });
});

// 2. Google OAuth Callback
app.get('/api/oauth/google/callback', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).send('Yetki kodu (code) eksik.');
  try {
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    savedTokens = tokens;
    res.send(`
      <html>
        <body style="font-family:sans-serif;text-align:center;padding:40px;">
          <h2>Google bağlantısı başarılı!</h2>
          <p>İzinler onaylandı. Aşağıdaki butona tıklayarak görselleri görüntüleyebilirsiniz.</p>
          <a href="${FRONTEND_URL}" style="display:inline-block;margin-top:16px;padding:10px 20px;background:#2563eb;color:#fff;border-radius:8px;text-decoration:none;">Görselleri Görüntüle</a>
        </body>
      </html>
    `);
  } catch (err) {
    res.status(500).send('Token alınamadı: ' + err.message);
  }
});

// 3. Bağlantı Durumu
app.get('/api/google/status', (req, res) => {
  res.json({ connected: Boolean(savedTokens) });
});

function ensureAuth(req, res, next) {
  if (!savedTokens) {
    return res.status(401).json({ error: 'Önce Google ile giriş yapıp izin verin.' });
  }
  oauth2Client.setCredentials(savedTokens);
  next();
}

// 4. Google Drive: Dosyaları Listele
app.get('/api/google/drive/files', ensureAuth, async (req, res) => {
  try {
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    const response = await drive.files.list({
      pageSize: 30,
      fields: 'files(id, name, mimeType, size, modifiedTime, webViewLink)',
    });
    res.json(response.data.files || []);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Google Drive: Dosya İndir (Stream)
app.get('/api/google/drive/download/:fileId', ensureAuth, async (req, res) => {
  const { fileId } = req.params;
  const destPath = path.join('/tmp', `${fileId}.bin`);
  try {
    const service = google.drive({ version: 'v3', auth: oauth2Client });
    const dest = fs.createWriteStream(destPath);
    const response = await service.files.get(
      { fileId, alt: 'media' },
      { responseType: 'stream' }
    );
    response.data
      .on('end', () => res.download(destPath))
      .on('error', () => res.status(500).json({ error: 'Dosya indirilemedi.' }))
      .pipe(dest);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Gmail: Mesajları Listele
app.get('/api/google/gmail/messages', ensureAuth, async (req, res) => {
  try {
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });
    const listRes = await gmail.users.messages.list({ userId: 'me', maxResults: 15 });
    const messages = listRes.data.messages || [];
    const details = await Promise.all(
      messages.map(async (m) => {
        const msg = await gmail.users.messages.get({
          userId: 'me',
          id: m.id,
          format: 'metadata',
          metadataHeaders: ['From', 'Subject', 'Date'],
        });
        return {
          id: m.id,
          snippet: msg.data.snippet,
          headers: msg.data.payload.headers,
        };
      })
    );
    res.json(details);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. Google Photos Picker API: Oturum Oluştur
app.post('/api/google/photos/session', ensureAuth, async (req, res) => {
  try {
    const accessToken = (await oauth2Client.getAccessToken()).token;
    const response = await fetch('https://photospicker.googleapis.com/v1/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    const data = await response.json();
    res.status(response.status).json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Google Photos Picker API: Seçilen Medyaları Getir
app.get('/api/google/photos/items/:sessionId', ensureAuth, async (req, res) => {
  try {
    const accessToken = (await oauth2Client.getAccessToken()).token;
    const response = await fetch(
      `https://photospicker.googleapis.com/v1/mediaItems?sessionId=${encodeURIComponent(req.params.sessionId)}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const data = await response.json();
    res.status(response.status).json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 4000;

app.get('/api/google/drive/file/:id', async (req, res) => {
  try {
    const drive = google.drive({ version: 'v3', auth: oauth2Client });
    const meta = await drive.files.get({ fileId: req.params.id, fields: 'name, mimeType' });
    const streamRes = await drive.files.get(
      { fileId: req.params.id, alt: 'media' },
      { responseType: 'stream' }
    );
    res.setHeader('Content-Type', meta.data.mimeType || 'application/octet-stream');
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(meta.data.name) + '"');
    }
    streamRes.data.pipe(res);
  } catch (err) {
    res.status(500).json({ error: 'Dosya alinamadi' });
  }
});

app.listen(PORT, () => console.log(`YONETIM Backend çalışıyor: http://localhost:${PORT}`));
