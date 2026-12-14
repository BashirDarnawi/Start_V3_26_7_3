// PASSKEY SETUP (lazy, admin-tools.js): adding a passkey to this account and removing one, in local mode,
// plus the CBOR decoder only registration uses. Settings is their only caller; the startup stubs with the
// old names (src/04-permissions.js) load this bundle and call the *Now functions here. Sign-in
// (passkeySignIn) and the helpers it shares (_sha256, _concatBytes, _ecdsaDerToRaw, _getRpId,
// _isPasskeySupported) stay in the startup bundle.

// Minimal CBOR decoder for WebAuthn objects (maps/arrays/bytes/ints/strings)
function _cborDecode(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let offset = 0;

  function read(n) {
    const end = offset + n;
    if (end > bytes.length) throw new Error('CBOR: out of range');
    const out = bytes.slice(offset, end);
    offset = end;
    return out;
  }

  function readUInt(ai) {
    if (ai < 24) return ai;
    if (ai === 24) return read(1)[0];
    if (ai === 25) {
      const v = read(2);
      return (v[0] << 8) | v[1];
    }
    if (ai === 26) {
      const v = read(4);
      return (v[0] * 2 ** 24) + (v[1] << 16) + (v[2] << 8) + v[3];
    }
    throw new Error('CBOR: unsupported int size');
  }

  function decodeItem() {
    const first = read(1)[0];
    const major = first >> 5;
    const ai = first & 0x1f;

    if (major === 0) return readUInt(ai);
    if (major === 1) return -1 - readUInt(ai);
    if (major === 2) {
      const len = readUInt(ai);
      return read(len); // Uint8Array
    }
    if (major === 3) {
      const len = readUInt(ai);
      const s = read(len);
      return new TextDecoder().decode(s);
    }
    if (major === 4) {
      const len = readUInt(ai);
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(decodeItem());
      return arr;
    }
    if (major === 5) {
      const len = readUInt(ai);
      const m = new Map();
      for (let i = 0; i < len; i++) {
        const k = decodeItem();
        const v = decodeItem();
        m.set(k, v);
      }
      return m;
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22) return null;
      if (ai === 23) return undefined;
    }
    throw new Error('CBOR: unsupported type');
  }

  const value = decodeItem();
  return { value, readBytes: offset };
}

