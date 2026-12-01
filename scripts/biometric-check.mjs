// Biometric unlock integration checks with Chrome's virtual WebAuthn
// authenticator. Every scenario uses a fresh, isolated browser context with a
// synthetic vault; no personal browser profile or real vault is touched.
// Start the app first (npm run dev or npm run preview).
import { mkdir } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';

await mkdir('tmp', { recursive: true });
const baseURL = process.env.TEST_BASE_URL || 'http://localhost:5173';
const PASSWORD = 'Team4-biometric-test!';
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors = [];
let passed = 0;
const step = (name) => {
  passed++;
  console.log(`  ✓ ${name}`);
};

// Test-only instrumentation: counts WebAuthn calls, can hold a completed
// result before returning it (late or uncancellable results), and can make
// the next call reject the way browsers report a cancelled OS prompt.
function instrument() {
  const w = (window.__webauthn = {
    get: 0,
    create: 0,
    hold: false,
    waiting: [],
    cancelNext: false,
    stripCreatePrf: false,
  });
  for (const name of ['get', 'create']) {
    const original = navigator.credentials[name].bind(navigator.credentials);
    navigator.credentials[name] = async (options) => {
      w[name]++;
      if (w.cancelNext) {
        w.cancelNext = false;
        throw new DOMException(
          'The operation either timed out or was not allowed.',
          'NotAllowedError',
        );
      }
      const result = await original(options);
      // Simulate an authenticator that evaluates PRF only during get().
      if (name === 'create' && w.stripCreatePrf) {
        const results = result.getClientExtensionResults.bind(result);
        result.getClientExtensionResults = () => {
          const value = results();
          if (value.prf) delete value.prf.results;
          return value;
        };
      }
      if (w.hold) await new Promise((resolve) => w.waiting.push(resolve));
      return result;
    };
  }
  window.__releaseWebAuthn = () => w.waiting.splice(0).forEach((r) => r());
}

async function session({ authenticator = true, prf = true, initScript } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1400, height: 950 },
  });
  if (initScript) await context.addInitScript(initScript);
  await context.addInitScript(instrument);
  return {
    context,
    // Virtual authenticators belong to one tab. Pages opened with
    // { authenticator: false } have WebAuthn enabled but no authenticator.
    async page({ withAuthenticator = authenticator } = {}) {
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(e.message));
      const cdp = await context.newCDPSession(page);
      await cdp.send('WebAuthn.enable', { enableUI: false });
      if (withAuthenticator)
        page.authenticatorId = (
          await cdp.send('WebAuthn.addVirtualAuthenticator', {
            options: {
              protocol: 'ctap2',
              ctap2Version: 'ctap2_1',
              transport: 'internal',
              hasResidentKey: true,
              hasUserVerification: true,
              isUserVerified: true,
              hasPrf: prf,
              automaticPresenceSimulation: true,
            },
          })
        ).authenticatorId;
      page.cdp = cdp;
      return page;
    },
  };
}

const credentialCount = async (page) =>
  (
    await page.cdp.send('WebAuthn.getCredentials', {
      authenticatorId: page.authenticatorId,
    })
  ).credentials.length;
const counts = (page) => page.evaluate(() => ({ ...window.__webauthn }));
const readRecord = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('team4-vault', 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const request = db
            .transaction('vault')
            .objectStore('vault')
            .get('main');
          request.onsuccess = () => {
            resolve(request.result);
            db.close();
          };
          request.onerror = () => reject(request.error);
        };
      }),
  );
