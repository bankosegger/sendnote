require('dotenv').config({ quiet: true });

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const helmet = require('helmet');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { ClientOfflineError } = require('redis');
const store = require('./store');
const { renderAdminPage, assetUrl } = require('./admin');

const app = express();
const PORT = process.env.PORT || 3000;
const IMAGE_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const DISK_PURGE_INTERVAL_MS = 60 * 60 * 1000;

// Both caps are on plaintext, which the clients check before uploading
// anything; AES-GCM adds a 16-byte tag to each ciphertext.
const GCM_TAG_BYTES = 16;
const MAX_NOTE_BYTES = 150_000;
const MAX_CIPHERTEXT_B64_LEN = Math.ceil((MAX_NOTE_BYTES + GCM_TAG_BYTES) / 3) * 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IV_B64_LEN = 16; // base64 length of the client's 12-byte AES-GCM IV (public/crypto.js)
const SALT_B64_LEN = 24; // base64 length of the client's 16-byte PBKDF2 salt (public/crypto.js)
const TTL_OPTIONS = new Set(['burn', '1h', '1d', '7d']);
const NOTE_ID_RE = /^[A-Za-z0-9_-]{22}$/; // shape of crypto.randomBytes(16).toString('base64url')
const ALLOWED_NOTE_BODY_KEYS = new Set(['ciphertext', 'iv', 'ttl', 'password', 'image']);
// The burn/ttl prefix is fixed by us at upload time (see POST /api/images)
// so GET /api/images can decide whether to delete-after-serving without
// trusting anything the client says on the download request itself. The
// exact shape also keeps client-supplied pathnames inside IMAGE_DIR (store.js).
const IMAGE_PATHNAME_RE = /^(burn|ttl)\/[a-f0-9]{32}$/;

const DEFAULT_ORIGIN = 'https://send.phib.fyi';
const HOST_RE = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const readSource = (file) => fs.readFileSync(path.join(__dirname, file), 'utf8').replace(/\r\n/g, '\n');

// Host is client-controlled: only a well-formed one is used, and every
// response that carries it is no-store, so a forged one isn't cached for
// anyone else.
function requestOrigin(req) {
  const host = req.get('host');
  return host && HOST_RE.test(host) ? `${req.protocol}://${host}` : DEFAULT_ORIGIN;
}

// Set TRUST_PROXY=1 when running behind a reverse proxy (nginx, Caddy, etc.)
// so req.ip / rate limiting see the real client IP from X-Forwarded-For.
if (process.env.TRUST_PROXY === '1') {
  app.set('trust proxy', 1);
}

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        imgSrc: ["'self'", 'blob:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  })
);

// Sites that may create notes from their visitors' browsers: the shell on the
// homepage, and its dev server. Only this exact path, so no other site can
// read notes. Ahead of the JSON parser, so that its errors can be read there too.
const SHELL_ORIGINS = ['https://bankosegger.me', 'http://localhost:4321'];

