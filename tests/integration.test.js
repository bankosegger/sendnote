'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const SendNoteCrypto = require('../public/crypto.js');
const IV = 'AAAAAAAAAAAAAAAA';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, description, timeoutMs = 10_000) {
  const end = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ''}`);
}

function docker(args, options = {}) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    ...options,
  }).trim();
}

function dockerBytes(args) {
  return execFileSync('docker', args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  return port;
}

function startRedis(container, volume) {
  const image = process.env.SENDNOTE_TEST_REDIS_IMAGE || 'redis:8-alpine';
  docker(['volume', 'create', volume]);
  docker([
    'run',
    '--detach',
    '--rm',
    '--name',
    container,
    '--publish',
    '127.0.0.1::6379',
    '--mount',
    `type=volume,source=${volume},target=/data`,
    image,
    'redis-server',
    '--appendonly',
    'yes',
    '--rdbcompression',
    'no',
  ]);
  const mapped = docker(['port', container, '6379/tcp']).split(/\r?\n/)[0];
  const port = Number(mapped.slice(mapped.lastIndexOf(':') + 1));
  assert.ok(Number.isInteger(port) && port > 0, `Docker returned an invalid Redis port: ${mapped}`);
  return { url: `redis://127.0.0.1:${port}`, port };
}

function redisCommand(container, ...args) {
  return docker(['exec', container, 'redis-cli', '--raw', ...args]);
}

function persistedFiles(container) {
  return docker(['exec', container, 'find', '/data', '-type', 'f'])
    .split(/\r?\n/)
    .filter((file) => file && (file === '/data/dump.rdb' || file.startsWith('/data/appendonlydir/')));
}

function persistedContains(container, marker, include) {
  return persistedFiles(container)
    .filter((file) => include(file))
    .some((file) => {
      try {
        return dockerBytes(['exec', container, 'cat', file]).includes(Buffer.from(marker));
      } catch (error) {
        // A rewrite can replace one AOF segment between find and cat.
        if (error.status === 1) return false;
        throw error;
      }
    });
}