const writeRecord = (page, record) =>
  page.evaluate(
    (value) =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('team4-vault', 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('vault', 'readwrite');
          tx.objectStore('vault').put(value, 'main');
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    record,
  );

const dialog = (page) => page.getByRole('dialog');
const button = (scope, name) =>
  scope.getByRole('button', { name, exact: true });
const toast = (page, text) =>
  page.getByRole('status').filter({ hasText: text }).waitFor();
const bioButton = (page) => button(dialog(page), 'Unlock with biometrics');
// Waits for the biometric alert in the dialog and checks its wording.
async function expectAlert(page, pattern) {
  const alert = dialog(page).getByRole('alert').last();
  await alert.waitFor();
  const text = await alert.innerText();
  assert.match(text, pattern);
}

async function setupVault(page) {
  await page.goto(baseURL);
  await dialog(page).waitFor();
  await page.getByLabel('Email', { exact: true }).fill(EMAIL);
  await button(page, 'Continue').click();
  await page
    .getByLabel('I use a different password for other accounts')
    .check();
  await page.getByLabel('Master password', { exact: true }).fill(PASSWORD);
  await button(page, 'Continue').click();
  await page.getByLabel('Confirm master password').fill(PASSWORD);
  await button(page, 'Continue').click();
  await page.getByRole('heading', { name: 'Great!', exact: true }).waitFor();
  await button(page, 'Remind Me Later').click();
  await settings(page);
}
async function settings(page) {
  await button(page, 'Settings').click();
  await page
    .getByRole('heading', { name: 'Biometric unlock', exact: true })
    .waitFor();
}
const bioSection = (page) =>
  page.locator('.settings section').filter({
    has: page.getByRole('heading', { name: 'Biometric unlock', exact: true }),
  });
async function openUnlock(page) {
  await settings(page);
  await button(page.locator('.settings'), 'Unlock vault').click();
  await dialog(page).waitFor();
}
async function unlockWithPassword(page, password = PASSWORD) {
  // After navigation the unlock dialog opens by itself once storage loads.
  const opened = await dialog(page)
    .waitFor({ timeout: 2000 })
    .then(() => true)
    .catch(() => false);
  if (!opened) await openUnlock(page);
  await page.getByLabel('Master password', { exact: true }).fill(password);
  await button(dialog(page), 'Unlock vault').click();
  await dialog(page).waitFor({ state: 'hidden' });
}
async function lock(page) {
  await settings(page);
  await button(page, 'Lock vault').click();
  await toast(page, 'Vault locked');
}
const EMAIL = 'biometric@example.test';
const isUnlocked = (page) => page.getByText(EMAIL, { exact: true }).count();
async function expectLocked(page) {
  assert.equal(await isUnlocked(page), 0, 'vault must remain locked');
}
async function biometricUnlock(page) {
  await page.bringToFront(); // WebAuthn requires the focused document
  if (!(await dialog(page).isVisible())) await openUnlock(page);
  await bioButton(page).click();
  await dialog(page).waitFor({ state: 'hidden' });
  await page.getByText(EMAIL, { exact: true }).waitFor();
}
async function startEnroll(page, password = PASSWORD) {
  await page.bringToFront(); // WebAuthn requires the focused document
  await settings(page);
  await button(bioSection(page), 'Turn on').click();
  await dialog(page).waitFor();
  await page.getByLabel('Vault password for biometric setup').fill(password);
  await button(dialog(page), 'Turn on biometric unlock').click();
}
async function enroll(page) {
  await startEnroll(page);
  await toast(page, 'Biometric unlock is on');
  await dialog(page).waitFor({ state: 'hidden' });
}
async function addLogin(page, website) {
  await page.getByRole('button', { name: /^Logins \d+$/ }).click();
  await button(page, 'Add item').click();
  await page.getByLabel('Title', { exact: true }).fill(`Synthetic ${website}`);
  await page.getByLabel('Website', { exact: true }).fill(website);
  await page.getByLabel('Password', { exact: true }).fill('synthetic-secret');
  await button(page, 'Save').click();
  await button(page, website).waitFor();
}

try {
  // ------------------------------------------------------------------
  console.log('Unsupported environments');
  {
    const s = await session({ authenticator: false });
    const page = await s.page();
    await setupVault(page);
    await bioSection(page).getByText('Unavailable', { exact: true }).waitFor();
    assert.equal(await button(bioSection(page), 'Turn on').count(), 0);
    const record = await readRecord(page);
    assert.deepEqual(Object.keys(record).sort(), [
      'ciphertext',
      'iv',
      'salt',
      'version',
    ]);
    assert.equal(record.version, 1);
    step('no platform authenticator: shown as Unavailable, no Turn on');
    step('existing version 1 vault has no biometric metadata');
    await s.context.close();

    const s2 = await session({
      initScript: () => {
        delete window.PublicKeyCredential;
      },
    });
    const page2 = await s2.page();
    await setupVault(page2);
    await bioSection(page2)
      .getByText('This browser does not support WebAuthn.', { exact: false })
      .waitFor();
    step('browser without WebAuthn: shown as Unavailable');
    await s2.context.close();

    const s3 = await session({
      initScript: () => {
        PublicKeyCredential.getClientCapabilities = async () => ({
          'extension:prf': false,
        });
      },
    });
    const page3 = await s3.page();
    await setupVault(page3);
    await bioSection(page3)
      .getByText('may not support the WebAuthn PRF extension', { exact: false })
      .waitFor();
    await enroll(page3);
    await lock(page3);
    await biometricUnlock(page3);
    step(
      'explicit PRF=false hint: caution only; the actual PRF result decides',
    );
    await s3.context.close();
  }

  // ------------------------------------------------------------------
  console.log('Missing PRF support');
  {
    const s = await session({ prf: false });
    const page = await s.page();
    await setupVault(page);
    const before = await readRecord(page);
    await startEnroll(page);
    const alert = dialog(page).getByRole('alert');
    await alert.waitFor();
    const text = await alert.innerText();
    assert.match(text, /does not support the secure key feature/);
    assert.match(text, /passkey may have been saved/);
    assert.deepEqual(await readRecord(page), before);
    step(
      'authenticator without PRF: enrollment refused, record unchanged, passkey note shown',
    );
    await s.context.close();
  }

  // ------------------------------------------------------------------
  console.log('Missing PRF capability hint (Safari-like)');
  {
    const s = await session({
      initScript: () => {
        Object.defineProperty(PublicKeyCredential, 'getClientCapabilities', {
          value: undefined,
          configurable: true,
        });
      },
    });
    const page = await s.page();
    await setupVault(page);
    await enroll(page);
    await lock(page);
    await biometricUnlock(page);
    step(
      'no getClientCapabilities(): enrollment and biometric unlock still work',
    );
    await s.context.close();
  }

  // ------------------------------------------------------------------
  console.log('PRF evaluated only after creation');
  {
    const s = await session();
    const page = await s.page();
    await setupVault(page);
    await page.evaluate(() => (window.__webauthn.stripCreatePrf = true));
    await startEnroll(page);
    await button(dialog(page), 'Continue').waitFor();
    assert.equal((await counts(page)).get, 0, 'no ceremony without a click');
    await page.keyboard.press('Escape');
    await dialog(page).waitFor({ state: 'hidden' });
    await page.waitForTimeout(300);
    assert.equal((await readRecord(page)).biometric, undefined);
    await bioSection(page)
      .getByText('unused passkey for this site may remain', { exact: false })
      .waitFor();
    step(
      'closing the dialog at the Continue step persists nothing and notes the passkey',
    );
    await startEnroll(page);
    await button(dialog(page), 'Continue').click();
    await toast(page, 'Biometric unlock is on');
    assert.equal((await counts(page)).get, 1);
    assert.equal(
      await bioSection(page)
        .getByText('unused passkey for this site may remain', { exact: false })
        .count(),
      0,
      'note cleared by a successful setup',
    );
    await lock(page);
    await biometricUnlock(page);
    step(
      'follow-up PRF evaluation requires an explicit Continue click and works',
    );
    await s.context.close();
  }

  // ------------------------------------------------------------------
  console.log('Enrollment, unlock, persistence, disable');
  {
    const s = await session();
    const page = await s.page();
    await setupVault(page);
    await addLogin(page, 'first.example');
    await page.screenshot({ path: 'tmp/biometric-before.png' });
    await settings(page);
    await page.screenshot({ path: 'tmp/biometric-settings-off.png' });
    const before = await readRecord(page);

    await startEnroll(page, 'Wrong-password-123');
    await expectAlert(page, /Incorrect vault password/);
    assert.equal(await credentialCount(page), 0);
    assert.deepEqual(await readRecord(page), before);
    step('incorrect master password: rejected before any passkey is created');

    await page.getByLabel('Vault password for biometric setup').fill(PASSWORD);
    await page.screenshot({ path: 'tmp/biometric-enroll-dialog.png' });
    await button(dialog(page), 'Turn on biometric unlock').click();
    await toast(page, 'Biometric unlock is on');
    const enrolled = await readRecord(page);
    assert.equal(enrolled.version, 1);
    assert.deepEqual(
      [enrolled.salt, enrolled.iv, enrolled.ciphertext],
      [before.salt, before.iv, before.ciphertext],
      'vault ciphertext not re-encrypted',
    );
    const b = enrolled.biometric;
    assert.equal(b.v, 1);
    assert.equal(b.rpId, 'localhost');
    assert.equal(b.prfSalt.length, 32);
    assert.equal(b.iv.length, 12);
    assert.equal(b.wrappedKey.length, 48);
    assert.ok(b.credentialId.length >= 16);
    assert.equal(typeof b.createdAt, 'string');
    assert.ok(!JSON.stringify(enrolled).includes(PASSWORD));
    assert.equal(await credentialCount(page), 1);
    await bioSection(page).getByText('Enabled', { exact: true }).waitFor();
    await page.screenshot({ path: 'tmp/biometric-settings-on.png' });
    step(
      'correct master password: enrolled, metadata stored, ciphertext unchanged',
    );

    await addLogin(page, 'second.example');
    await button(page, 'second.example').click();
    await page.getByLabel('Username', { exact: true }).fill('edited-user');
    await button(page, 'Save').click();
    await button(page, 'second.example').waitFor();
    const afterSaves = await readRecord(page);
    assert.deepEqual(afterSaves.biometric, b);
    assert.notDeepEqual(afterSaves.ciphertext, before.ciphertext);
    step('enrollment preserved across add and edit saves');

    await lock(page);
    await openUnlock(page);
    await bioButton(page).waitFor();
    await page.screenshot({ path: 'tmp/biometric-unlock-dialog.png' });
    await biometricUnlock(page);
    await page.getByRole('button', { name: 'Logins 2', exact: true }).waitFor();
    step('biometric unlock after manual lock decrypts the vault');

    await page.reload();
    await dialog(page).waitFor();
    await bioButton(page).waitFor();
    assert.equal((await counts(page)).get, 0, 'no automatic prompt on load');
    await biometricUnlock(page);
    await page.getByRole('button', { name: 'Logins 2', exact: true }).waitFor();
    step('biometric unlock after reload; no prompt until the user clicks');

    await lock(page);
    await unlockWithPassword(page);
    await page.getByRole('button', { name: 'Logins 2', exact: true }).waitFor();
    step('master password unlock still works');

    await lock(page);
    const flipped = structuredClone(enrolled);
    flipped.biometric.wrappedKey[5] ^= 1;
    const real = await readRecord(page);
    await writeRecord(page, { ...real, biometric: flipped.biometric });
    await page.reload();
    const getsBefore = (await counts(page)).get;
    await bioButton(page).click();
    await expectAlert(page, /could not recover the vault key/);
    assert.equal(
      (await counts(page)).get,
      getsBefore + 1,
      'authentication happened',
    );
    await expectLocked(page);
    await writeRecord(page, real);
    step(
      'successful authentication with unusable key material does not unlock',
    );

    await page.reload();
    await page.evaluate(() => (window.__webauthn.cancelNext = true));
    await bioButton(page).click();
    await expectAlert(page, /cancelled or not completed/);
    assert.ok(
      await page.getByLabel('Master password', { exact: true }).isEditable(),
    );
    await expectLocked(page);
    await biometricUnlock(page);
    await lock(page);
    step('cancelled OS prompt: stays locked, password available, retry works');

    await writeRecord(page, { ...real, biometric: { v: 99, junk: true } });
    await page.reload();
    await dialog(page).waitFor();
    assert.equal(await bioButton(page).count(), 0);
    await unlockWithPassword(page);
    await settings(page);
    await bioSection(page)
      .getByText('Needs attention', { exact: true })
      .waitFor();
    await button(bioSection(page), 'Turn off').click();
    await toast(page, 'Biometric unlock is off');
    assert.equal((await readRecord(page)).biometric, undefined);
    step('malformed enrollment: password unlock works, can be turned off');

    await enroll(page);
    assert.equal(await credentialCount(page), 2, 'earlier passkey remains');
    await page.cdp.send('WebAuthn.clearCredentials', {
      authenticatorId: page.authenticatorId,
    });
    await lock(page);
    await openUnlock(page);
    await bioButton(page).click();
    await expectAlert(page, /cancelled or not completed/);
    await expectLocked(page);
    await unlockWithPassword(page);
    step('deleted passkey: biometric fails safely, password unlock works');

    await settings(page);
    await button(bioSection(page), 'Turn off').click();
    await toast(page, 'Biometric unlock is off');
    const disabled = await readRecord(page);
    assert.equal(disabled.biometric, undefined);
    assert.deepEqual(Object.keys(disabled).sort(), [
      'ciphertext',
      'iv',
      'salt',
      'version',
    ]);
    await lock(page);
    await openUnlock(page);
    assert.equal(await bioButton(page).count(), 0);
    await unlockWithPassword(page);
    await page.getByRole('button', { name: 'Logins 2', exact: true }).waitFor();
    step('disable: metadata removed, items intact, password unlock works');

    await enroll(page);
    await lock(page);
    await biometricUnlock(page);
    await page.clock.install();
    await settings(page);
    await page.getByLabel('Automatic lock duration').selectOption('1');
    await toast(page, 'Automatic lock updated');
    await page.clock.fastForward(61000);
    await toast(page, 'Vault locked');
    await expectLocked(page);
    step('automatic lock still works after biometric unlock');
    await page.cdp.send('WebAuthn.setUserVerified', {
      authenticatorId: page.authenticatorId,
      isUserVerified: false,
    });
    await openUnlock(page);
    await bioButton(page).click();
    await expectAlert(page, /cancelled or not completed/);
    await expectLocked(page);
    step('failed user verification: stays locked');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await bioButton(page).waitFor();
    await page.screenshot({ path: 'tmp/biometric-unlock-mobile.png' });
    await s.context.close();
  }

  // ------------------------------------------------------------------
  console.log('Stale tabs and asynchronous races');
  {
    const s = await session();
    const a = await s.page(); // the tab with the (virtual) platform authenticator
    const b = await s.page({ withAuthenticator: false }); // another tab
    const refresh = async (page) => {
      await page.reload();
      await dialog(page).waitFor(); // unlock dialog opens after storage loads
      await unlockWithPassword(page);
    };
    const turnOff = async (page) => {
      await settings(page);
      await button(bioSection(page), 'Turn off').click();
      await toast(page, 'Biometric unlock is off');
    };
    const hold = (page, on = true) =>
      page.evaluate((v) => (window.__webauthn.hold = v), on);
    const waitHeld = (page) =>
      page.waitForFunction(() => window.__webauthn.waiting.length === 1);
    const release = (page) => page.evaluate(() => window.__releaseWebAuthn());

    await setupVault(a);
    await b.goto(baseURL);
    await unlockWithPassword(b);
    await enroll(a);
    await b.getByRole('button', { name: /^Logins \d+$/ }).click();
    await button(b, 'Add item').click();
    await b
      .getByLabel('Title', { exact: true })
      .fill('Stale overwrite attempt');
    await button(b, 'Save').click();
    await b
      .getByText(
        'Vault changed in another tab. Reload and unlock before saving.',
      )
      .waitFor();
    assert.ok((await readRecord(a)).biometric, 'enrollment not overwritten');
    await button(b, 'Cancel').click();
    step('stale tab cannot overwrite a new enrollment');

    await lock(a);
    await openUnlock(a);
    await refresh(b);
    await turnOff(b);
    await a.bringToFront();
    await bioButton(a).click();
    await expectAlert(a, /not set up for this vault/);
    assert.equal(
      (await counts(a)).get,
      0,
      'no prompt for a removed enrollment',
    );
    await expectLocked(a);
    step('enrollment removed in another tab: stale button cannot unlock');

    await refresh(a);
    await enroll(a);
    await lock(a);
    await refresh(b);
    await openUnlock(a);
    await hold(a);
    await a.bringToFront();
    await bioButton(a).click();
    await waitHeld(a);
    await turnOff(b);
    await release(a);
    await expectAlert(a, /changed in another tab/);
    await expectLocked(a);
    step('record changed during authentication: late result rejected');

    await refresh(a);
    await enroll(a);
    await lock(a);
    for (const close of ['Escape', 'Close dialog']) {
      await a.reload();
      await dialog(a).waitFor();
      await hold(a);
      await a.bringToFront();
      await bioButton(a).click();
      await waitHeld(a);
      if (close === 'Escape') await a.keyboard.press('Escape');
      else await button(dialog(a), 'Close dialog').click();
      await dialog(a).waitFor({ state: 'hidden' });
      await release(a);
      await a.waitForTimeout(400);
      await expectLocked(a);
      assert.equal(await dialog(a).count(), 0, 'dialog not resurrected');
    }
    step(
      'dialog closed (Escape / close button) during authentication: late result discarded',
    );

    await a.reload();
    await dialog(a).waitFor();
    await hold(a);
    await bioButton(a).waitFor();
    await a.bringToFront();
    await a.evaluate(() => {
      const target = [...document.querySelectorAll('button')].find((x) =>
        x.textContent.includes('Unlock with biometrics'),
      );
      target.click();
      target.click();
    });
    await waitHeld(a);
    await a.waitForTimeout(200);
    assert.equal((await counts(a)).get, 1, 'only one ceremony started');
    await release(a);
    await dialog(a).waitFor({ state: 'hidden' });
    await a.getByText(EMAIL, { exact: true }).waitFor();
    step('concurrent unlock clicks start a single ceremony');

    await hold(a, false);
    await lock(a);
    await hold(a);
    await openUnlock(a);
    await a.bringToFront();
    await bioButton(a).click();
    await waitHeld(a);
    await a.getByLabel('Master password', { exact: true }).fill(PASSWORD);
    await button(dialog(a), 'Unlock vault').click();
    await dialog(a).waitFor({ state: 'hidden' });
    await release(a);
    await a.waitForTimeout(400);
    assert.equal(await isUnlocked(a), 1);
    assert.equal(await dialog(a).count(), 0);
    step('password unlock supersedes a pending biometric attempt');

    await hold(a, false);
    await turnOff(a);
    await hold(a);
    await startEnroll(a);
    await waitHeld(a);
    await a.keyboard.press('Escape');
    await dialog(a).waitFor({ state: 'hidden' });
    await release(a);
    await a.waitForTimeout(600);
    assert.equal((await readRecord(a)).biometric, undefined);
    assert.equal(await dialog(a).count(), 0);
    await bioSection(a)
      .getByText('unused passkey for this site may remain', { exact: false })
      .waitFor();
    step(
      'enrollment dialog closed mid-ceremony: nothing persisted, passkey noted in Settings',
    );

    await a.clock.install();
    await settings(a);
    await a.getByLabel('Automatic lock duration').selectOption('1');
    await toast(a, 'Automatic lock updated');
    await startEnroll(a);
    await waitHeld(a);
    await a.clock.fastForward(61000);
    await toast(a, 'Vault locked');
    await release(a);
    await a.waitForTimeout(600);
    assert.equal((await readRecord(a)).biometric, undefined);
    await expectLocked(a);
    assert.equal(await dialog(a).count(), 0);
    step(
      'auto-lock during enrollment: locked session never persists enrollment',
    );
    await s.context.close();
  }

  // ------------------------------------------------------------------
  console.log('Password unlock uses current storage');
  {
    const s = await session({ authenticator: false });
    const a = await s.page();
    const b = await s.page();
    await setupVault(a);
    await lock(a); // tab A now holds the record it loaded earlier
    await b.goto(baseURL);
    await unlockWithPassword(b);
    await addLogin(b, 'fresh.example');
    await a.bringToFront();
    await unlockWithPassword(a);
    await a.getByRole('button', { name: 'Logins 1', exact: true }).waitFor();
    await addLogin(a, 'second.example');
    const record = await readRecord(a);
    assert.ok(record.ciphertext.length > 0);
    await a.getByRole('button', { name: 'Logins 2', exact: true }).waitFor();
    step(
      'password unlock in a stale tab shows the current vault and can save without conflict',
    );
    await s.context.close();

    const s2 = await session({ authenticator: false });
    const x = await s2.page();
    const y = await s2.page();
    await x.goto(baseURL);
    await dialog(x).waitFor(); // setup form, no vault yet
    await setupVault(y); // another tab creates the vault first
    const created = await readRecord(y);
    await x.bringToFront();
    await x.getByLabel('Email', { exact: true }).fill('other@example.test');
    await button(x, 'Continue').click();
    await x.getByLabel('I use a different password for other accounts').check();
    await x
      .getByLabel('Master password', { exact: true })
      .fill('Other-Password-456');
    await button(x, 'Continue').click();
    await x.getByLabel('Confirm master password').fill('Other-Password-456');
    await button(x, 'Continue').click();
    await expectAlert(x, /already created in this browser/);
    assert.deepEqual(await readRecord(x), created, 'existing vault untouched');
    await unlockWithPassword(x);
    await x.getByText(EMAIL, { exact: true }).waitFor();
    step('setup in a stale tab never replaces a vault created in another tab');
    await s2.context.close();
  }

  assert.deepEqual(errors, [], 'no runtime errors');
  console.log(
    `Biometric checks passed: ${passed} scenarios, no runtime errors.`,
  );
} finally {
  await browser.close();
}