app.all('/api/notes', (req, res, next) => {
  const origin = req.get('Origin');
  res.vary('Origin');
  if (!SHELL_ORIGINS.includes(origin)) return next();
  res.set({
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  });
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.use(express.json({ limit: '1mb' }));

// The app page, with this server's origin filled in where link previews need
// an absolute URL. Registered ahead of express.static, which would serve the
// raw file for / and /index.html. /n/:id is the same page; the client routes
// on the path. Its scripts get versioned URLs, or a cache could pair files
// from two deploys, or keep serving one without a security fix.
const indexHtml = readSource('public/index.html').replace(
  /(?<=(?:src|href)=")\/([\w-]+\.(?:js|css))/g,
  (_, file) => assetUrl(file)
);
app.get(['/', '/index.html', '/n/:id'], (req, res) => {
  res
    .set('Cache-Control', 'no-store')
    .type('html')
    .send(indexHtml.replace(/__SENDNOTE_URL__/g, requestOrigin(req)));
});

app.use(express.static(path.join(__dirname, 'public')));

// A cache in front of the app that kept a copy of a read-once note would
// serve it a second time.
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

// Counters only feed the admin page, so a failing one must not fail the
// request it counts. Just the message: with Redis full, every request fails
// one, and the stack only points into the Redis client.
const tally = (...fields) => store.recordStats(...fields).catch((err) => console.error('stats failed:', err.message));

// express-rate-limit's default response, plus a tally.
function onRateLimited(req, res, next, options) {
  tally('rateLimited');
  res.status(options.statusCode).send(options.message);
}

// NaN would switch a limit off, since no count ever exceeds it.
function numberEnv(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (value >= 0) return value;
  console.error(`${name} is not a valid number, using ${fallback}`);
  return fallback;
}

// Caps the bytes one address can store per day. The request limits alone would
// let it fill the whole image store in under two hours. Kept in memory, like
// their counts, so no address ends up on disk.
function dailyQuota(maxBytes) {
  const usedBytes = new Map();
  setInterval(() => usedBytes.clear(), 24 * 60 * 60 * 1000).unref();
  return (req, bytes) => {
    const key = ipKeyGenerator(req.ip);
    const total = (usedBytes.get(key) || 0) + bytes;
    if (total > maxBytes) {
      tally('rateLimited');
      return false;
    }
    usedBytes.set(key, total);
    return true;
  };
}

const takeImageQuota = dailyQuota(numberEnv('IMAGE_BYTES_PER_IP', 50 * 1024 * 1024));
const takeNoteQuota = dailyQuota(numberEnv('NOTE_BYTES_PER_IP', 10 * 1024 * 1024));
const QUOTA_ERROR = { error: 'Too much stored from this address today. Try again tomorrow.' };

const createLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: numberEnv('CREATE_RATE_LIMIT', 30),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many notes created from this address. Try again later.' },
  handler: onRateLimited,
});

const readLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: numberEnv('READ_RATE_LIMIT', 60),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Slow down.' },
  handler: onRateLimited,
});

const imageLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: numberEnv('IMAGE_RATE_LIMIT', 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many images uploaded from this address. Try again later.' },
  handler: onRateLimited,
});

// The client encrypts the image bytes first (reusing the note's own AES key
// under a fresh IV — see public/crypto.js) and uploads the raw ciphertext
// here, ahead of note creation, so it never has to pass through our JSON
// body parser or its 1mb limit. If the note is never actually created, the
// cleanup that reserving it scheduled still reclaims it (see store.js).
app.post(
  '/api/images',
  imageLimiter,
  express.raw({ type: 'application/octet-stream', limit: MAX_IMAGE_BYTES + 1024 }),
  async (req, res, next) => {
    try {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'image data required' });
      }
      if (req.body.length > MAX_IMAGE_BYTES + GCM_TAG_BYTES) {
        return res.status(400).json({ error: 'image too large' });
      }
      if (!takeImageQuota(req, req.body.length)) {
        return res.status(429).json(QUOTA_ERROR);
      }

      const burn = req.query.burn === '1';
      const pathname = `${burn ? 'burn' : 'ttl'}/${crypto.randomBytes(16).toString('hex')}`;

      if (!(await store.reserveImage(pathname, req.body.length))) {
        return res.status(413).json({ error: 'image storage limit reached' });
      }
      // Written only once tracked, so after a crash or failed write the
      // cleanup sweep still reclaims both the file and its reserved bytes.
      await store.saveImage(pathname, req.body);
      tally('uploads');

      res.json({ pathname });
    } catch (err) {
      next(err);
    }
  }
);