async function passkeyRegisterCurrentUserNow() {
  try {
    if (isServerModeEnabled()) {
      showNotification(
        state.language === 'ar' ? 'غير متاح' : 'Not Available',
        state.language === 'ar'
          ? 'إضافة مفتاح مرور تتطلب دعم WebAuthn على الخادم (قريباً).'
          : 'Adding a passkey requires server WebAuthn endpoints (coming soon).',
        'info'
      );
      return;
    }
    if (!_isPasskeySupported()) {
      showNotification(state.language === 'ar' ? 'غير مدعوم' : 'Not Supported', state.language === 'ar' ? 'مفاتيح المرور تتطلب HTTPS أو localhost.' : 'Passkeys require HTTPS or localhost.', 'error');
      return;
    }
    if (!state.currentUser?.id) {
      showNotification(state.language === 'ar' ? 'غير مسجل الدخول' : 'Not Logged In', state.language === 'ar' ? 'الرجاء تسجيل الدخول أولاً لإضافة مفتاح مرور.' : 'Please login first to add a passkey.', 'error');
      return;
    }

    const rpId = _getRpId();
    if (!rpId) {
      showNotification(state.language === 'ar' ? 'غير مدعوم' : 'Not Supported', state.language === 'ar' ? 'مفاتيح المرور تتطلب أصل ويب (HTTPS/localhost).' : 'Passkeys require a web origin (HTTPS/localhost).', 'error');
      return;
    }

    const user = state.users.find(u => u && !u._deleted && u.id === state.currentUser.id) || state.currentUser;
    const challenge = crypto.getRandomValues(new Uint8Array(32));

    const publicKey = {
      challenge,
      rp: { name: t('appName') },
      user: {
        id: new TextEncoder().encode(String(user.id)),
        name: String(user.email || user.id),
        displayName: String(user.name || user.email || user.id)
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 } // ES256
      ],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred'
      },
      timeout: TIME_CONSTANTS.WEBAUTHN_TIMEOUT_MS,
      attestation: 'none'
    };

    const cred = await navigator.credentials.create({ publicKey });
    if (!cred) throw new Error('Passkey creation cancelled');

    const rawId = cred.rawId;
    const credentialId = _bufToB64url(rawId);

    // Parse attestationObject → authData → COSE key
    const attObj = new Uint8Array(cred.response.attestationObject);
    const { value: attMap } = _cborDecode(attObj);
    if (!(attMap instanceof Map)) throw new Error('Invalid attestation');
    const authData = attMap.get('authData');
    if (!(authData instanceof Uint8Array)) throw new Error('Invalid authData');

    const view = new DataView(authData.buffer, authData.byteOffset, authData.byteLength);
    const flags = authData[32];
    const hasAttestedCredData = (flags & 0x40) !== 0;
    if (!hasAttestedCredData) throw new Error('Authenticator did not return credential data');

    // authData layout: rpIdHash(32) | flags(1) | signCount(4) | aaguid(16) | credIdLen(2) | credId | coseKey
    let p = 37; // 32 + 1 + 4
    p += 16; // aaguid
    const credIdLen = (authData[p] << 8) | authData[p + 1];
    p += 2;
    const credIdBytes = authData.slice(p, p + credIdLen);
    p += credIdLen;
    const coseBytes = authData.slice(p);
    const { value: coseKey } = _cborDecode(coseBytes);
    if (!(coseKey instanceof Map)) throw new Error('Invalid COSE key');

    const kty = coseKey.get(1);
    const alg = coseKey.get(3);
    const crv = coseKey.get(-1);
    const x = coseKey.get(-2);
    const y = coseKey.get(-3);
    if (kty !== 2 || alg !== -7 || crv !== 1 || !(x instanceof Uint8Array) || !(y instanceof Uint8Array)) {
      throw new Error('Unsupported passkey algorithm (only ES256/P-256 supported)');
    }

    const jwk = {
      kty: 'EC',
      crv: 'P-256',
      x: _bufToB64url(x),
      y: _bufToB64url(y),
      ext: true
    };

    const existingPasskeys = Array.isArray(user.passkeys) ? user.passkeys : [];
    const exists = existingPasskeys.some(k => k && k.id === credentialId);
    if (!exists) {
      const nextPasskeys = [...existingPasskeys, {
        id: credentialId,
        publicKeyJwk: jwk,
        alg: 'ES256',
        createdAt: Date.now()
      }];
      const saved = await updateRecord(state.users, user.id, { passkeys: nextPasskeys });
      if (!saved) return;
    }

    showNotification(state.language === 'ar' ? 'نجاح' : 'Success', state.language === 'ar' ? 'تمت إضافة مفتاح المرور بنجاح' : 'Passkey added successfully', 'success');
    render(); // refresh settings UI
  } catch (e) {
    console.error('Passkey register error:', e);
    showNotification(state.language === 'ar' ? 'خطأ' : 'Error', e.message || (state.language === 'ar' ? 'فشلت إضافة مفتاح المرور' : 'Failed to add passkey'), 'error');
  }
}

async function removePasskeyNow(credentialId) {
  try {
    if (isServerModeEnabled()) {
      showNotification(
        state.language === 'ar' ? 'غير متاح' : 'Not Available',
        state.language === 'ar'
          ? 'إدارة مفاتيح المرور تتطلب دعم WebAuthn على الخادم.'
          : 'Managing passkeys requires server WebAuthn endpoints.',
        'info'
      );
      return;
    }
    if (!state.currentUser?.id) {
      showNotification(state.language === 'ar' ? 'خطأ' : 'Error', state.language === 'ar' ? 'غير مسجل الدخول' : 'Not logged in', 'error');
      return;
    }
    const id = String(credentialId || '').trim();
    if (!id) return;
    const user = state.users.find(u => u && !u._deleted && u.id === state.currentUser.id);
    if (!user) return;
    const keys = Array.isArray(user.passkeys) ? user.passkeys : [];
    const next = keys.filter(k => k && k.id !== id);
    const saved = await updateRecord(state.users, user.id, { passkeys: next });
    if (!saved) return;
    showNotification(state.language === 'ar' ? 'تم الحذف' : 'Removed', state.language === 'ar' ? 'تم حذف مفتاح المرور' : 'Passkey removed', 'success');
    render();
  } catch (e) {
    console.error('removePasskey error:', e);
    showNotification(state.language === 'ar' ? 'خطأ' : 'Error', e.message || (state.language === 'ar' ? 'فشل حذف مفتاح المرور' : 'Failed to remove passkey'), 'error');
  }
}
