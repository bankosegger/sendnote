#!/usr/bin/env node
// Command-line client for sendnote. Encryption happens here, locally, with
// the exact same helpers the browser uses (public/crypto.js), so the server
// still only ever sees ciphertext and links are interchangeable with the
// web app in both directions.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseArgs } = require('util');
const SendNoteCrypto = require('../public/crypto.js');
const stripImageMetadata = require('../public/strip-metadata.js');
const { version } = require('../package.json');

const MAX_NOTE_BYTES = 150_000; // must match server.js
const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // must match server.js
const TTL_OPTIONS = ['burn', '1h', '1d', '7d']; // must match server.js
const TTL_LABELS = { '1h': '1 hour', '1d': '1 day', '7d': '7 days' };
// The standalone build served at /cli.js (see server.js) sets this global to
// the origin it was downloaded from, so an installed CLI needs no config.
const DEFAULT_SERVER = globalThis.SENDNOTE_DEFAULT_SERVER || 'https://send.phib.fyi';

const USAGE = `sendnote ${version} - zero-knowledge encrypted note sharing

Usage:
  sendnote send [text...] [options]   Encrypt a note and print its link
  sendnote read <link> [options]      Fetch and decrypt a note

  With no command, "send" is assumed. If no text is given, the note is read
  from stdin (pipe it in, or type it and end with Ctrl+D / Ctrl+Z Enter).

Send options:
  -t, --ttl <ttl>        burn (default, one read), 1h, 1d or 7d
  -p, --password         Also require a password (min ${SendNoteCrypto.MIN_PASSWORD_LENGTH} characters) to open it
  -i, --image <file>     Attach a JPEG, PNG, WebP or GIF image (max ${MAX_IMAGE_BYTES / 1024 / 1024}MB),
                         minus its metadata (EXIF, location and the like)
  -s, --server <url>     Server to use (default: $SENDNOTE_URL or ${DEFAULT_SERVER})

Read options:
  -o, --output <file>    Where to save an attached image
                         (default: ./sendnote-<id>.<ext>)

General:
  -h, --help             Show this help
  -v, --version          Show the version

Passwords are prompted for without echo. For scripts, set SENDNOTE_PASSWORD
instead.

Examples:
  sendnote "the wifi password is hunter2"
  cat secrets.env | sendnote send --ttl 1h
  sendnote send -p -i photo.jpg "see attached"
  sendnote read "https://send.phib.fyi/n/AbC...#key"
`;

class CliError extends Error {}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ttl: { type: 'string', short: 't', default: 'burn' },
      password: { type: 'boolean', short: 'p' },
      image: { type: 'string', short: 'i' },
      server: { type: 'string', short: 's' },
      output: { type: 'string', short: 'o' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });

  if (values.help) return void process.stdout.write(USAGE);
  if (values.version) return void process.stdout.write(`${version}\n`);

  const [command, ...rest] = positionals;
  if (command === 'read') return read(rest, values);
  if (command === 'send') return send(rest, values);
  return send(positionals, values);
}

