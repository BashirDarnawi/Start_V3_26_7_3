#!/usr/bin/env node
// Bug hunt group w03-passkeys: local-mode passkeys.
//   src-main-47#1    passkeySignIn handed the authenticator's DER (ASN.1) ES256 signature
//                    straight to WebCrypto, which takes raw r||s, so every sign-in failed.
//   lens-xss-html#1  Settings put the stored passkey id inside an inline onclick JS string;
//                    a quote in an imported id ended the string and the rest ran as code.
// Uses Node's real WebCrypto (spec-conformant like the browsers) and the authoritative src/.
// Run: node scripts/bughunt/passkeys.test.js
'use strict';
const nodeCrypto = require('crypto');
const fs = require('fs');
const path = require('path');
const loadBrowserSource = require('../helpers/load-browser-source.js');

let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   - ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL - ${name}\n       ${String(error && error.stack || error).split('\n').slice(0, 3).join('\n       ')}`);
  }
}
function assert(cond, message) { if (!cond) throw new Error(message || 'assertion failed'); }
const plainEscape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
// What the HTML parser hands to the attribute (and so to dataset / the handler source).
const decodeAttr = value => String(value).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const hex = bytes => Buffer.from(bytes).toString('hex');

function fixture() {
  const f = loadBrowserSource();
  const { sandbox } = f;
  // Adding and removing a passkey ship in admin-tools.js (src/04b-passkey-setup.js): run them on top, and the
  // startup stubs (removePasskey, passkeyRegisterCurrentUser) find them without a download.
  f.run(fs.readFileSync(path.join(__dirname, '..', '..', 'src', '04b-passkey-setup.js'), 'utf8'));
  sandbox.ensureAdminToolsLoaded = async () => {};
  const wc = nodeCrypto.webcrypto;
  const cryptoShim = { getRandomValues: v => wc.getRandomValues(v), subtle: wc.subtle, randomUUID: () => wc.randomUUID() };
  Object.assign(sandbox, { crypto: cryptoShim, TextEncoder, TextDecoder,
    btoa: s => Buffer.from(s, 'binary').toString('base64'), atob: s => Buffer.from(s, 'base64').toString('binary') });
  sandbox.window.crypto = cryptoShim;
  sandbox.window.PublicKeyCredential = function PublicKeyCredential() {};
  const notes = [];
  sandbox.console.error = () => {};
  sandbox.showNotification = (title, msg, type) => notes.push({ title, msg, type });
  f.run('Security').escapeHtml = plainEscape;
  f.notes = notes;
  return f;
}

// One device-held ES256 key and an assertion signed the way an authenticator signs it.
async function signedAssertion(f, { dsaEncoding = 'der', tamper = false } = {}) {
  const { publicKey, privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credBytes = nodeCrypto.randomBytes(32);
  const credId = credBytes.toString('base64url');
  const rpIdHash = nodeCrypto.createHash('sha256').update('localhost').digest();
  const authData = Buffer.concat([rpIdHash, Buffer.from([0x05, 0, 0, 0, 7])]);
  const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: 'AQEB', origin: f.sandbox.location.origin }));
  const signedData = Buffer.concat([authData, nodeCrypto.createHash('sha256').update(clientDataJSON).digest()]);
  const signature = nodeCrypto.sign('sha256', signedData, { key: privateKey, dsaEncoding });
  if (tamper) signature[signature.length - 1] ^= 0x01;
  // ArrayBuffers from the page's own realm, as the browser hands them over.
  const toAb = buf => { const out = f.run(`new Uint8Array(${buf.length})`); out.set(buf); return out.buffer; };
  const user = { id: 'u_1', name: 'Owner', email: 'owner@example.com', role: 'Admin', permissions: {},
    passkeys: [{ id: credId, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true }, alg: 'ES256', createdAt: 1 }] };
  f.state.users = [user];
  f.state.currentUser = null;
  f.sandbox.navigator.credentials.get = async () => ({ rawId: toAb(credBytes), response: {
    clientDataJSON: toAb(clientDataJSON), authenticatorData: toAb(authData), signature: toAb(signature) } });
  return { user, signature };
}

(async () => {
  // ---------------------------------------------------------------- src-main-47#1
  await check('src-main-47#1 a DER ES256 assertion from a real authenticator signs the passkey owner in', async () => {
    const f = fixture();
    const { signature } = await signedAssertion(f);
    assert(signature[0] === 0x30 && signature.length !== 64, 'fixture signature is DER, as WebAuthn requires');
    await f.sandbox.passkeySignIn();
    const last = f.notes[f.notes.length - 1] || {};
    assert(f.state.currentUser && f.state.currentUser.id === 'u_1', `signed in (before: "${last.title} - ${last.msg}", currentUser null)`);
    assert(last.title === 'Welcome!', `welcome toast, got ${JSON.stringify(last)}`);
  });

  await check('src-main-47#1 a tampered DER signature is still refused', async () => {
    const f = fixture();
    await signedAssertion(f, { tamper: true });
    await f.sandbox.passkeySignIn();
    const last = f.notes[f.notes.length - 1] || {};
    assert(f.state.currentUser === null, 'not signed in');
    assert(last.title === 'Passkey Login Failed' && last.msg === 'Passkey verification failed', `failure toast, got ${JSON.stringify(last)}`);
  });

  await check('src-main-47#1 DER -> r||s keeps 32-byte halves: strips the 0x00 sign byte, left-pads short integers', () => {
    const f = fixture();
    const conv = f.sandbox._ecdsaDerToRaw;
    assert(typeof conv === 'function', '_ecdsaDerToRaw exists');
    const r = Buffer.alloc(32, 0xab);                         // high bit set: DER adds a 0x00
    const s = Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.alloc(30, 0x11)]); // DER drops leading zeros
    const der = Buffer.concat([Buffer.from([0x30, 2 + 33 + 2 + 30, 0x02, 33, 0x00]), r, Buffer.from([0x02, 30]), s.subarray(2)]);
    const raw = conv(new Uint8Array(der));
    assert(raw.length === 64 && hex(raw) === hex(Buffer.concat([r, s])), `raw r||s, got ${hex(raw)}`);
    // Node's own DER and P1363 encodings of one signature agree after conversion.
    const { privateKey } = nodeCrypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    for (let i = 0; i < 16; i++) {
      const msg = Buffer.from(`m${i}`);
      const derSig = nodeCrypto.sign('sha256', msg, { key: privateKey, dsaEncoding: 'der' });
      const rawSig = conv(new Uint8Array(derSig));
      const pub = nodeCrypto.createPublicKey(privateKey);
      assert(nodeCrypto.verify('sha256', msg, { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(rawSig)), `converted signature ${i} verifies as r||s`);
    }
  });

  await check('src-main-47#1 malformed bytes pass through unchanged (verify then says no; nothing throws)', () => {
    const f = fixture();
    const conv = f.sandbox._ecdsaDerToRaw;
    for (const bad of [[1], [0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x00], [0x30, 0x06, 0x02, 0x01, 0x01, 0x03, 0x01, 0x01],
      [0x30, 0x26, 0x02, 0x22, ...Array(34).fill(0x7f), 0x02, 0x00]]) {
      const out = conv(new Uint8Array(bad));
      assert(hex(out) === hex(bad), `unchanged: ${hex(bad)} -> ${hex(out)}`);
    }
  });

  // ---------------------------------------------------------------- lens-xss-html#1
  await check('lens-xss-html#1 Settings never puts a passkey id inside an inline handler; Remove still removes that exact key', async () => {
    const f = fixture();
    const evil = "x');alert(document.domain);//";
    const safe = 'credential_' + 'A'.repeat(180) + '-_';
    const user = { id: 'admin', name: 'Owner', role: 'Admin', permissions: {},
      passkeys: [{ id: evil, publicKeyJwk: {} }, { id: safe, publicKeyJwk: {} }] };
    f.state.users = [user];
    f.state.currentUser = user;
    const html = String(f.run('renderSettingsView()'));
    const handlers = Array.from(html.matchAll(/\son\w+="([^"]*)"/g), m => decodeAttr(m[1]));
    const passkeyHandlers = handlers.filter(h => /removePasskey/.test(h));
    assert(passkeyHandlers.length === 2, `two Remove buttons, got ${passkeyHandlers.length}`);
    for (const h of passkeyHandlers) {
      assert(!h.includes('alert') && !h.includes('credential_'), `handler source carries no stored id (before: ${h})`);
    }
    // A click: the handler runs with this.dataset.passkeyId, which is the decoded attribute value.
    const ids = Array.from(html.matchAll(/data-passkey-id="([^"]*)"/g), m => decodeAttr(m[1]));
    assert(JSON.stringify(ids) === JSON.stringify([evil, safe]), `data-passkey-id holds the exact stored ids, got ${JSON.stringify(ids)}`);
    const calls = [];
    f.sandbox.alert = (...a) => calls.push(['alert', ...a]);
    f.sandbox.updateRecord = async (collection, id, patch) => { Object.assign(collection.find(u => u.id === id), patch); return true; };
    for (const [i, h] of passkeyHandlers.entries()) {
      f.run(`(function(){\n${h}\n})`).call({ dataset: { passkeyId: ids[i] } });
      await new Promise(resolve => setImmediate(resolve));
    }
    assert(!calls.length, `no injected code ran: ${JSON.stringify(calls)}`);
    assert(user.passkeys.length === 0, `both keys removed by their exact ids, left: ${JSON.stringify(user.passkeys.map(k => k.id))}`);
  });

  console.log(failed ? `\n${failed} check(s) failed` : '\nall passkey checks passed');
  process.exit(failed ? 1 : 0);
})();
