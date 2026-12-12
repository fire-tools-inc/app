import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useSyncStatus } from '../hooks/useBackendSync';
import {
  DevicePairingError,
  claimDevicePairing,
  defaultDeviceName,
  isDeviceClient,
  loadDevicePairing,
  pairingCodeFromLocation,
  removePairingCodeFromLocation,
  unpairDevice,
  type DevicePairing,
} from '../utils/deviceClient';
import { logger } from '../utils/logger';
import { MaterialIcon } from './MaterialIcon';
import './DeviceGate.css';

const KNOWN_ERRORS = new Set(['pairing_invalid', 'pairing_locked', 'device_limit_reached', 'rate_limited', 'network']);

interface PairingScreenProps {
  /** The desktop no longer accepts this device's token. */
  revoked: boolean;
  onPaired: (pairing: DevicePairing) => void;
}

function PairingScreen({ revoked, onPaired }: PairingScreenProps) {
  const { t } = useTranslation();
  const [code, setCode] = useState(() => pairingCodeFromLocation() ?? '');
  const [name, setName] = useState(() => loadDevicePairing()?.device.name ?? defaultDeviceName());
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const autoClaimed = useRef(false);

  const claim = useCallback(async (pairingCode: string, deviceName: string) => {
    setBusy(true);
    setProblem(null);
    try {
      const pairing = await claimDevicePairing(pairingCode, deviceName.trim());
      removePairingCodeFromLocation();
      logger.userAction('device', 'paired', 'This device was paired with a desktop.');
      onPaired(pairing);
    } catch (error) {
      removePairingCodeFromLocation();
      const reason = error instanceof DevicePairingError ? error.code : 'unknown';
      logger.error('device', 'pairing-failed', 'This device could not be paired.', {
        pii: { reason, error: error instanceof Error ? error.message : String(error) },
      });
      setProblem(KNOWN_ERRORS.has(reason)
        ? t(`device.errors.${reason}`)
        : t('device.errors.unknown', { message: error instanceof Error ? error.message : String(error) }));
      setBusy(false);
    }
  }, [onPaired, t]);

  // A scanned link carries the code: pair without asking the user to type it.
  useEffect(() => {
    if (autoClaimed.current) return;
    autoClaimed.current = true;
    const fromLink = pairingCodeFromLocation();
    if (fromLink) void claim(fromLink, name);
  }, [claim, name]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy && code.trim()) void claim(code, name);
  };

  const erase = () => {
    void unpairDevice().finally(() => window.location.reload());
  };

  return (
    <main className="device-gate">
      <section className="device-gate__card" aria-labelledby="device-gate-title">
        <h1 id="device-gate-title"><MaterialIcon name="smartphone" /> {t('device.pair.title')}</h1>
        {revoked && <p className="callout callout--warning" role="status">{t('device.pair.revoked')}</p>}
        <p>{t('device.pair.intro')}</p>
        <ol className="device-gate__steps">
          <li>{t('device.pair.step1')}</li>
          <li>{t('device.pair.step2')}</li>
          <li>{t('device.pair.step3')}</li>
        </ol>
        <form onSubmit={submit} noValidate>
          <label className="field">
            <span className="field__label">{t('device.pair.codeLabel')}</span>
            <input
              className="device-gate__code"
              type="text"
              inputMode="text"
              autoComplete="one-time-code"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              maxLength={16}
              placeholder="XXXX-XXXX"
              value={code}
              onChange={event => setCode(event.target.value.toUpperCase())}
              disabled={busy}
              required
            />
          </label>
          <label className="field">
            <span className="field__label">{t('device.pair.nameLabel')}</span>
            <input type="text" maxLength={60} value={name} onChange={event => setName(event.target.value)} disabled={busy} />
            <span className="field__hint">{t('device.pair.nameHint')}</span>
          </label>
          <button type="submit" className="btn btn--primary" disabled={busy || !code.trim()}>
            {busy ? t('device.pair.working') : t('device.pair.submit')}
          </button>
        </form>
        {problem && <p className="callout callout--danger" role="alert">{problem}</p>}
        <p className="device-gate__note">{t('device.pair.storageNote')}</p>
        {revoked && (
          <button type="button" className="btn btn--ghost" onClick={erase}>
            <MaterialIcon name="delete" size="small" /> {t('device.pair.erase')}
          </button>
        )}
      </section>
    </main>
  );
}

function PairedDevice({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const [pairing, setPairing] = useState<DevicePairing | null>(loadDevicePairing);
  // False until the app ran once in this page; a new token then needs a clean start.
  const appStarted = useRef(pairing !== null);
  const status = useSyncStatus();
  const revoked = pairing !== null && status.state === 'unauthorized';

  const handlePaired = useCallback((next: DevicePairing) => {
    if (appStarted.current) {
      window.location.reload();
      return;
    }
    appStarted.current = true;
    setPairing(next);
  }, []);

  if (!pairing || revoked) return <PairingScreen revoked={revoked} onPaired={handlePaired} />;
  return (
    <>
      {pairing.device.access === 'read' && (
        <p className="device-gate__banner" role="status">
          <MaterialIcon name="visibility" size="small" /> {t('device.readOnlyBanner')}
        </p>
      )}
      {children}
    </>
  );
}

/**
 * In a device client (the app served by a desktop to a phone), shows the
 * pairing screen until this device holds a valid token. Everywhere else it
 * renders its children unchanged.
 */
export function DeviceGate({ children }: { children: ReactNode }) {
  if (!isDeviceClient()) return <>{children}</>;
  return <PairedDevice>{children}</PairedDevice>;
}