async function send(textArgs, opts) {
  if (!TTL_OPTIONS.includes(opts.ttl)) {
    throw new CliError(`--ttl must be one of: ${TTL_OPTIONS.join(', ')}`);
  }
  const server = normalizeServer(opts.server || process.env.SENDNOTE_URL || DEFAULT_SERVER);

  let imageBytes;
  if (opts.image) {
    let stat;
    try {
      stat = fs.statSync(opts.image);
    } catch {
      throw new CliError(`Cannot read image: ${opts.image}`);
    }
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new CliError(`Image is too large (max ${MAX_IMAGE_BYTES / 1024 / 1024}MB).`);
    }
    imageBytes = stripImageMetadata(fs.readFileSync(opts.image));
    if (!imageBytes) {
      throw new CliError(
        'Only JPEG, PNG, WebP and GIF images can be attached: their metadata (like where a photo was taken) has to be removed first.'
      );
    }
  }

  // Ask for the password before reading the note from stdin: once a TTY
  // has been read to EOF it can't be used for the prompt any more.
  const password = opts.password ? await getPassword({ isNew: true }) : undefined;

  const text = textArgs.length > 0 ? textArgs.join(' ') : await readStdin(Boolean(imageBytes));
  if (!text.trim() && !imageBytes) {
    throw new CliError('Write something or attach an image first.');
  }
  if (Buffer.byteLength(text) > MAX_NOTE_BYTES) {
    throw new CliError(`Note is too long (max ${MAX_NOTE_BYTES / 1000} KB).`);
  }

  const { ciphertextB64, ivB64, keyFragment, password: passwordMeta, key } = await SendNoteCrypto.encrypt(
    text,
    password
  );

  let imageMeta;
  if (imageBytes) {
    const { ciphertext, ivB64: imageIvB64 } = await SendNoteCrypto.encryptBytes(imageBytes, key);
    status('Uploading image…');
    const { pathname } = await request(server, `/api/images?burn=${opts.ttl === 'burn' ? '1' : '0'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: ciphertext,
    });
    imageMeta = { pathname, iv: imageIvB64 };
  }

  const { id } = await request(server, '/api/notes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ciphertext: ciphertextB64,
      iv: ivB64,
      ttl: opts.ttl,
      ...(passwordMeta ? { password: passwordMeta } : {}),
      ...(imageMeta ? { image: imageMeta } : {}),
    }),
  });

  // Only the link goes to stdout, so `sendnote ... | pbcopy` works as expected.
  process.stdout.write(`${server}/n/${id}#${keyFragment}\n`);
  const expiryText =
    opts.ttl === 'burn'
      ? 'This link works exactly once, then the note is deleted. Unopened, it expires after 7 days.'
      : `This link works until it expires (${TTL_LABELS[opts.ttl]}).`;
  status(passwordMeta ? `${expiryText} Share the password separately.` : expiryText);
}

async function read(args, opts) {
  if (args.length !== 1) throw new CliError('Usage: sendnote read <link>');

  let url;
  try {
    url = new URL(args[0]);
  } catch {
    throw new CliError('That is not a valid sendnote link.');
  }
  const match = url.pathname.match(/^\/n\/([A-Za-z0-9_-]+)$/);
  if (!match) throw new CliError('That is not a valid sendnote link.');
  const id = match[1];
  const link = SendNoteCrypto.parseLink(url);

  if (!link) {
    throw new CliError(
      url.hash
        ? 'This link is incomplete or damaged, so it cannot be opened. Ask the sender for the full link.'
        : 'This link is missing its decryption key and cannot be opened.'
    );
  }

  // Prompt before fetching: for a burn note the fetch itself destroys it.
  const password = link.needsPassword ? await getPassword({ isNew: false }) : '';

  let note;
  try {
    note = await request(url.origin, `/api/notes/${encodeURIComponent(id)}`);
  } catch (err) {
    if (err.status === 404) throw new CliError('This note is gone — already read, expired, or the link is wrong.');
    throw err;
  }

  let plaintext, key;
  try {
    ({ plaintext, key } = note.password
      ? await SendNoteCrypto.decryptWithPassword(
          note.ciphertext,
          note.iv,
          password,
          link.key,
          note.password.salt,
          note.password.iterations
        )
      : await SendNoteCrypto.decrypt(note.ciphertext, note.iv, link.key));
  } catch {
    if (!note.password) throw new CliError('Failed to decrypt this note — the link may be broken.');
    throw new CliError(
      note.burnAfterRead
        ? 'Incorrect password. This note could only be opened once, so it is gone now.'
        : 'Incorrect password.'
    );
  }

  if (plaintext) {
    const { isTTY } = process.stdout;
    process.stdout.write(isTTY ? printable(plaintext) : plaintext);
    if (isTTY && !plaintext.endsWith('\n')) process.stdout.write('\n');
  }

  // A burn-mode image is deleted as soon as it's served, so always save it
  // rather than making it opt-in — skipping it would lose it for good.
  if (note.image) {
    const res = await fetchOrFail(url.origin, `/api/images?p=${encodeURIComponent(note.image.pathname)}`);
    if (!res.ok) throw new CliError('Failed to load the attached image.');
    const bytes = Buffer.from(
      await SendNoteCrypto.decryptBytes(await res.arrayBuffer(), note.image.iv, key)
    );
    saveImage(bytes, `sendnote-${id}`, opts.output);
  }

  status(
    note.burnAfterRead
      ? 'This note has been destroyed. It cannot be viewed again.'
      : 'This note will still expire on its own.'
  );
}

function normalizeServer(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`Invalid server URL: ${raw}`);
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    status(`Warning: ${url.origin} is not HTTPS; ciphertext will travel unencrypted.`);
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

async function fetchOrFail(base, pathAndQuery, init) {
  try {
    return await fetch(base + pathAndQuery, init);
  } catch {
    throw new CliError(`Could not reach ${base}`);
  }
}

async function request(base, pathAndQuery, init) {
  const res = await fetchOrFail(base, pathAndQuery, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new CliError(body.error || `Request failed (HTTP ${res.status}).`);
    err.status = res.status;
    throw err;
  }
  return body;
}

async function getPassword({ isNew }) {
  const fromEnv = process.env.SENDNOTE_PASSWORD;
  if (!fromEnv && !process.stdin.isTTY) {
    throw new CliError('stdin is not a terminal, so the password cannot be prompted for. Set SENDNOTE_PASSWORD.');
  }
  const password = fromEnv || (await promptHidden('Password: '));
  if (!password) throw new CliError('Password cannot be empty.');
  if (isNew && password.length < SendNoteCrypto.MIN_PASSWORD_LENGTH) {
    throw new CliError(`Password is too short (min ${SendNoteCrypto.MIN_PASSWORD_LENGTH} characters).`);
  }
  if (isNew && !fromEnv && (await promptHidden('Confirm password: ')) !== password) {
    throw new CliError('Passwords do not match.');
  }
  return password;
}

function promptHidden(prompt) {
  return new Promise((resolve) => {
    const { stdin, stderr } = process;
    let value = '';
    stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();

    function finish() {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stderr.write('\n');
    }

    function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          finish();
          return resolve(value);
        }
        if (ch === '\u0003') {
          finish();
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    }

    stdin.on('data', onData);
  });
}

