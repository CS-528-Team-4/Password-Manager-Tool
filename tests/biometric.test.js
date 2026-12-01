import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BIOMETRIC_VERSION,
  biometricAad,
  deriveKey,
  deriveKeyBits,
  deriveWrappingKey,
  importVaultKey,
  isValidEnrollment,
  parseEnrollment,
  seal,
  toBytes,
  unseal,
  unwrapVaultKey,
  wrapVaultKey,
} from '../src/lib/security/vaultCrypto.js';
import {
  BiometricError,
  checkAuthenticatorData,
  checkClientData,
  createEnrollment,
  detectBiometricSupport,
  parseAuthenticatorData,
  recoverVaultKey,
} from '../src/lib/security/biometric.js';

const enc = new TextEncoder();
const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const PASSWORD = 'Synthetic-Test-Pass-123';
const ORIGIN = 'http://localhost:5173';
const VAULT = { email: 'test@example.test', items: [{ secret: 'synthetic' }] };

async function makeVault() {
  const salt = Array.from(random(16));
  const key = await deriveKey(PASSWORD, salt);
  return { key, record: { version: 1, salt, ...(await seal(key, VAULT)) } };
}

// ---------- fake WebAuthn platform authenticator (PRF simulated by HMAC) ----
function b64url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}
async function hmac(secret, data) {
  const k = await crypto.subtle.importKey(
    'raw',
    secret,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}
function installAuthenticator(opts = {}) {
  const o = {
    uv: true,
    up: true,
    prf: true,
    prfAtCreate: true,
    prfEnabled: undefined,
    origin: ORIGIN,
    rpId: 'localhost',
    secret: random(32),
    prfLength: 32,
    ...opts,
  };
  const calls = { create: 0, get: 0 };
  let credentialId = null;
  const authData = async (backedUp = true) => {
    const hash = new Uint8Array(
      await crypto.subtle.digest('SHA-256', enc.encode(o.rpId)),
    );
    const flags = (o.up ? 1 : 0) | (o.uv ? 4 : 0) | 8 | (backedUp ? 16 : 0);
    return new Uint8Array([...hash, flags, 0, 0, 0, 1]).buffer;
  };
  const prfOut = async (salt) =>
    (await hmac(o.secret, toBytes(salt, 'salt'))).slice(0, o.prfLength).buffer;
  const clientData = (type, challenge) =>
    enc.encode(
      JSON.stringify({ type, challenge: b64url(challenge), origin: o.origin }),
    ).buffer;
  const credentials = {
    async create({ publicKey }) {
      calls.create++;
      if (o.throwOnCreate) throw new DOMException('cancelled', o.throwOnCreate);
      credentialId = random(16);
      const salt = publicKey.extensions.prf?.eval?.first;
      const results =
        o.prf && o.prfAtCreate && salt
          ? { first: await prfOut(salt) }
          : undefined;
      const data = await authData();
      return {
        type: 'public-key',
        rawId: credentialId.buffer,
        authenticatorAttachment: 'platform',
        response: {
          clientDataJSON: clientData('webauthn.create', publicKey.challenge),
          getAuthenticatorData: () => data,
        },
        getClientExtensionResults: () => ({
          prf: { enabled: o.prfEnabled ?? o.prf, ...(results && { results }) },
        }),
      };
    },
    async get({ publicKey }) {
      calls.get++;
      if (o.throwOnGet) throw new DOMException('no', o.throwOnGet);
      const allowed = toBytes(publicKey.allowCredentials[0].id, 'id');
      if (!credentialId || Buffer.compare(allowed, credentialId) !== 0)
        throw new DOMException('unknown credential', 'NotAllowedError');
      const salt = publicKey.extensions.prf.eval.first;
      const first = o.prf ? await prfOut(salt) : null;
      const data = await authData();
      return {
        type: 'public-key',
        rawId: (o.rawId || credentialId).buffer,
        response: {
          clientDataJSON: clientData('webauthn.get', publicKey.challenge),
          authenticatorData: data,
        },
        getClientExtensionResults: () =>
          first ? { prf: { results: { first } } } : {},
      };
    },
  };
  Object.defineProperty(globalThis, 'location', {
    value: { hostname: o.rpId, origin: ORIGIN },
    configurable: true,
  });
  Object.defineProperty(globalThis.navigator, 'credentials', {
    value: credentials,
    configurable: true,
  });
  return { o, calls };
}

// ---------- cryptographic helpers ----------
test('raw PBKDF2 bits are the existing vault key in both directions', async () => {
  const { key, record } = await makeVault();
  const bits = await deriveKeyBits(PASSWORD, record.salt);
  const imported = await importVaultKey(bits);
  assert.deepEqual(await unseal(imported, record), VAULT);
  assert.deepEqual(await unseal(key, await seal(imported, VAULT)), VAULT);
  assert.equal(imported.extractable, false);
  await assert.rejects(() => deriveKeyBits('', record.salt));
  await assert.rejects(() => deriveKeyBits(PASSWORD, [1, 2, 3]));
});

test('PRF-wrapped key recovers as non-extractable and decrypts v1 vault', async () => {
  const { record } = await makeVault();
  const bits = await deriveKeyBits(PASSWORD, record.salt);
  const prf = random(32);
  const meta = {
    v: 1,
    rpId: 'localhost',
    credentialId: random(16),
    vaultSalt: record.salt,
  };
  const aad = biometricAad(meta);
  const wrapped = await wrapVaultKey(
    bits,
    await deriveWrappingKey(prf.slice(), record.salt),
    aad,
  );
  assert.equal(wrapped.iv.length, 12);
  assert.equal(wrapped.wrappedKey.length, 48);
  const again = await wrapVaultKey(
    bits,
    await deriveWrappingKey(prf.slice(), record.salt),
    aad,
  );
  assert.notDeepEqual(wrapped.iv, again.iv, 'fresh IV per wrap');
  const wk = await deriveWrappingKey(prf.slice(), record.salt);
  assert.equal(wk.extractable, false);
  const key = await unwrapVaultKey(wrapped, wk, aad);
  assert.equal(key.extractable, false);
  assert.deepEqual(await unseal(key, record), VAULT);

  const reject = (enrollment, wrappingKey, data) =>
    assert.rejects(() => unwrapVaultKey(enrollment, wrappingKey, data));
  await reject(wrapped, await deriveWrappingKey(random(32), record.salt), aad);
  const flip = (a, i = 0) => a.map((b, j) => (j === i ? b ^ 1 : b));
  await reject(
    { ...wrapped, wrappedKey: flip(wrapped.wrappedKey, 7) },
    wk,
    aad,
  );
  await reject({ ...wrapped, iv: flip(wrapped.iv) }, wk, aad);
  await reject(wrapped, wk, biometricAad({ ...meta, rpId: 'evil.example' }));
  await reject(
    wrapped,
    wk,
    biometricAad({ ...meta, credentialId: random(16) }),
  );
  await reject(
    wrapped,
    wk,
    biometricAad({ ...meta, vaultSalt: Array.from(random(16)) }),
  );
  assert.throws(() => biometricAad({ ...meta, v: 2 }));
  // A different vault salt changes the HKDF output as well.
  await reject(
    wrapped,
    await deriveWrappingKey(prf.slice(), Array.from(random(16))),
    aad,
  );
});

test('input validation and buffer wiping', async () => {
  const salt = Array.from(random(16));
  const prf = random(32);
  await deriveWrappingKey(prf, salt);
  assert.ok(
    prf.every((b) => b === 0),
    'PRF buffer zeroed',
  );
  const short = random(16);
  await assert.rejects(() => deriveWrappingKey(short, salt));
  assert.ok(
    short.every((b) => b === 0),
    'zeroed on failure too',
  );
  await assert.rejects(() => deriveWrappingKey('not bytes', salt));
  await assert.rejects(() => deriveWrappingKey(random(32), [1, 2]));
  assert.throws(() => toBytes([0, 256], 'x'));
  assert.throws(() => toBytes(['1'], 'x'));
  assert.throws(() => toBytes({}, 'x'));
  assert.throws(() => toBytes([1, 2], 'x', { length: 3 }));
});

test('enrollment metadata validation', () => {
  const good = {
    v: 1,
    rpId: 'localhost',
    credentialId: Array.from(random(16)),
    prfSalt: Array.from(random(32)),
    iv: Array.from(random(12)),
    wrappedKey: Array.from(random(48)),
    createdAt: new Date().toISOString(),
  };
  assert.equal(parseEnrollment(undefined), null);
  assert.equal(parseEnrollment(null), null);
  assert.equal(parseEnrollment(good).backedUp, null);
  assert.ok(isValidEnrollment(good));
  for (const bad of [
    'string',
    [],
    { ...good, v: 2 },
    { ...good, rpId: '' },
    { ...good, credentialId: [1, 2] },
    { ...good, prfSalt: Array.from(random(31)) },
    { ...good, iv: Array.from(random(16)) },
    { ...good, wrappedKey: Array.from(random(47)) },
    { ...good, wrappedKey: [...good.wrappedKey.slice(1), 999] },
    { ...good, createdAt: 5 },
  ]) {
    assert.throws(() => parseEnrollment(bad));
    assert.equal(isValidEnrollment(bad), false);
  }
});

test('client data and authenticator data checks', async () => {
  const challenge = random(32);
  const cd = (o) =>
    enc.encode(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: b64url(challenge),
        origin: ORIGIN,
        ...o,
      }),
    );
  const ctx = { type: 'webauthn.get', challenge, origin: ORIGIN };
  checkClientData(cd(), ctx);
  for (const o of [
    { type: 'webauthn.create' },
    { challenge: b64url(random(32)) },
    { origin: 'http://127.0.0.1:5173' },
    { crossOrigin: true },
  ])
    assert.throws(() => checkClientData(cd(o), ctx), { code: 'invalid' });
  assert.throws(() => checkClientData(enc.encode('{'), ctx), {
    code: 'invalid',
  });
  const hash = new Uint8Array(
    await crypto.subtle.digest('SHA-256', enc.encode('localhost')),
  );
  const ad = (flags, h = hash) => new Uint8Array([...h, flags, 0, 0, 0, 0]);
  assert.deepEqual(
    (({ userPresent, userVerified, backupEligible, backedUp }) => ({
      userPresent,
      userVerified,
      backupEligible,
      backedUp,
    }))(parseAuthenticatorData(ad(0x1d))),
    {
      userPresent: true,
      userVerified: true,
      backupEligible: true,
      backedUp: true,
    },
  );
  await checkAuthenticatorData(ad(0x05), 'localhost');
  await assert.rejects(() => checkAuthenticatorData(ad(0x01), 'localhost'), {
    code: 'invalid',
  });
  await assert.rejects(() => checkAuthenticatorData(ad(0x04), 'localhost'), {
    code: 'invalid',
  });
  await assert.rejects(() => checkAuthenticatorData(ad(0x05), 'example.com'), {
    code: 'invalid',
  });
  assert.throws(() => parseAuthenticatorData(new Uint8Array(10)));
});

