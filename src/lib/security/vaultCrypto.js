const enc = new TextEncoder();
export async function deriveKey(password, salt) {
  const material = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: new Uint8Array(salt),
      iterations: 600000,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}
export async function seal(key, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    enc.encode(JSON.stringify(data)),
  );
  return {
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(ciphertext)),
  };
}
export async function unseal(key, record) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(record.iv) },
    key,
    new Uint8Array(record.ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

// ---------------------------------------------------------------------------
// Biometric unlock key protection (WebAuthn PRF).
// The vault key itself is unchanged: biometric enrollment stores an encrypted
// copy of the same PBKDF2-derived key, protected by a key derived from the
// authenticator's PRF output. Version 1 vault ciphertext is never re-encrypted.
// ---------------------------------------------------------------------------

export const BIOMETRIC_VERSION = 1;
const HKDF_INFO = enc.encode(
  'team4-password-manager/biometric-wrapping-key/v1',
);
const AAD_PURPOSE = 'team4-password-manager/biometric-wrapped-vault-key';

// Returns a Uint8Array view of byte input without copying ArrayBuffers or
// typed arrays (so callers can wipe the original), or converts a stored
// number[] after validating every element. Optionally enforces a length.
export function toBytes(value, name, { length, min, max } = {}) {
  let bytes;
  if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
  else if (ArrayBuffer.isView(value))
    bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  else if (
    Array.isArray(value) &&
    value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
  )
    bytes = Uint8Array.from(value);
  else throw TypeError(`${name} must be bytes`);
  if (length !== undefined && bytes.byteLength !== length)
    throw RangeError(`${name} must be ${length} bytes`);
  if (min !== undefined && bytes.byteLength < min)
    throw RangeError(`${name} is too short`);
  if (max !== undefined && bytes.byteLength > max)
    throw RangeError(`${name} is too long`);
  return bytes;
}

// Overwrites temporary key or PRF buffers with zeros. This reduces how long
// secrets stay in memory; JavaScript cannot guarantee that no copies remain.
export function wipe(...values) {
  for (const value of values) {
    if (value instanceof ArrayBuffer) new Uint8Array(value).fill(0);
    else if (ArrayBuffer.isView(value))
      new Uint8Array(value.buffer, value.byteOffset, value.byteLength).fill(0);
  }
}

// Derives the raw 256 bits of the existing vault key. Same PBKDF2 parameters
// as deriveKey(), so the result is the identical key. Used only during
// biometric enrollment; the caller must wipe the returned buffer.
export async function deriveKeyBits(password, salt) {
  if (typeof password !== 'string' || !password)
    throw TypeError('Master password is required');
  const material = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: toBytes(salt, 'Vault salt', { length: 16 }),
      iterations: 600000,
      hash: 'SHA-256',
    },
    material,
    256,
  );
  return new Uint8Array(bits);
}

// Imports raw vault-key bits as a non-extractable session key, equivalent to
// the key deriveKey() returns. Used to verify the master password at enrollment.
export function importVaultKey(rawKey) {
  return crypto.subtle.importKey(
    'raw',
    toBytes(rawKey, 'Vault key', { length: 32 }),
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
}

// Builds authenticated additional data that binds a wrapped key to its format
// version, relying-party ID, credential and vault salt. JSON with a fixed key
// order and byte arrays gives one unambiguous encoding.
export function biometricAad({ v, rpId, credentialId, vaultSalt }) {
  if (v !== BIOMETRIC_VERSION)
    throw RangeError('Unsupported biometric version');
  if (typeof rpId !== 'string' || !rpId || rpId.length > 253)
    throw TypeError('Relying party ID is invalid');
  return enc.encode(
    JSON.stringify({
      purpose: AAD_PURPOSE,
      v,
      rpId,
      credentialId: Array.from(
        toBytes(credentialId, 'Credential ID', { min: 16, max: 1023 }),
      ),
      vaultSalt: Array.from(toBytes(vaultSalt, 'Vault salt', { length: 16 })),
    }),
  );
}

// Derives a non-extractable AES-GCM wrapping key from a 32-byte WebAuthn PRF
// output with HKDF-SHA-256 and an application-specific info label. The PRF
// buffer is zeroed before returning, including on failure.
export async function deriveWrappingKey(prfOutput, vaultSalt) {
  let prf;
  try {
    prf = toBytes(prfOutput, 'PRF output', { length: 32 });
    const base = await crypto.subtle.importKey('raw', prf, 'HKDF', false, [
      'deriveKey',
    ]);
    return await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toBytes(vaultSalt, 'Vault salt', { length: 16 }),
        info: HKDF_INFO,
      },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['wrapKey', 'unwrapKey'],
    );
  } finally {
    wipe(prf, prfOutput);
  }
}

// Encrypts the raw vault key with AES-256-GCM under the wrapping key, using a
// fresh 12-byte IV and the binding AAD. Returns storable byte arrays.
export async function wrapVaultKey(rawKey, wrappingKey, aad) {
  const exportable = await crypto.subtle.importKey(
    'raw',
    toBytes(rawKey, 'Vault key', { length: 32 }),
    { name: 'AES-GCM' },
    true, // extractable only so wrapKey() can encrypt it; discarded afterwards
    ['encrypt', 'decrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const wrapped = await crypto.subtle.wrapKey('raw', exportable, wrappingKey, {
    name: 'AES-GCM',
    iv,
    additionalData: aad,
  });
  return {
    iv: Array.from(iv),
    wrappedKey: Array.from(new Uint8Array(wrapped)),
  };
}

// Decrypts the wrapped vault key directly into a NON-extractable AES-GCM
// CryptoKey. Fails if the PRF-derived key, IV, wrapped bytes or AAD differ.
export function unwrapVaultKey(enrollment, wrappingKey, aad) {
  return crypto.subtle.unwrapKey(
    'raw',
    toBytes(enrollment.wrappedKey, 'Wrapped key', { length: 48 }),
    wrappingKey,
    {
      name: 'AES-GCM',
      iv: toBytes(enrollment.iv, 'Wrapping IV', { length: 12 }),
      additionalData: aad,
    },
    { name: 'AES-GCM' },
    false,
    ['encrypt', 'decrypt'],
  );
}

// Validates stored enrollment metadata. Returns a normalized copy, or null
// when absent. Throws for malformed or unsupported metadata so callers can
// keep master-password unlock working and offer to remove it.
export function parseEnrollment(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value))
    throw TypeError('Biometric settings are malformed');
  if (value.v !== BIOMETRIC_VERSION)
    throw RangeError('Unsupported biometric settings version');
  if (typeof value.rpId !== 'string' || !value.rpId || value.rpId.length > 253)
    throw TypeError('Biometric settings have an invalid site');
  if (typeof value.createdAt !== 'string')
    throw TypeError('Biometric settings are malformed');
  return {
    v: value.v,
    rpId: value.rpId,
    credentialId: toBytes(value.credentialId, 'Credential ID', {
      min: 16,
      max: 1023,
    }),
    prfSalt: toBytes(value.prfSalt, 'PRF input', { length: 32 }),
    iv: toBytes(value.iv, 'Wrapping IV', { length: 12 }),
    wrappedKey: toBytes(value.wrappedKey, 'Wrapped key', { length: 48 }),
    createdAt: value.createdAt,
    backedUp: typeof value.backedUp === 'boolean' ? value.backedUp : null,
  };
}

// Returns true only for enrollment metadata that parseEnrollment() accepts.
export function isValidEnrollment(value) {
  try {
    return parseEnrollment(value) !== null;
  } catch {
    return false;
  }
}