async function readStdin(optional) {
  if (process.stdin.isTTY) {
    if (optional) return '';
    status('Type your note, then press Ctrl+D (Ctrl+Z then Enter on Windows):');
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// The note doesn't record the image's type (the browser just hands the bytes
// to an <img>), so pick a file extension from the magic bytes.
function sniffImageExtension(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif';
  if (b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  const brand = b.subarray(4, 12).toString('ascii');
  if (brand === 'ftypavif') return 'avif';
  if (brand === 'ftypheic' || brand === 'ftypmif1') return 'heic';
  return 'bin';
}

// The image may already be deleted server-side by now (burn mode), so a path
// that can't be written must not lose it: fall back to the default name here,
// then to the temp dir, which other users can read (hence mode 0600).
function saveImage(bytes, defaultName, requestedPath) {
  const ext = sniffImageExtension(bytes);
  const candidates = [
    requestedPath,
    freeFilename(defaultName, ext),
    freeFilename(path.join(os.tmpdir(), defaultName), ext),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      fs.writeFileSync(file, bytes, { mode: 0o600 });
      return status(`Image saved to ${path.resolve(file)}`);
    } catch (err) {
      status(`Could not save the image: ${err.message}`);
      process.exitCode = 1;
    }
  }
}

function freeFilename(base, ext) {
  let candidate = `${base}.${ext}`;
  for (let n = 1; fs.existsSync(candidate); n++) candidate = `${base}-${n}.${ext}`;
  return candidate;
}

// Notes and server errors come from other people, and terminals act on control
// characters: they can hide text, retitle the window or fill the clipboard.
function printable(text) {
  return text.replace(/(?![\n\t]|\r\n)\p{Cc}/gu, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function status(message) {
  process.stderr.write(`${printable(message)}\n`);
}

main(process.argv.slice(2)).catch((err) => {
  if (err instanceof CliError || err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || err.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    status(`sendnote: ${err.message}`);
  } else {
    status(`sendnote: ${err.stack || err}`);
  }
  // Not process.exit(): on Windows, exiting while fetch() handles are still
  // closing trips a libuv assertion.
  process.exitCode = 1;
});