// ---------- enrollment and recovery with a fake authenticator ----------
test('enrollment then biometric recovery decrypts the unchanged v1 vault', async () => {
  const { calls } = installAuthenticator();
  const { record } = await makeVault();
  const before = JSON.stringify(record);
  const biometric = await createEnrollment({
    password: PASSWORD,
    record,
    userName: 'test@example.test',
  });
  assert.equal(JSON.stringify(record), before, 'record not modified');
  assert.equal(biometric.v, BIOMETRIC_VERSION);
  assert.equal(biometric.rpId, 'localhost');
  assert.equal(biometric.backedUp, true);
  assert.ok(isValidEnrollment(biometric));
  assert.equal(calls.create, 1);
  assert.equal(calls.get, 0, 'PRF evaluated during create');
  const stored = JSON.stringify(biometric);
  assert.ok(!stored.includes(PASSWORD));
  const bits = await deriveKeyBits(PASSWORD, record.salt);
  assert.ok(!stored.includes(Array.from(bits).join(',')), 'no raw key stored');
  const { key, content } = await recoverVaultKey({
    record: { ...record, biometric },
  });
  assert.deepEqual(content, VAULT);
  assert.equal(key.extractable, false);
  assert.equal(calls.get, 1);
});

test('PRF missing at creation falls back to a follow-up evaluation', async () => {
  const { calls } = installAuthenticator({ prfAtCreate: false });
  const { record } = await makeVault();
  await assert.rejects(
    () =>
      createEnrollment({
        password: PASSWORD,
        record,
        confirmFollowUp: async () => {
          throw new BiometricError('superseded', 'Dialog closed');
        },
      }),
    (e) => e.code === 'superseded' && e.passkeyCreated === true,
  );
  assert.equal(calls.get, 0, 'no follow-up ceremony without confirmation');
  let confirmations = 0;
  const biometric = await createEnrollment({
    password: PASSWORD,
    record,
    confirmFollowUp: async () => {
      confirmations++;
    },
  });
  assert.equal(confirmations, 1);
  assert.equal(calls.get, 1);
  const { content } = await recoverVaultKey({
    record: { ...record, biometric },
  });
  assert.deepEqual(content, VAULT);
});

