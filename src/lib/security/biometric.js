// WebAuthn platform-authenticator integration for biometric vault unlock.
// The browser and operating system choose how the user is verified (for
// example Touch ID, Windows Hello, or a device password). The vault is never
// unlocked by a successful ceremony alone: the PRF output returned here must
// derive the key that decrypts the stored vault key (see vaultCrypto.js).
// This runs entirely in the client; there is no server-side assertion check.
import {
  BIOMETRIC_VERSION,
  biometricAad,
  deriveKeyBits,
  deriveWrappingKey,
  importVaultKey,
  parseEnrollment,
  toBytes,
  unseal,
  unwrapVaultKey,
  wipe,
  wrapVaultKey,
} from './vaultCrypto.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const TIMEOUT = 60000;

export class BiometricError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'BiometricError';
    this.code = code;
  }
}

// User-facing text for each failure category.
export function biometricMessage(error) {
  switch (error?.code) {
    case 'cancelled':
      return 'Biometric unlock was cancelled or not completed. You can try again or use your vault password.';
    case 'unsupported':
      return 'This browser or authenticator does not support the secure key feature biometric unlock needs.';
    case 'password':
      return 'Incorrect vault password. Biometric unlock was not turned on.';
    case 'not-enrolled':
      return 'Biometric unlock is not set up for this vault. Use your vault password.';
    case 'malformed':
      return 'Biometric settings for this vault are unreadable. Use your vault password, then turn biometric unlock off and on again in Settings.';
    case 'wrong-site':
      return 'Biometric unlock was set up for a different site address. Use your vault password.';
    case 'changed':
      return 'The vault changed in another tab. Reload this tab, then try again.';
    case 'invalid':
      return 'The authenticator response could not be verified. Use your vault password.';
    case 'key':
      return 'Biometric unlock could not recover the vault key. Use your vault password; you can turn biometric unlock off and on again in Settings.';
    default:
      return 'Biometric unlock failed. Use your vault password.';
  }
}

// Converts browser WebAuthn exceptions into BiometricError categories.
// NotAllowedError deliberately covers cancel, timeout, failed verification
// and missing credentials; browsers do not let pages tell these apart.
function classify(error) {
  if (error instanceof BiometricError) return error;
  if (error?.name === 'NotAllowedError' || error?.name === 'AbortError')
    return new BiometricError('cancelled', error.message, { cause: error });
  if (error?.name === 'NotSupportedError')
    return new BiometricError('unsupported', error.message, { cause: error });
  return new BiometricError('failed', error?.message || 'WebAuthn failed', {
    cause: error,
  });
}

