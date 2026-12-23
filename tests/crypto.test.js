'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('../public/crypto.js');

test('password notes need both the password and the link key', async () => {
  const password = 'correct horse';
  const encrypted = await crypto.encrypt('private note', password);
  const url = new URL(`https://send.example/n/${'A'.repeat(22)}#${encrypted.keyFragment}`);
  const link = crypto.parseLink(url);

  assert.match(encrypted.keyFragment, /^p\.[A-Za-z0-9_-]{43}$/);
  assert.equal(crypto.MIN_PASSWORD_LENGTH, 8);
  assert.deepEqual(link, { key: encrypted.keyFragment.slice(2), needsPassword: true });
  assert.equal(
    (await crypto.decryptWithPassword(
      encrypted.ciphertextB64,
      encrypted.ivB64,
      password,
      link.key,
      encrypted.password.salt,
      encrypted.password.iterations
    )).plaintext,
    'private note'
  );

  await assert.rejects(
    crypto.decryptWithPassword(
      encrypted.ciphertextB64,
      encrypted.ivB64,
      password,
      '',
      encrypted.password.salt,
      encrypted.password.iterations
    )
  );
  assert.equal(crypto.parseLink(new URL(`https://send.example/n/${'A'.repeat(22)}#p.${link.key.slice(0, -1)}`)), null);
});

test('unprotected links decrypt and legacy password links remain recognizable', async () => {
  const encrypted = await crypto.encrypt('plain note');
  const url = new URL(`https://send.example/n/${'A'.repeat(22)}#${encrypted.keyFragment}`);
  const link = crypto.parseLink(url);
  assert.equal(link.needsPassword, false);
  assert.equal((await crypto.decrypt(encrypted.ciphertextB64, encrypted.ivB64, link.key)).plaintext, 'plain note');

  const legacy = crypto.parseLink(new URL(`https://send.example/n/${'A'.repeat(22)}?p=1`));
  assert.deepEqual(legacy, { key: '', needsPassword: true });
});