test('wrong master password is rejected before any passkey is created', async () => {
  const { calls } = installAuthenticator();
  const { record } = await makeVault();
  await assert.rejects(
    () => createEnrollment({ password: 'Wrong-Password-1', record }),
    (e) => e.code === 'password' && !e.passkeyCreated,
  );
  assert.equal(calls.create, 0);
});

test('unsupported PRF fails safely and reports a possibly unused passkey', async () => {
  installAuthenticator({ prfEnabled: false, prf: false });
  const { record } = await makeVault();
  await assert.rejects(
    () => createEnrollment({ password: PASSWORD, record }),
    (e) => e.code === 'unsupported' && e.passkeyCreated === true,
  );
  installAuthenticator({ prf: false, prfEnabled: undefined });
  await assert.rejects(
    () => createEnrollment({ password: PASSWORD, record }),
    (e) => e.code === 'unsupported' && e.passkeyCreated === true,
  );
  installAuthenticator({ throwOnCreate: 'NotAllowedError' });
  await assert.rejects(
    () => createEnrollment({ password: PASSWORD, record }),
    (e) => e.code === 'cancelled' && !e.passkeyCreated,
  );
});

test('successful authentication alone never unlocks', async () => {
  const fake = installAuthenticator();
  const { record } = await makeVault();
  const biometric = await createEnrollment({ password: PASSWORD, record });
  const enrolled = { ...record, biometric };
  // Same credential ID, valid ceremony, but different PRF secret.
  fake.o.secret = random(32);
  await assert.rejects(() => recoverVaultKey({ record: enrolled }), {
    code: 'key',
  });
});