function startServer({ redisUrl, workDir, imageDir, ...options }) {
  return (async () => {
    const port = await freePort();
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(imageDir, { recursive: true });
    const child = spawn(process.execPath, [path.join(root, 'server.js')], {
      cwd: workDir,
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        REDIS_URL: redisUrl,
        IMAGE_DIR: imageDir,
        TRUST_PROXY: '1',
        ...options,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (output += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (output += chunk));
    let stopped = false;
    const server = {
      base: `http://127.0.0.1:${port}`,
      port,
      imageDir,
      logs: () => output,
      clearLogs: () => (output = ''),
      async stop() {
        if (stopped) return;
        stopped = true;
        if (child.exitCode !== null || child.signalCode !== null) return;
        await new Promise((resolve) => {
          const force = setTimeout(() => child.kill('SIGKILL'), 2_000);
          force.unref();
          child.once('exit', () => {
            clearTimeout(force);
            resolve();
          });
          child.kill('SIGTERM');
        });
      },
    };

    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}): ${output}`);
      const response = await fetch(`${server.base}/healthz`);
      return response.ok;
    }, 'the Sendnote server to become ready');
    return server;
  })();
}

function headersFor(ip, extra = {}) {
  return { ...(ip ? { 'x-forwarded-for': ip } : {}), ...extra };
}

async function postNote(server, { ciphertext = 'QUJDRA==', iv = IV, ...fields } = {}, ip) {
  return fetch(`${server.base}/api/notes`, {
    method: 'POST',
    headers: headersFor(ip, { 'content-type': 'application/json' }),
    body: JSON.stringify({ ciphertext, iv, ...fields }),
  });
}

async function uploadImage(server, bytes, burn, ip) {
  return fetch(`${server.base}/api/images?burn=${burn ? '1' : '0'}`, {
    method: 'POST',
    headers: headersFor(ip, { 'content-type': 'application/octet-stream' }),
    body: bytes,
  });
}

async function getNote(server, id, ip) {
  return fetch(`${server.base}/api/notes/${id}`, { headers: headersFor(ip) });
}

function rawGet(server, pathname) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: server.port, method: 'GET', path: pathname }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.once('error', reject);
    request.end();
  });
}

function cli(server, args, { cwd, password, env = {} } = {}) {
  return spawnSync(process.execPath, [path.join(root, 'bin/sendnote.js'), ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      SENDNOTE_URL: server.base,
      ...(password ? { SENDNOTE_PASSWORD: password } : {}),
      ...env,
    },
  });
}

async function createLegacyPasswordNote(server, plaintext, password, ip) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const material = await crypto.webcrypto.subtle.importKey(
    'raw',
    Buffer.from(password),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  const key = await crypto.webcrypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 600_000, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  const ciphertext = Buffer.from(
    await crypto.webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, Buffer.from(plaintext))
  ).toString('base64');
  const response = await postNote(
    server,
    {
      ciphertext,
      iv: iv.toString('base64'),
      ttl: '1d',
      password: { salt: salt.toString('base64'), iterations: 600_000 },
    },
    ip
  );
  assert.equal(response.status, 200);
  const { id } = await response.json();
  return `${server.base}/n/${id}?p=1`;
}

function createRedisProxy(targetPort) {
  let server;
  let sockets = new Set();
  let port;

  return {
    get url() {
      return `redis://127.0.0.1:${port}`;
    },
    async start() {
      server = net.createServer((client) => {
        const upstream = net.connect(targetPort, '127.0.0.1');
        sockets.add(client);
        sockets.add(upstream);
        const close = () => {
          sockets.delete(client);
          sockets.delete(upstream);
          upstream.destroy();
          client.destroy();
        };
        client.once('error', close);
        upstream.once('error', close);
        client.once('close', close);
        upstream.once('close', close);
        client.pipe(upstream).pipe(client);
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port || 0, '127.0.0.1', resolve);
      });
      port = server.address().port;
    },
    async stop() {
      if (!server) return;
      const current = server;
      server = undefined;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise((resolve) => current.close(resolve));
    },
  };
}