// For a burn-mode image (pathname prefix fixed at upload time, see above),
// this is the one and only read: we delete it right after reading it,
// before responding, so a second request 404s the same way a second read of
// the note text already does.
app.get('/api/images', readLimiter, async (req, res, next) => {
  try {
    const pathname = req.query.p;
    if (typeof pathname !== 'string' || !IMAGE_PATHNAME_RE.test(pathname)) {
      return res.status(404).json({ error: 'not found' });
    }

    const burn = pathname.startsWith('burn/');
    const bytes = await store.readImage(pathname);
    // Requests racing for a burn image can all have read it by now, but only
    // one of them gets to delete it, and only that one may serve it.
    if (!bytes || (burn && !(await store.deleteImage(pathname)))) {
      return res.status(404).json({ error: 'not found' });
    }

    if (burn) {
      // If this fails, the cleanup sweep still frees the reserved bytes.
      await store.releaseImage(pathname).catch((err) => console.error('image release failed:', err.message));
    }

    res.set('Content-Type', 'application/octet-stream').send(bytes);
  } catch (err) {
    next(err);
  }
});

app.post('/api/notes', createLimiter, async (req, res, next) => {
  try {
    const body = req.body || {};

    if (Object.keys(body).some((key) => !ALLOWED_NOTE_BODY_KEYS.has(key))) {
      return res.status(400).json({ error: 'unexpected field in request body' });
    }

    const { ciphertext, iv, ttl, password, image } = body;

    if (typeof ciphertext !== 'string' || typeof iv !== 'string') {
      return res.status(400).json({ error: 'ciphertext and iv are required' });
    }
    if (ciphertext.length === 0 || ciphertext.length > MAX_CIPHERTEXT_B64_LEN) {
      return res.status(400).json({ error: 'note is empty or too large' });
    }
    // The client always generates a 12-byte AES-GCM IV (crypto.js), which is
    // exactly 16 base64 characters with no padding, so nobody (including A.) 
    // can send Base64-encoded images as IV.
    if (iv.length !== IV_B64_LEN) {
      return res.status(400).json({ error: 'invalid iv' });
    }
    if (!/^[A-Za-z0-9+/]+=*$/.test(ciphertext) || !/^[A-Za-z0-9+/]+$/.test(iv)) {
      return res.status(400).json({ error: 'ciphertext and iv must be base64' });
    }
    // Rejected rather than defaulted, so a client never reports an expiry
    // the note doesn't have.
    if (ttl !== undefined && !TTL_OPTIONS.has(ttl)) {
      return res.status(400).json({ error: 'invalid ttl' });
    }
    const mode = ttl ?? 'burn';

    // password is never sent — only the non-secret PBKDF2 salt/iterations
    // the browser derived the key with, so a later viewer can re-derive it.
    let passwordMeta;
    if (password !== undefined) {
      const { salt, iterations } = password || {};
      if (
        typeof salt !== 'string' ||
        salt.length !== SALT_B64_LEN ||
        !/^[A-Za-z0-9+/]+=*$/.test(salt) ||
        !Number.isInteger(iterations) ||
        iterations < 100_000 ||
        iterations > 2_000_000
      ) {
        return res.status(400).json({ error: 'invalid password metadata' });
      }
      passwordMeta = { salt, iterations };
    }

    // Just a pointer to the image the client already uploaded via
    // POST /api/images — the server never sees image plaintext here, only
    // where to find the ciphertext it already stored.
    let imageMeta;
    if (image !== undefined) {
      const { pathname, iv: imageIv } = image || {};
      if (
        typeof pathname !== 'string' ||
        !IMAGE_PATHNAME_RE.test(pathname) ||
        // A burn image is deleted on its first download, so it must not end
        // up on a timed note that can be opened again, nor the reverse.
        !pathname.startsWith(mode === 'burn' ? 'burn/' : 'ttl/') ||
        typeof imageIv !== 'string' ||
        imageIv.length !== IV_B64_LEN ||
        !/^[A-Za-z0-9+/]+$/.test(imageIv)
      ) {
        return res.status(400).json({ error: 'invalid image metadata' });
      }
      imageMeta = { pathname, iv: imageIv };
    }

    if (!takeNoteQuota(req, ciphertext.length)) {
      return res.status(429).json(QUOTA_ERROR);
    }

    const id = crypto.randomBytes(16).toString('base64url');

    if (!(await store.createNote(id, { ciphertext, iv, password: passwordMeta, image: imageMeta }, mode))) {
      return res.status(400).json({ error: 'The attached image has expired. Try sending the note again.' });
    }
    tally('created', `created:${mode}`, passwordMeta && 'created:password', imageMeta && 'created:image');

    res.json({ id });
  } catch (err) {
    next(err);
  }
});