test('ceremony validation failures and cancellation never yield a key', async () => {
  const fake = installAuthenticator();
  const { record } = await makeVault();
  const biometric = await createEnrollment({ password: PASSWORD, record });
  const enrolled = { ...record, biometric };
  const expect = async (change, code) => {
    const saved = { ...fake.o };
    Object.assign(fake.o, change);
    await assert.rejects(() => recoverVaultKey({ record: enrolled }), { code });
    for (const k of Object.keys(change)) if (!(k in saved)) delete fake.o[k];
    Object.assign(fake.o, saved);
  };
  await expect({ uv: false }, 'invalid');
  await expect({ up: false }, 'invalid');
  await expect({ origin: 'http://evil.example' }, 'invalid');
  await expect({ rawId: random(16) }, 'invalid');
  await expect({ prf: false }, 'unsupported');
  await expect({ prfLength: 16 }, 'invalid');
  await expect({ throwOnGet: 'NotAllowedError' }, 'cancelled');
  await expect({ throwOnGet: 'AbortError' }, 'cancelled');
  // Recovery still works afterwards.
  assert.deepEqual(
    (await recoverVaultKey({ record: enrolled })).content,
    VAULT,
  );
});

test('stale, superseded, malformed and foreign enrollments are rejected', async () => {
  const { calls } = installAuthenticator();
  const { record } = await makeVault();
  const biometric = await createEnrollment({ password: PASSWORD, record });
  const enrolled = { ...record, biometric };
  await assert.rejects(
    () => recoverVaultKey({ record: enrolled, isActive: () => false }),
    { code: 'superseded' },
  );
  await assert.rejects(
    () =>
      createEnrollment({ password: PASSWORD, record, isActive: () => false }),
    { code: 'superseded' },
  );
  const gets = calls.get;
  await assert.rejects(() => recoverVaultKey({ record }), {
    code: 'not-enrolled',
  });
  await assert.rejects(
    () => recoverVaultKey({ record: { ...record, biometric: { v: 99 } } }),
    { code: 'malformed' },
  );
  await assert.rejects(
    () =>
      recoverVaultKey({
        record: {
          ...record,
          biometric: { ...biometric, rpId: 'other.example' },
        },
      }),
    { code: 'wrong-site' },
  );
  assert.equal(calls.get, gets, 'no prompt for unusable enrollments');
  // Tampered stored metadata: authentication may succeed, unlock must not.
  const flip = (a) => a.map((b, i) => (i === 3 ? b ^ 1 : b));
  for (const field of ['wrappedKey', 'iv', 'prfSalt'])
    await assert.rejects(
      () =>
        recoverVaultKey({
          record: {
            ...record,
            biometric: { ...biometric, [field]: flip(biometric[field]) },
          },
        }),
      { code: 'key' },
    );
  // Enrollment bound to a different vault salt cannot decrypt this vault.
  await assert.rejects(
    () =>
      recoverVaultKey({
        record: { ...enrolled, salt: Array.from(random(16)) },
      }),
    { code: 'key' },
  );
});