test('security regression suite (requires Docker)', { timeout: 180_000 }, async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sendnote-test-'));
  const container = `sendnote-test-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const volume = `${container}-data`;
  const servers = [];
  let redisStarted = false;
  let volumeStarted = false;
  let proxy;

  try {
    volumeStarted = true;
    const redis = startRedis(container, volume);
    redisStarted = true;
    await waitFor(() => redisCommand(container, 'ping') === 'PONG', 'the test Redis to accept connections');

    const launchServer = async (label, options = {}, redisUrl = redis.url) => {
      const server = await startServer({
        redisUrl,
        workDir: path.join(scratch, `${label}-cwd`),
        imageDir: path.join(scratch, `${label}-images`),
        CREATE_RATE_LIMIT: '1000',
        READ_RATE_LIMIT: '1000',
        IMAGE_RATE_LIMIT: '1000',
        ...options,
      });
      servers.push(server);
      return server;
    };

    let app = await launchServer('main');

    await t.test('main page uses versioned script and stylesheet URLs', async () => {
      const html = await (await fetch(app.base)).text();
      assert.match(html, /\/app\.js\?v=[0-9a-f]{10}/);
      assert.match(html, /\/crypto\.js\?v=[0-9a-f]{10}/);
      assert.match(html, /\/style\.css\?v=[0-9a-f]{10}/);
    });

    await t.test('a read-once note has one winner, while a timed note can be read twice', async () => {
      const burnResponse = await postNote(app, {}, '192.0.2.1');
      const { id: burnId } = await burnResponse.json();
      const reads = await Promise.all(
        Array.from({ length: 40 }, (_, index) => getNote(app, burnId, `192.0.2.${index + 2}`))
      );
      assert.equal(reads.filter((response) => response.status === 200).length, 1);
      assert.equal(reads.filter((response) => response.status === 404).length, 39);

      const timedResponse = await postNote(app, { ttl: '7d' }, '192.0.2.50');
      const { id: timedId } = await timedResponse.json();
      assert.equal((await getNote(app, timedId, '192.0.2.51')).status, 200);
      assert.equal((await getNote(app, timedId, '192.0.2.52')).status, 200);
    });

    await t.test('daily byte quotas apply per address and do not block another address', async () => {
      const quota = await launchServer('quota', {
        IMAGE_BYTES_PER_IP: '1000000',
        NOTE_BYTES_PER_IP: '16',
      });
      assert.equal((await uploadImage(quota, Buffer.alloc(800_000), false, '198.51.100.1')).status, 200);
      assert.equal((await uploadImage(quota, Buffer.alloc(300_000), false, '198.51.100.1')).status, 429);
      assert.equal((await uploadImage(quota, Buffer.alloc(200_000), false, '198.51.100.2')).status, 200);

      assert.equal((await postNote(quota, {}, '198.51.100.3')).status, 200);
      assert.equal((await postNote(quota, {}, '198.51.100.3')).status, 200);
      assert.equal((await postNote(quota, {}, '198.51.100.3')).status, 429);
      assert.equal((await postNote(quota, {}, '198.51.100.4')).status, 200);
    });

    await t.test('a burn image can be downloaded only once under concurrent reads', async () => {
      const uploaded = await uploadImage(app, Buffer.alloc(256_000, 7), true, '203.0.113.1');
      assert.equal(uploaded.status, 200);
      const { pathname } = await uploaded.json();
      const reads = await Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          fetch(`${app.base}/api/images?p=${encodeURIComponent(pathname)}`, {
            headers: headersFor(`203.0.113.${index + 2}`),
          })
        )
      );
      assert.equal(reads.filter((response) => response.status === 200).length, 1);
      assert.equal(reads.filter((response) => response.status === 404).length, 39);
    });

    await t.test('an image cannot be claimed by a second note or referenced after expiry', async () => {
      const uploaded = await uploadImage(app, Buffer.from('encrypted image bytes'), false, '203.0.113.80');
      const { pathname } = await uploaded.json();
      const image = { pathname, iv: IV };
      assert.equal((await postNote(app, { ttl: '7d', image }, '203.0.113.81')).status, 200);
      const takeover = await postNote(app, { ttl: '1h', image }, '203.0.113.82');
      assert.equal(takeover.status, 400);
      assert.match((await takeover.json()).error, /image has expired/);
      assert.equal(
        (await postNote(app, { image: { pathname: `burn/${'a'.repeat(32)}`, iv: IV } }, '203.0.113.83')).status,
        400
      );
    });

    await t.test('of other sites, only the homepage can create notes, and none can read them', async () => {
      const allowedOrigin = async (pathname, method, origin, body) => {
        const headers = headersFor('203.0.113.90', { origin, 'content-type': 'application/json' });
        const response = await fetch(app.base + pathname, { method, headers, body });
        return response.headers.get('access-control-allow-origin');
      };
      const homepage = 'https://bankosegger.me';
      const note = JSON.stringify({ ciphertext: 'QUJDRA==', iv: IV });
      assert.equal(await allowedOrigin('/api/notes', 'OPTIONS', homepage), homepage);
      assert.equal(await allowedOrigin('/api/notes', 'POST', homepage, note), homepage);
      assert.equal(await allowedOrigin('/api/notes', 'POST', homepage, '{'), homepage);
      assert.equal(await allowedOrigin('/api/notes', 'OPTIONS', 'https://example.com'), null);

      const { id } = await (await postNote(app, { ttl: '1h' }, '203.0.113.91')).json();
      assert.equal(await allowedOrigin(`/api/notes/${id}`, 'OPTIONS', homepage), null);
      assert.equal(await allowedOrigin(`/api/notes/${id}`, 'GET', homepage), null);
      assert.equal(await allowedOrigin('/api/images', 'OPTIONS', homepage), null);
    });

    await t.test('malformed URLs return 400 without filling the application log', async () => {
      app.clearLogs();
      assert.equal((await rawGet(app, '/n/%FF')).status, 400);
      assert.equal((await rawGet(app, '/api/notes/%FF')).status, 400);
      assert.doesNotMatch(app.logs(), /URIError|TypeError|at Layer|at decode/);
    });

    await t.test('CLI password links round-trip and short new passwords are refused', async () => {
      const cwd = path.join(scratch, 'cli-password');
      fs.mkdirSync(cwd);
      const short = cli(app, ['send', '-p', 'private'], { cwd, password: 'seven77' });
      assert.equal(short.status, 1);
      assert.equal(short.stdout, '');
      assert.match(short.stderr, /too short/);

      const sent = cli(app, ['send', '-p', '-t', '1d', 'password note'], {
        cwd,
        password: 'correct horse',
      });
      assert.equal(sent.status, 0, sent.stderr);
      const link = sent.stdout.trim();
      assert.match(link, /\/n\/[A-Za-z0-9_-]{22}#p\.[A-Za-z0-9_-]{43}$/);
      const wrong = cli(app, ['read', link], { cwd, password: 'wrong password' });
      assert.equal(wrong.status, 1);
      assert.match(wrong.stderr, /Incorrect password/);
      const read = cli(app, ['read', link], { cwd, password: 'correct horse' });
      assert.equal(read.status, 0, read.stderr);
      assert.equal(read.stdout, 'password note');
    });

    await t.test('CLI still opens legacy password links', async () => {
      const cwd = path.join(scratch, 'cli-legacy');
      fs.mkdirSync(cwd);
      const link = await createLegacyPasswordNote(app, 'old password note', 'old-short', '198.51.100.90');
      const read = cli(app, ['read', link], { cwd, password: 'old-short' });
      assert.equal(read.status, 0, read.stderr);
      assert.equal(read.stdout, 'old password note');
    });

    await t.test('CLI keeps text and saves a read-once image after the requested path fails', async () => {
      const cwd = path.join(scratch, 'cli-image');
      fs.mkdirSync(cwd);
      const plaintext = 'invoice\u001b]52;c;ZXZpbA==\u0007 stays piped as text';
      const encrypted = await SendNoteCrypto.encrypt(plaintext);
      const originalImage = Buffer.from('test image bytes\u0000with binary data');
      const image = await SendNoteCrypto.encryptBytes(
        originalImage.buffer.slice(originalImage.byteOffset, originalImage.byteOffset + originalImage.byteLength),
        encrypted.key
      );
      const upload = await uploadImage(app, Buffer.from(image.ciphertext), true, '192.0.2.201');
      const { pathname } = await upload.json();
      const created = await postNote(
        app,
        {
          ciphertext: encrypted.ciphertextB64,
          iv: encrypted.ivB64,
          image: { pathname, iv: image.ivB64 },
        },
        '192.0.2.202'
      );
      const { id } = await created.json();
      const link = `${app.base}/n/${id}#${encrypted.keyFragment}`;
      const read = cli(app, ['read', link, '-o', 'missing-directory/image.bin'], { cwd });
      assert.equal(read.status, 1, read.stderr);
      assert.equal(read.stdout, plaintext);
      const fallback = path.join(cwd, `sendnote-${id}.bin`);
      assert.deepEqual(fs.readFileSync(fallback), originalImage);
      if (process.platform !== 'win32') assert.equal(fs.statSync(fallback).mode & 0o777, 0o600);
    });

    await t.test('malformed rate limit settings fall back to the default', async () => {
      const limited = await launchServer('bad-limit', { CREATE_RATE_LIMIT: '30 per hour' });
      const statuses = [];
      for (let index = 0; index < 31; index++) {
        statuses.push((await postNote(limited, {}, '192.0.2.220')).status);
      }
      assert.equal(statuses.filter((status) => status === 200).length, 30);
      assert.equal(statuses.at(-1), 429);
      assert.match(limited.logs(), /CREATE_RATE_LIMIT is not a valid number/);
    });

    await t.test('startup disk purge removes burned ciphertext and keeps live notes', async () => {
      const burnedMarker = crypto.randomBytes(60).toString('base64');
      const liveMarker = crypto.randomBytes(60).toString('base64');
      const burned = await postNote(app, { ciphertext: burnedMarker }, '192.0.2.230');
      const live = await postNote(app, { ciphertext: liveMarker, ttl: '7d' }, '192.0.2.231');
      const { id: burnedId } = await burned.json();
      const { id: liveId } = await live.json();

      await waitFor(
        () => /rdb_bgsave_in_progress:0/.test(redisCommand(container, 'info', 'persistence')) &&
          /aof_rewrite_in_progress:0/.test(redisCommand(container, 'info', 'persistence')),
        'the startup persistence rewrite to finish'
      );
      await delay(1_100);
      const lastSave = Number(redisCommand(container, 'lastsave'));
      assert.match(redisCommand(container, 'bgsave'), /^Background saving/);
      await waitFor(() => Number(redisCommand(container, 'lastsave')) > lastSave, 'a Redis snapshot to finish');
      const rdb = (file) => file === '/data/dump.rdb';
      const aof = (file) => file.startsWith('/data/appendonlydir/');
      const filesBefore = persistedFiles(container);
      assert.equal(persistedContains(container, burnedMarker, rdb), true, `snapshot contains burn note (files: ${filesBefore.join(', ')})`);
      assert.equal(persistedContains(container, burnedMarker, aof), true, `append-only log contains burn note (files: ${filesBefore.join(', ')})`);

      assert.equal((await getNote(app, burnedId, '192.0.2.232')).status, 200);
      assert.equal(await app.stop(), undefined);
      app = await launchServer('after-purge');
      await waitFor(
        () => !persistedContains(container, burnedMarker, (file) => rdb(file) || aof(file)),
        'burned note data to disappear from Redis persistence files',
        30_000
      );
      assert.equal((await getNote(app, burnedId, '192.0.2.233')).status, 404);
      assert.equal((await getNote(app, liveId, '192.0.2.234')).status, 200);
      assert.equal(persistedContains(container, liveMarker, (file) => rdb(file) || aof(file)), true);
    });

    await t.test('a read during Redis disconnection returns 503 and does not burn the note', async () => {
      proxy = createRedisProxy(Number(new URL(redis.url).port));
      await proxy.start();
      const unreliable = await launchServer('redis-outage', {}, proxy.url);
      const created = await postNote(unreliable, {}, '192.0.2.240');
      const { id } = await created.json();
      await proxy.stop();

      const during = await getNote(unreliable, id, '192.0.2.241');
      assert.equal(during.status, 503);
      assert.match((await during.json()).error, /Try again in a moment/);

      await proxy.start();
      await waitFor(async () => (await getNote(unreliable, id, '192.0.2.242')).status === 200, 'Redis reconnection to preserve the note');
      assert.equal((await getNote(unreliable, id, '192.0.2.243')).status, 404, 'successful burn read remains one-time');
    });
  } catch (error) {
    if (error.code === 'ENOENT' && error.syscall === 'spawnSync docker') {
      error.message = `Docker is required by the integration suite. Install/start Docker, then run npm test. ${error.message}`;
    }
    throw error;
  } finally {
    if (proxy) await proxy.stop().catch(() => {});
    await Promise.all(servers.map((server) => server.stop().catch(() => {})));
    if (redisStarted) {
      try {
        docker(['stop', '--time', '1', container]);
      } catch {
        // Docker also removes the container automatically once it has stopped.
      }
    }
    if (volumeStarted) {
      try {
        docker(['volume', 'rm', volume]);
      } catch {
        // The volume is unique to this run; Docker may already have removed it.
      }
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