app.get('/api/notes/:id', readLimiter, async (req, res, next) => {
  try {
    if (!NOTE_ID_RE.test(req.params.id)) {
      return res.status(404).json({ error: 'not found' });
    }
    const note = await store.consumeNote(req.params.id);
    if (!note) return res.status(404).json({ error: 'not found' });
    tally('opened', note.burnAfterRead && 'burned');

    // The image itself isn't deleted here even for a burn note — the client
    // hasn't downloaded it yet at this point, only the note text. Deletion
    // for a burn-mode image happens in GET /api/images instead, right after
    // it's actually served (see the comment there).
    const response = { ciphertext: note.ciphertext, iv: note.iv, burnAfterRead: note.burnAfterRead };
    if (note.password) response.password = note.password;
    if (note.image) response.image = { pathname: note.image.pathname, iv: note.image.iv };

    res.json(response);
  } catch (err) {
    next(err);
  }
});

// CLI distribution: `curl -fsSL <origin>/install.sh | sh` (or install.ps1 on
// Windows) downloads /cli.js, a standalone build of bin/sendnote.js with the
// modules it shares with the browser inlined. All three have this server's
// origin baked in so the installed CLI points back here without any
// configuration.
const inlineModule = (file) =>
  `(() => { const module = { exports: {} };\n${readSource(file)}\nreturn module.exports; })()`;
let distFiles;

function getDistFiles() {
  if (!distFiles) {
    const { version } = require('./package.json');
    // The CLI's own require() calls are routed through this shim, so its
    // relative imports resolve to inlined copies and everything else (fs,
    // path, util) falls through to Node's real require.
    const cli = [
      '#!/usr/bin/env node',
      `// sendnote CLI ${version} - standalone build generated by the sendnote server.`,
      'globalThis.SENDNOTE_DEFAULT_SERVER = __SENDNOTE_URL_JSON__;',
      'const bundled = {',
      `  '../public/crypto.js': ${inlineModule('public/crypto.js')},`,
      `  '../public/strip-metadata.js': ${inlineModule('public/strip-metadata.js')},`,
      `  '../package.json': { version: ${JSON.stringify(version)} },`,
      '};',
      `((require) => {\n${readSource('bin/sendnote.js').replace(/^#!.*\n/, '')}\n})((id) => bundled[id] || require(id));`,
      '',
    ].join('\n');
    distFiles = {
      '/cli.js': { type: 'application/javascript', body: cli },
      '/install.sh': { type: 'text/plain', body: readSource('install/install.sh') },
      '/install.ps1': { type: 'text/plain', body: readSource('install/install.ps1') },
    };
  }
  return distFiles;
}

app.get(['/cli.js', '/install.sh', '/install.ps1'], readLimiter, (req, res) => {
  const origin = requestOrigin(req);
  const { type, body } = getDistFiles()[req.path];
  res
    .set('Content-Type', `${type}; charset=utf-8`)
    .set('Cache-Control', 'no-store')
    .send(body.replace('__SENDNOTE_URL_JSON__', JSON.stringify(origin)).replace(/__SENDNOTE_URL__/g, origin));
});

app.get('/healthz', (req, res) => {
  res.status(200).send('ok');
});

