// Minimal AES-256-GCM helpers built on the Web Crypto API.
// The key never leaves the browser: it is generated client-side and
// carried only in the URL fragment, which is never sent in HTTP requests.

const SendNoteCrypto = (() => {
  function bufToB64url(buf) {
    let bin = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64urlToBuf(str) {
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function bufToB64(buf) {
    let bin = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function b64ToBuf(str) {
    const bin = atob(str);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  // OWASP's current figure for PBKDF2-HMAC-SHA256. Each note records the
  // count it was made with, so notes made with an older one still open.
  const PBKDF2_ITERATIONS = 600_000;
  const MIN_PASSWORD_LENGTH = 8;

  // The password alone wouldn't do: it can be guessed offline by anyone with
  // the ciphertext, the server included. The link's key never reaches the
  // server, so only someone who has the link can even start guessing. Its
  // fixed length keeps the concatenation unambiguous.
  async function deriveKeyFromPassword(password, linkKey, salt, iterations, usages) {
    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(linkKey + password),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      usages
    );
  }

  // Either way a random key travels in the URL fragment, which browsers never
  // send to the server. Without a password it's the AES key itself; with one,
  // the AES key is derived from both (PBKDF2 + random salt).
  //
  // The returned `key` (a live CryptoKey, never serialized) lets a caller
  // encrypt an attached image with the same note key under its own fresh IV,
  // instead of minting and distributing a second secret.
  async function encrypt(plaintext, password) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plaintext);

    if (password) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const linkKey = bufToB64url(crypto.getRandomValues(new Uint8Array(32)));
      const key = await deriveKeyFromPassword(password, linkKey, salt, PBKDF2_ITERATIONS, ['encrypt']);
      const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);

      return {
        ciphertextB64: bufToB64(ciphertext),
        ivB64: bufToB64(iv),
        keyFragment: `p.${linkKey}`,
        password: { salt: bufToB64(salt), iterations: PBKDF2_ITERATIONS },
        key,
      };
    }

    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoded);
    const rawKey = await crypto.subtle.exportKey('raw', key);

    return {
      ciphertextB64: bufToB64(ciphertext),
      ivB64: bufToB64(iv),
      keyFragment: bufToB64url(rawKey),
      password: null,
      key,
    };
  }

  // Null if the link can't be opened. Finding that out before fetching
  // matters: a read-once note is gone as soon as it's fetched.
  //
  // A generated key is 32 bytes, so 43 base64url characters. Anything after
  // that is debris picked up with the link (a trailing "." or ")"); fewer
  // means the link was cut off. "p." in front means a password is needed as
  // well; the dot makes CLIs from before that format reject the link instead
  // of burning a note they can't decrypt.
  function parseLink({ search, hash }) {
    const match = /^#(p\.)?([A-Za-z0-9_-]{43})/.exec(hash);
    if (match) return { key: match[2], needsPassword: Boolean(match[1]) };
    // Those CLIs still make links with just this marker and no key.
    if (new URLSearchParams(search).get('p') === '1') return { key: '', needsPassword: true };
    return null;
  }

  async function decrypt(ciphertextB64, ivB64, keyFragment) {
    const rawKey = b64urlToBuf(keyFragment);
    const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
    const iv = new Uint8Array(b64ToBuf(ivB64));
    const ciphertext = b64ToBuf(ciphertextB64);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return { plaintext: new TextDecoder().decode(plainBuf), key };
  }

  async function decryptWithPassword(ciphertextB64, ivB64, password, linkKey, saltB64, iterations) {
    const salt = new Uint8Array(b64ToBuf(saltB64));
    const key = await deriveKeyFromPassword(password, linkKey, salt, iterations, ['decrypt']);
    const iv = new Uint8Array(b64ToBuf(ivB64));
    const ciphertext = b64ToBuf(ciphertextB64);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    return { plaintext: new TextDecoder().decode(plainBuf), key };
  }

  // Binary counterparts of encrypt/decrypt for an attached image, reusing an
  // already-derived note key (see `encrypt`/`decrypt` above) under a fresh IV.
  async function encryptBytes(arrayBuffer, key) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, arrayBuffer);
    return { ciphertext, ivB64: bufToB64(iv) };
  }

  async function decryptBytes(ciphertext, ivB64, key) {
    const iv = new Uint8Array(b64ToBuf(ivB64));
    return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  }

  return { MIN_PASSWORD_LENGTH, encrypt, parseLink, decrypt, decryptWithPassword, encryptBytes, decryptBytes };
})();

// Lets the CLI (bin/sendnote.js) reuse these exact helpers under Node, which
// provides the same Web Crypto/btoa/atob globals. A no-op in the browser.
if (typeof module !== 'undefined' && module.exports) module.exports = SendNoteCrypto;