function isIpAddress(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

// The relying-party ID is the current page's hostname. It is never
// hard-coded, so an HTTPS deployment uses its own domain.
export function currentRpId() {
  return globalThis.location?.hostname || '';
}

// Detects whether biometric enrollment can be attempted, without prompting.
// Only hard facts disable the feature: no secure context, no WebAuthn, an IP
// address origin, or the browser stating there is no user-verifying platform
// authenticator. Capability hints are advisory: a missing hint (Safari omits
// it but supports PRF) changes nothing, and an explicit "extension:prf" false
// only adds a caution, because the PRF round trip during enrollment and the
// key recovery during unlock are the decisive, fail-safe checks.
export async function detectBiometricSupport() {
  if (!globalThis.isSecureContext)
    return {
      available: false,
      reason: 'Requires a secure connection (HTTPS or localhost).',
    };
  if (!globalThis.PublicKeyCredential || !navigator.credentials?.create)
    return {
      available: false,
      reason: 'This browser does not support WebAuthn.',
    };
  if (isIpAddress(currentRpId()))
    return {
      available: false,
      reason:
        'Not available on an IP address. Open the app using localhost or a domain name.',
    };
  const platformCheck =
    PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable;
  if (typeof platformCheck === 'function') {
    try {
      if (!(await platformCheck.call(PublicKeyCredential)))
        return {
          available: false,
          reason:
            'No built-in authenticator with user verification is available on this device.',
        };
    } catch {
      return {
        available: false,
        reason: 'Unable to check this device for a built-in authenticator.',
      };
    }
  }
  let caution = '';
  try {
    const hints = await PublicKeyCredential.getClientCapabilities?.();
    if (hints?.['extension:prf'] === false)
      caution =
        'This browser reports that it may not support the WebAuthn PRF extension, so setup may not succeed.';
  } catch {
    // Hints are optional; enrollment remains the decisive check.
  }
  return { available: true, reason: '', caution };
}

function base64url(bytes) {
  let binary = '';
  for (const b of toBytes(bytes, 'bytes')) binary += String.fromCharCode(b);
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function equalBytes(a, b) {
  const x = toBytes(a, 'bytes'),
    y = toBytes(b, 'bytes');
  if (x.byteLength !== y.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < x.byteLength; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Reads the RP ID hash and flags from WebAuthn authenticator data.
export function parseAuthenticatorData(authData) {
  const bytes = toBytes(authData, 'Authenticator data', { min: 37 });
  const flags = bytes[32];
  return {
    rpIdHash: bytes.slice(0, 32),
    userPresent: !!(flags & 0x01),
    userVerified: !!(flags & 0x04),
    backupEligible: !!(flags & 0x08),
    backedUp: !!(flags & 0x10),
  };
}

// Checks the client data the browser signed for this ceremony: type, the
// exact challenge we generated, this page's origin, and no cross-origin use.
export function checkClientData(clientDataJSON, { type, challenge, origin }) {
  let data;
  try {
    data = JSON.parse(dec.decode(toBytes(clientDataJSON, 'Client data')));
  } catch {
    throw new BiometricError('invalid', 'Client data is not valid JSON');
  }
  if (data.type !== type)
    throw new BiometricError('invalid', 'Unexpected ceremony type');
  if (data.challenge !== base64url(challenge))
    throw new BiometricError('invalid', 'Challenge mismatch');
  if (data.origin !== origin)
    throw new BiometricError('invalid', 'Origin mismatch');
  if (data.crossOrigin === true)
    throw new BiometricError('invalid', 'Cross-origin ceremony rejected');
}

// Checks the authenticator data: RP ID hash for this site and the user
// presence and user verification flags. Returns the parsed flags.
export async function checkAuthenticatorData(authData, rpId) {
  const parsed = parseAuthenticatorData(authData);
  const expected = await crypto.subtle.digest('SHA-256', enc.encode(rpId));
  if (!equalBytes(parsed.rpIdHash, expected))
    throw new BiometricError('invalid', 'RP ID hash mismatch');
  if (!parsed.userPresent || !parsed.userVerified)
    throw new BiometricError('invalid', 'User verification was not performed');
  return parsed;
}

// Extracts and validates PRF results.first. Any other result is wiped.
function takePrfResult(extensionResults) {
  const results = extensionResults?.prf?.results;
  const first = results?.first;
  wipe(results?.second);
  if (!first) return null;
  try {
    return toBytes(first, 'PRF output', { length: 32 });
  } catch (error) {
    wipe(first);
    throw new BiometricError('invalid', 'PRF output is malformed', {
      cause: error,
    });
  }
}

// Registers a new platform credential with required user verification and
// the PRF extension. Asks the authenticator to evaluate PRF immediately; if
// it does not, evaluatePrf() must be called next. Returns credential metadata
// and, when available, the 32-byte PRF output (caller must wipe it).
export async function registerCredential({ userName, prfSalt, signal }) {
  const rpId = currentRpId();
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  let credential;
  try {
    credential = await navigator.credentials.create({
      publicKey: {
        rp: { id: rpId, name: 'Team 4 Password Manager' },
        user: {
          id: crypto.getRandomValues(new Uint8Array(16)),
          name: userName || 'Local vault',
          displayName: userName || 'Local vault',
        },
        challenge,
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'preferred',
          userVerification: 'required',
        },
        attestation: 'none',
        timeout: TIMEOUT,
        extensions: { prf: { eval: { first: prfSalt } } },
      },
      signal,
    });
  } catch (error) {
    throw classify(error);
  }
  if (!credential || credential.type !== 'public-key')
    throw new BiometricError('invalid', 'No credential was created');
  const extensions = credential.getClientExtensionResults();
  let prf = null;
  try {
    prf = takePrfResult(extensions);
    if (extensions.prf?.enabled === false)
      throw new BiometricError(
        'unsupported',
        'PRF is not enabled for this credential',
      );
    if (
      credential.authenticatorAttachment &&
      credential.authenticatorAttachment !== 'platform'
    )
      throw new BiometricError(
        'unsupported',
        'A built-in authenticator is required',
      );
    checkClientData(credential.response.clientDataJSON, {
      type: 'webauthn.create',
      challenge,
      origin: location.origin,
    });
    const authData = credential.response.getAuthenticatorData?.();
    let flags = null;
    if (authData) flags = await checkAuthenticatorData(authData, rpId);
    // Without authenticator data the UV flag cannot be confirmed here, so the
    // PRF value must come from a separate, fully checked evaluation.
    if (!flags) {
      wipe(prf);
      prf = null;
    }
    return {
      rpId,
      credentialId: new Uint8Array(credential.rawId),
      backedUp: flags ? flags.backedUp : null,
      prf,
    };
  } catch (error) {
    wipe(prf);
    const failure = classify(error);
    failure.passkeyCreated = true; // the OS may keep this unused passkey
    throw failure;
  }
}

// Requests user verification with the enrolled credential only and returns
// the 32-byte PRF output for prfSalt (caller must wipe it). Validates the
// credential ID, client data and authenticator data before returning.
export async function evaluatePrf({ credentialId, prfSalt, rpId, signal }) {
  if (rpId !== currentRpId())
    throw new BiometricError(
      'wrong-site',
      'Enrollment belongs to another site',
    );
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  let assertion;
  try {
    assertion = await navigator.credentials.get({
      publicKey: {
        challenge,
        rpId,
        allowCredentials: [{ type: 'public-key', id: credentialId }],
        userVerification: 'required',
        timeout: TIMEOUT,
        extensions: { prf: { eval: { first: prfSalt } } },
      },
      signal,
    });
  } catch (error) {
    throw classify(error);
  }
  let prf = null;
  try {
    if (!assertion || assertion.type !== 'public-key')
      throw new BiometricError('invalid', 'No assertion was returned');
    prf = takePrfResult(assertion.getClientExtensionResults());
    if (!equalBytes(assertion.rawId, credentialId))
      throw new BiometricError('invalid', 'Unexpected credential');
    checkClientData(assertion.response.clientDataJSON, {
      type: 'webauthn.get',
      challenge,
      origin: location.origin,
    });
    await checkAuthenticatorData(assertion.response.authenticatorData, rpId);
    if (!prf)
      throw new BiometricError(
        'unsupported',
        'The authenticator returned no PRF result',
      );
    return prf;
  } catch (error) {
    wipe(prf);
    throw classify(error);
  }
}

// Throws a silent "superseded" error when the caller's operation was
// cancelled, the dialog closed, or the session changed. Checked after every
// await so a late result is discarded even if it could not be aborted.
function ensureActive(isActive) {
  if (isActive && !isActive())
    throw new BiometricError('superseded', 'Operation no longer active');
}

// Enrollment message, noting when an unused passkey may have been left in
// the operating system's password manager.
export function enrollmentMessage(error) {
  const base =
    error instanceof BiometricError
      ? error.code === 'cancelled'
        ? 'Biometric setup was cancelled or not completed. Biometric unlock was not turned on.'
        : biometricMessage(error)
      : error?.message || 'Biometric setup failed.';
  return error?.passkeyCreated
    ? `${base} A passkey may have been saved in your device's password manager; you can delete it there.`
    : base;
}

// Builds biometric enrollment metadata without writing storage:
// 1. verifies the master password by decrypting the current vault record,
// 2. registers a platform credential and obtains its PRF output,
// 3. wraps the existing vault key under the PRF-derived key, and
// 4. self-tests by recovering the key and decrypting the current record.
// Raw key and PRF buffers are wiped on success and failure.
export async function createEnrollment({
  password,
  record,
  userName,
  signal,
  isActive,
  confirmFollowUp,
}) {
  let bits, prf;
  let passkeyCreated = false;
  try {
    bits = await deriveKeyBits(password, record.salt);
    try {
      await unseal(await importVaultKey(bits), record);
    } catch {
      throw new BiometricError('password', 'Incorrect master password');
    }
    ensureActive(isActive);
    const prfSalt = crypto.getRandomValues(new Uint8Array(32));
    const registration = await registerCredential({
      userName,
      prfSalt,
      signal,
    });
    passkeyCreated = true;
    prf = registration.prf;
    ensureActive(isActive);
    if (!prf) {
      // The authenticator did not evaluate PRF during creation. Ask for a
      // fresh user click first so browsers that require user activation for
      // each ceremony (such as Safari) allow the follow-up evaluation.
      if (confirmFollowUp) {
        await confirmFollowUp();
        ensureActive(isActive);
      }
      prf = await evaluatePrf({
        credentialId: registration.credentialId,
        prfSalt,
        rpId: registration.rpId,
        signal,
      });
      ensureActive(isActive);
    }
    const aad = biometricAad({
      v: BIOMETRIC_VERSION,
      rpId: registration.rpId,
      credentialId: registration.credentialId,
      vaultSalt: record.salt,
    });
    const wrappingKey = await deriveWrappingKey(prf, record.salt);
    prf = null; // wiped by deriveWrappingKey
    const wrapped = await wrapVaultKey(bits, wrappingKey, aad);
    wipe(bits);
    const enrollment = {
      v: BIOMETRIC_VERSION,
      rpId: registration.rpId,
      credentialId: Array.from(registration.credentialId),
      prfSalt: Array.from(prfSalt),
      iv: wrapped.iv,
      wrappedKey: wrapped.wrappedKey,
      createdAt: new Date().toISOString(),
      ...(registration.backedUp !== null && {
        backedUp: registration.backedUp,
      }),
    };
    try {
      const recovered = await unwrapVaultKey(
        parseEnrollment(enrollment),
        wrappingKey,
        aad,
      );
      await unseal(recovered, record);
    } catch {
      throw new BiometricError('key', 'Enrollment self-test failed');
    }
    ensureActive(isActive);
    return enrollment;
  } catch (error) {
    const failure =
      error instanceof BiometricError
        ? error
        : new BiometricError('failed', error?.message, { cause: error });
    if (passkeyCreated) failure.passkeyCreated = true;
    else if (error?.passkeyCreated) failure.passkeyCreated = true;
    throw failure;
  } finally {
    wipe(bits, prf);
  }
}

// Recovers the vault key with biometric verification and decrypts the given
// record. Only successful key recovery AND authenticated decryption of the
// vault succeed; a successful WebAuthn ceremony by itself never does.
export async function recoverVaultKey({ record, signal, isActive }) {
  let enrollment, aad;
  try {
    enrollment = parseEnrollment(record?.biometric);
    if (enrollment)
      aad = biometricAad({
        v: enrollment.v,
        rpId: enrollment.rpId,
        credentialId: enrollment.credentialId,
        vaultSalt: record.salt,
      });
  } catch (error) {
    throw new BiometricError('malformed', error.message, { cause: error });
  }
  if (!enrollment)
    throw new BiometricError('not-enrolled', 'No biometric enrollment');
  if (enrollment.rpId !== currentRpId())
    throw new BiometricError(
      'wrong-site',
      'Enrollment belongs to another site',
    );
  let prf = await evaluatePrf({ ...enrollment, signal });
  let wrappingKey;
  try {
    ensureActive(isActive);
    wrappingKey = await deriveWrappingKey(prf, record.salt);
    prf = null;
  } finally {
    wipe(prf);
  }
  try {
    const key = await unwrapVaultKey(enrollment, wrappingKey, aad);
    const content = await unseal(key, record);
    ensureActive(isActive);
    return { key, content };
  } catch (error) {
    if (error instanceof BiometricError) throw error;
    throw new BiometricError('key', 'Vault key recovery failed', {
      cause: error,
    });
  }
}