// Stats page, enabled by setting ADMIN_PASSWORD. Basic auth is only safe
// because nginx serves the site over TLS.
const ADMIN_DAY_RANGES = [7, 30, 90];
const sha256 = (value) => crypto.createHash('sha256').update(value).digest();

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  skipSuccessfulRequests: true, // only failed logins count
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many attempts. Try again later.',
});

function requireAdmin(req, res, next) {
  const match = /^Basic\s+([A-Za-z0-9+/]+=*)$/i.exec(req.get('authorization') || '');
  const credentials = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
  const colon = credentials.indexOf(':');
  // Hashing both sides gives timingSafeEqual the equal lengths it requires.
  if (colon !== -1 && crypto.timingSafeEqual(sha256(credentials.slice(colon + 1)), sha256(process.env.ADMIN_PASSWORD))) {
    return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="sendnote admin", charset="UTF-8"').status(401).send('Authentication required');
}

app.get(
  '/admin/',
  (req, res, next) => {
    if (!process.env.ADMIN_PASSWORD) return next('route');
    // Browsers then scope the saved credentials to /admin/, not the whole site.
    if (!req.path.endsWith('/')) return res.redirect(301, `/admin/${req.originalUrl.slice(req.path.length)}`);
    next();
  },
  adminLimiter,
  requireAdmin,
  async (req, res, next) => {
    try {
      const days = ADMIN_DAY_RANGES.includes(Number(req.query.days)) ? Number(req.query.days) : 30;
      const [current, daily] = await Promise.all([store.currentStats(), store.dailyStats(days)]);
      res
        .set('Cache-Control', 'no-store')
        .type('html')
        .send(renderAdminPage({ current, daily, days, ranges: ADMIN_DAY_RANGES }));
    } catch (err) {
      next(err);
    }
  }
);

// Last-resort error handler: never leak stack traces. Errors with a 4xx status
// (malformed JSON, oversized or aborted uploads, undecodable URLs) are the
// client's doing, and logging them would let anyone fill the disk; anything
// else, like a Redis failure, is ours and gets logged.
app.use((err, req, res, next) => {
  if (err.status < 500) {
    return res
      .status(err.status)
      .json({ error: err.type === 'entity.too.large' ? 'request body too large' : 'malformed request' });
  }
  // Already logged as a connection error (store.js).
  if (err instanceof ClientOfflineError) {
    return res.status(503).json({ error: 'The server is briefly unavailable. Try again in a moment.' });
  }
  // Redis at its maxmemory (compose.yaml) refuses new data until notes expire.
  if (/^OOM /.test(err.message)) {
    console.error('redis is full:', err.message);
    return res.status(503).json({ error: 'The server is full right now. Try again later.' });
  }
  console.error(err);
  res.status(500).json({ error: 'internal error' });
});

// Reclaims images whose notes expired (or were burned but never read)
// without ever being explicitly deleted — see the comment on
// IMAGE_CLEANUP_KEY in store.js.
async function cleanupDueImages() {
  for (const pathname of await store.dueImageCleanups()) {
    try {
      await store.deleteImage(pathname);
      await store.releaseImage(pathname);
    } catch (err) {
      console.error('image cleanup failed', pathname, err);
    }
  }
}

store
  .connect()
  .then(() => {
    const server = app.listen(PORT, () => {
      console.log(`sendnote listening on http://localhost:${PORT}`);
    });

    const runCleanup = () => cleanupDueImages().catch((err) => console.error('image cleanup failed', err));
    runCleanup();
    setInterval(runCleanup, IMAGE_CLEANUP_INTERVAL_MS);

    const runDiskPurge = () => store.purgeDeletedFromDisk().catch((err) => console.error('disk purge failed', err));
    runDiskPurge();
    setInterval(runDiskPurge, DISK_PURGE_INTERVAL_MS);

    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.on(signal, () => {
        server.close(() => process.exit(0));
      });
    }
  })
  .catch((err) => {
    console.error('startup failed', err);
    process.exit(1);
  });
