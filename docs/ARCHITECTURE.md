# Codebase guide

## Entry point and application state

`src/main.jsx` mounts React and imports the global stylesheet. `src/App.jsx` coordinates navigation, the unlocked session, generator options, editor drafts, searches, and application actions. It connects the feature components through props.

The UI components are grouped by feature. Navigation and branding live in `layout`; vault forms and listings live in `vault`; setup/unlock components live in `auth`. The generator, settings, and autofill demo each have their own folder. Components receive the data and callbacks they need rather than reading IndexedDB themselves.

## Password generation

`lib/security/generator.js` owns the character sets, generation rules, rejection sampling, and entropy calculation. The generator screen displays this module's output. Keep randomness changes here and verify them with the security tests.

## Vault storage flow

1. An editor supplies an item draft to an action in `App.jsx`.
2. The app produces the next vault contents and calls `seal` from `vaultCrypto.js`.
3. `vaultStore.js` writes the ciphertext, IV, salt, and format version to IndexedDB.
4. During a save, the storage transaction compares the current stored record with the expected record. An outdated tab receives a conflict instead of overwriting a newer save.
5. Unlock derives the key and decrypts the stored record. Lock clears the active key, displayed vault contents, drafts, and autofill form.

Cryptographic functions are separate from browser database operations so they can be tested directly in Node. The master password and encryption key are not persisted. UI-only screens receive an unlocked flag; they do not need the encryption key.

## Biometric unlock flow

Biometric unlock adds an optional `biometric` object to the existing version 1 record. The vault ciphertext format, PBKDF2 parameters, and password unlock path are unchanged.

- `vaultCrypto.js` holds the pure key-protection helpers. `deriveKeyBits` produces the raw PBKDF2 vault key for enrollment only. `deriveWrappingKey` applies HKDF-SHA-256 to the PRF output. `wrapVaultKey` and `unwrapVaultKey` handle AES-GCM wrapping with authenticated version, RP ID, credential ID, and vault-salt data, and recovery returns a non-extractable key. `parseEnrollment` validates stored metadata.
- `biometric.js` holds the WebAuthn code. `detectBiometricSupport` checks capabilities without prompting. Only hard facts disable the feature (no secure context, no WebAuthn, an IP-address origin, or no user-verifying platform authenticator); PRF capability hints add at most a caution, because the PRF round trip itself is the fail-safe test. `registerCredential` and `evaluatePrf` run the ceremonies and validate the responses. `createEnrollment` and `recoverVaultKey` combine the ceremonies with the crypto helpers, and an `isActive` callback is checked after every await.
- `App.jsx` owns session safety. One biometric operation is active at a time. Closing or changing the dialog, Escape, lock, auto-lock, or a password unlock cancels it with an `AbortController` and invalidates it. A late result that could not be aborted is discarded because the operation is no longer current. Enrollment also checks that the session it started in is still active before writing. If enrollment stops after the passkey was created, Settings shows a short note that an unused passkey may remain in the device's password manager; passkeys are never deleted automatically.
- Enrollment and disabling use `writeVault(next, expected)`, so a stale tab gets the existing conflict error. `persist()` copies valid enrollment metadata into every ordinary save. Biometric unlock re-reads the record before authentication and again afterwards, and rejects the result if the record changed in between. Password unlock (`enter()`) also reads the current record instead of the copy loaded with the page, discards a result if the vault was unlocked another way meanwhile, and refuses to create a vault when another tab already created one.
- Every ceremony starts from a user click. If PRF is not returned during credential creation, enrollment waits for an explicit **Continue** click before the follow-up `get()`. Cancelling that wait rejects it, so no key material is held indefinitely.
- Successful authentication alone never unlocks: `recoverVaultKey` must unwrap the vault key and `unseal()` must authenticate the ciphertext. Malformed metadata disables only the biometric button; password unlock is unaffected, Settings offers **Turn off**, and the next ordinary save drops the unusable metadata.

## Shared configuration and styling

`config/vaultConfig.js` defines sidebar vault categories and the fields for each item type. Add or adjust ordinary item fields there, and update sensitive-field masking when necessary. Cards and bank accounts use separate field definitions.

`styles/app.css` preserves the existing theme and responsive cascade. Later responsive and interaction rules refine the base layout. Check desktop and mobile screenshots when changing these rules.

## Verification

- `npm test`: password-generation constraints, entropy, encryption round trip, tamper detection, and wrong-key rejection.
- `npm run build`: production bundle.
- `npm run format:check`: consistent source formatting.
- `npm run test:browser`: Chrome flow with synthetic data and an isolated browser profile; start the app first.
- `npm run test:biometric`: biometric enrollment, unlock, disable, failure, stale-tab, and race checks using Chrome's virtual WebAuthn authenticator; start the app first. It simulates the authenticator; real hardware is tested manually. Manual Touch ID testing of this application passed in Chrome 158 and Safari 26.5 on macOS, including a retest after the final corrections; other platforms have not been manually verified.

Development and production preview both use `http://localhost:5173/`, configured in `vite.config.js`. WebAuthn rejects IP-address origins, so `localhost` replaces the earlier `127.0.0.1` address. A vault stored at the old address is neither migrated nor modified; `npm run dev -- --host 127.0.0.1` serves the old origin temporarily when it needs to be opened (see the README). IndexedDB is scoped by origin, including the port, while a WebAuthn passkey is scoped by relying-party ID (the hostname) regardless of port. Strict port checking prevents silently switching to an origin with different IndexedDB storage. Run one server at a time. Browser checks use the same address in an isolated test context. Generated images and scratch files stay in ignored `tmp/`; do not put application source there.

The feature split is an organizational refactor. External website autofill, cloud accounts, and password import remain outside the implemented feature set.
