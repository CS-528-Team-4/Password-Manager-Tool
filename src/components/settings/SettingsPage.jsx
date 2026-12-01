import React from 'react';
import { Fingerprint } from 'lucide-react';

// Settings row for biometric unlock: shows availability and enrollment state
// and offers Turn on / Turn off while the vault is unlocked.
function BiometricSection({ unlocked, busy, setModal, biometric }) {
  const { support, state, backedUp, task, notice } = biometric;
  const intro =
    'Unlock with your device’s built-in authenticator. Your operating system may ask for your fingerprint or another check, such as your device password.';
  let detail = '',
    badge = null,
    action = null;
  if (state === 'enabled') {
    badge = 'Enabled';
    detail =
      support.status === 'unavailable'
        ? `Not available in this browser: ${support.reason}`
        : backedUp
          ? 'Your passkey is synced by your password manager. Your vault itself stays in this browser.'
          : 'Your vault password still works.';
    if (unlocked) action = 'off';
    else detail += ' Unlock your vault to change this setting.';
  } else if (state === 'malformed') {
    badge = 'Needs attention';
    detail =
      'Biometric settings for this vault are unreadable. Your vault password still works. Turn it off, then on again.';
    if (unlocked) action = 'off';
  } else if (support.status === 'checking') {
    badge = 'Checking…';
  } else if (support.status === 'unavailable') {
    badge = 'Unavailable';
    detail = support.reason;
  } else if (!unlocked) {
    badge = 'Not enabled';
    detail = 'Unlock your vault to turn it on.';
  } else {
    action = 'on';
    detail = support.caution || '';
  }
  return (
    <section>
      <div>
        <h2>Biometric unlock</h2>
        <p>
          {intro} {detail}
        </p>
        {state !== 'none' && unlocked && (
          <p className="fine">
            Turning it off keeps your vault and vault password unchanged. The
            passkey may remain in your device’s password manager until you
            delete it there.
          </p>
        )}
        {notice && <p className="fine">{notice}</p>}
      </div>
      <div className="biometric-controls">
        {badge && <span className="badge">{badge}</span>}
        {action === 'on' && (
          <button
            disabled={busy || !!task}
            onClick={() => setModal('biometric')}
          >
            <Fingerprint size={18} aria-hidden="true" />
            Turn on
          </button>
        )}
        {action === 'off' && (
          <button disabled={busy || !!task} onClick={biometric.disable}>
            Turn off
          </button>
        )}
      </div>
    </section>
  );
}

export default function SettingsPage({
  unlocked,
  data,
  record,
  lock,
  setModal,
  busy,
  setBusy,
  persist,
  notify,
  biometric,
}) {
  return (
    <>
      <div className="settings">
        <h3>VAULT SECURITY</h3>
        <section>
          <div>
            <h2>
              {unlocked ? 'Vault is unlocked' : 'Set up your local vault'}
            </h2>
            <p>
              Create a master password to encrypt your saved items on this
              device.
            </p>
          </div>
          <button onClick={() => (unlocked ? lock() : setModal('unlock'))}>
            {unlocked ? 'Lock vault' : record ? 'Unlock vault' : 'Set up vault'}
          </button>
        </section>
        <section>
          <div>
            <h2>Automatic lock</h2>
            <p>
              Your vault locks after {data.settings?.lockMinutes || 5} minutes
              without keyboard or pointer activity.
            </p>
          </div>
          <label className="lock-setting">
            Lock after
            <select
              aria-label="Automatic lock duration"
              disabled={!unlocked || busy}
              value={data.settings?.lockMinutes || 5}
              onChange={async (e) => {
                const lockMinutes = Number(e.target.value);
                setBusy(true);
                try {
                  await persist({
                    ...data,
                    settings: { ...data.settings, lockMinutes },
                  });
                  notify('Automatic lock updated');
                } catch (e) {
                  notify(e.message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {[1, 5, 15, 30].map((n) => (
                <option key={n} value={n}>
                  {n} minute{n === 1 ? '' : 's'}
                </option>
              ))}
            </select>
          </label>
        </section>
        <h3>BROWSER INTEGRATION</h3>
        <BiometricSection
          unlocked={unlocked}
          busy={busy}
          setModal={setModal}
          biometric={biometric}
        />
        {['Browser autofill', 'Notifications'].map((t) => (
          <section key={t}>
            <div>
              <h2>{t}</h2>
              <p>
                {t === 'Browser autofill'
                  ? 'Requires a browser extension to fill credentials on other websites.'
                  : 'This local version uses in-app confirmations.'}
              </p>
            </div>
            <span className="badge">Not enabled</span>
          </section>
        ))}
        <h3>ABOUT THIS PROJECT</h3>
        <p>
          Avast-inspired educational implementation by Team 4. Independent
          course project; not affiliated with Avast. Vault contents stay in this
          browser. Clearing site data removes the vault. The master password
          cannot be recovered.
        </p>
      </div>
    </>
  );
}