test('setup interrupted after passkey creation reports the possibly unused passkey', async () => {
  const { calls } = installAuthenticator();
  const { record } = await makeVault();
  let created = false;
  await assert.rejects(
    () =>
      createEnrollment({
        password: PASSWORD,
        record,
        // Becomes inactive once the passkey exists (dialog closed, lock).
        isActive: () => !(created = calls.create > 0),
      }),
    (e) => e.code === 'superseded' && e.passkeyCreated === true,
  );
  assert.ok(created);
  // Cancelled at the follow-up "Continue" step: same signal, no ceremony.
  installAuthenticator({ prfAtCreate: false });
  await assert.rejects(
    () =>
      createEnrollment({
        password: PASSWORD,
        record,
        confirmFollowUp: () =>
          Promise.reject(new BiometricError('superseded', 'closed')),
      }),
    (e) => e.code === 'superseded' && e.passkeyCreated === true,
  );
});

test('capability hints are advisory; only hard facts disable setup', async (t) => {
  installAuthenticator();
  const saved = {
    secure: globalThis.isSecureContext,
    pkc: globalThis.PublicKeyCredential,
  };
  t.after(() => {
    globalThis.isSecureContext = saved.secure;
    globalThis.PublicKeyCredential = saved.pkc;
  });
  globalThis.isSecureContext = true;
  const platform = (value, hints) => {
    globalThis.PublicKeyCredential = {
      isUserVerifyingPlatformAuthenticatorAvailable: async () => value,
      ...(hints !== undefined && { getClientCapabilities: async () => hints }),
    };
  };
  platform(true);
  assert.deepEqual(await detectBiometricSupport(), {
    available: true,
    reason: '',
    caution: '',
  });
  platform(true, { 'extension:prf': true });
  assert.equal((await detectBiometricSupport()).caution, '');
  platform(true, { 'extension:prf': false });
  const hinted = await detectBiometricSupport();
  assert.equal(hinted.available, true);
  assert.match(hinted.caution, /may not support the WebAuthn PRF extension/);
  platform(false);
  assert.equal((await detectBiometricSupport()).available, false);
  globalThis.PublicKeyCredential = {}; // no availability method: not a blocker
  assert.equal((await detectBiometricSupport()).available, true);
  globalThis.isSecureContext = false;
  assert.equal((await detectBiometricSupport()).available, false);
  globalThis.isSecureContext = true;
  Object.defineProperty(globalThis, 'location', {
    value: { hostname: '127.0.0.1', origin: 'http://127.0.0.1:5173' },
    configurable: true,
  });
  assert.equal((await detectBiometricSupport()).available, false);
});
