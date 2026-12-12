import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSyncStatus } from '../hooks/useBackendSync';
import { isDeviceClient, loadDevicePairing, unpairDevice } from '../utils/deviceClient';
import { logger } from '../utils/logger';
import { MaterialIcon } from './MaterialIcon';
import './ApiAccessSection.css';

interface DeviceConnectionSectionProps {
  collapsed: boolean;
  onToggle: () => void;
  hidden?: boolean;
  sectionKey?: string;
}

/** Shown only in a device client: which desktop this phone uses, and how to disconnect it. */
export function DeviceConnectionSection({ collapsed, onToggle, hidden, sectionKey }: DeviceConnectionSectionProps) {
  const { t } = useTranslation();
  const status = useSyncStatus();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!isDeviceClient()) return null;
  const pairing = loadDevicePairing();
  if (!pairing) return null;

  const unpair = () => {
    setBusy(true);
    void unpairDevice().then((told) => {
      if (!told) logger.warn('device', 'unpair-offline', 'The desktop could not be told about the unpairing; remove this device there.');
    }).finally(() => window.location.reload());
  };

  return (
    <section
      className="settings-section collapsible-section api-access-settings"
      data-settings-section={sectionKey}
      hidden={hidden}
    >
      <button className="collapsible-header" onClick={onToggle} aria-expanded={!collapsed} aria-controls="device-connection-content">
        <h2>
          <MaterialIcon name="smartphone" /> {t('settings.sections.deviceConnection')}{' '}
          <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!collapsed ? ' is-open' : ''}`} />
        </h2>
      </button>
      {!collapsed && (
        <div id="device-connection-content" className="collapsible-content">
          <p className="setting-help api-access-intro">{t('device.connection.description')}</p>
          <div className="setting-item">
            <span className="setting-label">{t('device.connection.nameLabel')}</span>
            <span>
              {pairing.device.name}{' '}
              <span className={`badge ${pairing.device.access === 'read' ? 'badge--neutral' : 'badge--success'}`}>
                {pairing.device.access === 'read' ? t('device.connection.accessRead') : t('device.connection.accessFull')}
              </span>
            </span>
          </div>
          <div className="setting-item">
            <span className="setting-label">{t('device.connection.desktopLabel')}</span>
            <code className="api-access-value">{window.location.origin}</code>
          </div>
          {!confirming ? (
            <div className="api-access-actions">
              <button type="button" className="btn btn--secondary" onClick={() => setConfirming(true)}>
                <MaterialIcon name="link_off" size="small" /> {t('device.connection.unpair')}
              </button>
            </div>
          ) : (
            <div className="callout callout--warning" role="alertdialog" aria-labelledby="device-unpair-question">
              <div>
                <p id="device-unpair-question">
                  {status.pending > 0
                    ? t('device.connection.unpairPending', { count: status.pending })
                    : t('device.connection.unpairConfirm')}
                </p>
                <div className="api-access-actions">
                  <button type="button" className="btn btn--primary" disabled={busy} onClick={unpair}>
                    {t('device.connection.unpairYes')}
                  </button>
                  <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => setConfirming(false)}>
                    {t('common.cancel')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
