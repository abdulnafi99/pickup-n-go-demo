const path = require('path');
const express = require('express');

const pushHandler = require('./api/push');
const loyaltyHandler = require('./api/loyalty');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT = __dirname;

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// Serverless API endpoints migrated from Vercel /api/*.js
const wrapHandler = (handler) => async (req, res) => {
  try {
    await handler(req, res);
  } catch (err) {
    console.error('API error:', err && err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal server error' });
    }
  }
};

app.all('/api/push', wrapHandler(pushHandler));
app.all('/api/loyalty', wrapHandler(loyaltyHandler));

// Headers migrated from vercel.json
app.get('/sw.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(ROOT, 'sw.js'));
});

app.get('/manifest.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/manifest+json');
  res.sendFile(path.join(ROOT, 'manifest.json'));
});

app.get('/offline.html', (_req, res) => {
  res.sendFile(path.join(ROOT, 'offline.html'));
});

// Serve only public client asset directories (never expose api/, server.js, configs, etc.)
app.use('/css', express.static(path.join(ROOT, 'css')));
app.use('/js', express.static(path.join(ROOT, 'js')));
app.use('/icons', express.static(path.join(ROOT, 'icons')));
app.use('/img', express.static(path.join(ROOT, 'img')));

app.get(['/', '/index.html'], (_req, res) => {
  res.sendFile(path.join(ROOT, 'index.html'));
});

// Reject unknown API routes with JSON 404
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// SPA fallback for client navigation (Express 5-compatible)
app.use((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).end();
  }
  if (path.extname(req.path)) {
    return res.status(404).end();
  }
  res.sendFile(path.join(ROOT, 'index.html'));
});

app.listen(PORT, HOST, () => {
  console.log(`PICK UP N GO server listening on http://${HOST}:${PORT}`);
});
