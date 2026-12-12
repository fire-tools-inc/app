import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { MaterialIcon } from './MaterialIcon';
import { QrCode } from './QrCode';
import { logger } from '../utils/logger';
import type { DeviceAccess, MobileAccessState, MobileReach } from '../utils/apiBase';
import { sitePageUrl } from '../utils/buildInfo';
import './ApiAccessSection.css';
import './MobileAccessSection.css';

const GUIDE_URL = sitePageUrl('docs/user/mobile-devices.html');
const TAILSCALE_DOWNLOAD_URL = 'https://tailscale.com/download';

interface MobileAccessSectionProps {
  collapsed: boolean;
  onToggle: () => void;
  /** Hides the section, e.g. when it does not match a settings search. */
  hidden?: boolean;
  /** Key used by the settings search to identify this section. */
  sectionKey?: string;
}

interface Offer {
  code: string;
  links: string[];
  expiresAt: string;
  access: DeviceAccess;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const isValidPort = (port: number) => Number.isInteger(port) && port >= 1024 && port <= 65535;
const groupCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

const REACH_HELP = {
  lan: 'settings.mobileAccess.reachLanHelp',
  tailscale: 'settings.mobileAccess.reachTailscaleHelp',
  both: 'settings.mobileAccess.reachBothHelp',
} as const satisfies Record<MobileReach, string>;

type AddressKind = 'tailscale' | 'https' | 'lan';
const ADDRESS_KIND_LABEL = {
  tailscale: 'settings.mobileAccess.addressKindTailscale',
  https: 'settings.mobileAccess.addressKindHttps',
  lan: 'settings.mobileAccess.addressKindLan',
} as const satisfies Record<AddressKind, string>;

/** How a device reaches an address: a tailnet name or address, another HTTPS proxy, or the local network. */
function addressKind(address: string): AddressKind {
  try {
    const url = new URL(address);
    const octets = url.hostname.split('.').map(Number);
    const tailnetIp = octets.length === 4 && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
    if (tailnetIp || url.hostname.endsWith('.ts.net')) return 'tailscale';
    return url.protocol === 'https:' ? 'https' : 'lan';
  } catch {
    return 'lan';
  }
}

/** Desktop-only switch that lets paired phones and tablets use this computer's data over Wi-Fi or Tailscale. */
export function MobileAccessSection({ collapsed, onToggle, hidden, sectionKey }: MobileAccessSectionProps) {
  const { t, i18n } = useTranslation();
  const bridge = typeof window !== 'undefined' ? window.fireTools : undefined;
  const mobileAccess = bridge?.mobileAccess;
  const [state, setState] = useState<MobileAccessState | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const [portDraft, setPortDraft] = useState('');
  const [urlDraft, setUrlDraft] = useState('');
  const [access, setAccess] = useState<DeviceAccess>('full');
  const [offer, setOffer] = useState<Offer | null>(null);
  const [linkIndex, setLinkIndex] = useState(0);

  const failureText = useCallback((failureKey: string, next: MobileAccessState): string => {
    if (next.error === 'invalid_public_url') return t('settings.mobileAccess.addressInvalid');
    if (next.error === 'not_listening') return t('settings.mobileAccess.notListening');
    return t(failureKey, { message: next.error ?? '' });
  }, [t]);

  const accept = useCallback((next: MobileAccessState, failureKey: string) => {
    if (typeof next.enabled === 'boolean') {
      setState(next);
      if (typeof next.port === 'number') setPortDraft(String(next.port));
      setUrlDraft(next.publicUrl ?? '');
      if (!next.pairing) setOffer(null);
    }
    setProblem(next.ok ? null : failureText(failureKey, next));
  }, [failureText]);

  useEffect(() => {
    if (!mobileAccess || collapsed) return;
    let active = true;
    const load = () => mobileAccess.get().then(next => {
      if (active) accept(next, 'settings.mobileAccess.loadError');
    }).catch(error => {
      logger.error('settings', 'mobile-access-load-failed', 'could not read the mobile devices setting', { pii: { error: errorMessage(error) } });
      if (active) setProblem(t('settings.mobileAccess.loadError', { message: errorMessage(error) }));
    });
    void load();
    // A phone that pairs or removes itself changes the device list.
    const unsubscribe = mobileAccess.onChanged(() => { void load(); });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [mobileAccess, collapsed, accept, t]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // The code stops working on the desktop at the same moment.
  useEffect(() => {
    if (!offer) return;
    const timer = window.setTimeout(() => setOffer(null), Math.max(0, Date.parse(offer.expiresAt) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [offer]);

  const run = useCallback(async (action: () => Promise<MobileAccessState>, event: string, success?: string) => {
    if (!mobileAccess || busy) return null;
    setBusy(true);
    setProblem(null);
    try {
      const next = await action();
      accept(next, 'settings.mobileAccess.updateError');
      if (next.ok) {
        logger.userAction('settings', event, `user changed mobile device access (${event})`);
        if (success) setNotice(success);
      } else {
        logger.error('settings', 'mobile-access-update-failed', 'could not update mobile device access', { pii: { error: next.error } });
      }
      return next;
    } catch (error) {
      logger.error('settings', 'mobile-access-update-failed', 'could not update mobile device access', { pii: { error: errorMessage(error) } });
      setProblem(t('settings.mobileAccess.updateError', { message: errorMessage(error) }));
      return null;
    } finally {
      setBusy(false);
    }
  }, [mobileAccess, busy, accept, t]);

  const copy = useCallback(async (key: string, text?: string | null) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setNotice(t('settings.mobileAccess.copied'));
    } catch (error) {
      logger.error('settings', 'mobile-access-copy-failed', 'could not copy a mobile access value', { pii: { error: errorMessage(error) } });
      setProblem(t('settings.mobileAccess.copyError'));
    }
  }, [t]);

  const openLink = useCallback((url: string) => {
    if (bridge?.openExternal) {
      void bridge.openExternal(url).catch(error => {
        logger.error('settings', 'mobile-link-open-failed', 'could not open a mobile devices link', { pii: { error: errorMessage(error) } });
      });
    } else {
      window.open(url, '_blank', 'noopener');
    }
  }, [bridge]);

  const startPairing = useCallback(async () => {
    if (!mobileAccess) return;
    const next = await run(() => mobileAccess.pair({ access }), 'mobile-pairing-started');
    if (next?.ok && next.offer && next.pairing) {
      setOffer({ ...next.offer, ...next.pairing });
      setLinkIndex(0);
    }
  }, [mobileAccess, run, access]);

  if (!mobileAccess) return null;

  const enabled = state?.enabled === true;
  const unavailable = state !== null && !state.available;
  const reach: MobileReach = state?.reach ?? 'lan';
  const overLan = reach !== 'tailscale';
  const overTailscale = reach !== 'lan';
  const addresses = state?.addresses ?? [];
  const devices = state?.devices ?? [];
  const tailscale = state?.tailscale ?? null;
  // Without Tailscale Serve, a listener open to the local network also answers on the tailnet address.
  const directAddress = overLan
    ? addresses.find(address => address.startsWith('http://') && addressKind(address) === 'tailscale') ?? null
    : null;
  const draftPort = Number(portDraft);
  const portValid = portDraft.trim() !== '' && isValidPort(draftPort);
  const portChanged = portValid && draftPort !== state?.port;
  const urlChanged = urlDraft.trim() !== (state?.publicUrl ?? '');
  const canPair = enabled && state?.listening === true && addresses.length > 0;
  const offerLink = offer ? offer.links[Math.min(linkIndex, offer.links.length - 1)] : null;
  const formatTime = (value: string) => new Date(value).toLocaleString(i18n.language);

  return (
    <section
      className="settings-section collapsible-section api-access-settings mobile-access-settings"
      data-settings-section={sectionKey}
      hidden={hidden}
    >
      <button
        className="collapsible-header"
        onClick={onToggle}
        aria-expanded={!collapsed}
        aria-controls="mobile-access-content"
      >
        <h2>
          <MaterialIcon name="smartphone" /> {t('settings.sections.mobileAccess')}{' '}
          <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!collapsed ? ' is-open' : ''}`} />
        </h2>
      </button>
      {!collapsed && (
        <div id="mobile-access-content" className="collapsible-content">
          <p className="setting-help api-access-intro">{t('settings.mobileAccess.description')}</p>
          <div className="setting-item">
            <div className="label-with-tooltip">
              <span id="mobile-access-label" className="setting-label">{t('settings.mobileAccess.toggleLabel')}</span>
            </div>
            <div className="toggle-group" role="group" aria-labelledby="mobile-access-label">
              <button
                type="button"
                className={`toggle-btn ${!enabled ? 'active' : ''}`}
                aria-pressed={!enabled}
                disabled={busy || state === null}
                onClick={() => void run(() => mobileAccess.set({ enabled: false }), 'mobile-access-disabled')}
              >
                <MaterialIcon name="block" size="small" /> {t('settings.mobileAccess.off')}
              </button>
              <button
                type="button"
                className={`toggle-btn ${enabled ? 'active' : ''}`}
                aria-pressed={enabled}
                disabled={busy || state === null || unavailable}
                onClick={() => void run(() => mobileAccess.set({ enabled: true }), 'mobile-access-enabled')}
              >
                <MaterialIcon name="smartphone" size="small" /> {t('settings.mobileAccess.on')}
              </button>
            </div>
          </div>

          {unavailable && <p className="callout callout--info">{t('settings.mobileAccess.unavailable')}</p>}

          {enabled && !unavailable && (
            <>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <span id="mobile-reach-label" className="setting-label">{t('settings.mobileAccess.reachLabel')}</span>
                </div>
                <div className="toggle-group" role="group" aria-labelledby="mobile-reach-label">
                  <button
                    type="button"
                    className={`toggle-btn ${reach === 'lan' ? 'active' : ''}`}
                    aria-pressed={reach === 'lan'}
                    disabled={busy}
                    onClick={() => void run(() => mobileAccess.set({ reach: 'lan' }), 'mobile-reach-lan')}
                  >
                    <MaterialIcon name="wifi" size="small" /> {t('settings.mobileAccess.reachLan')}
                  </button>
                  <button
                    type="button"
                    className={`toggle-btn ${reach === 'tailscale' ? 'active' : ''}`}
                    aria-pressed={reach === 'tailscale'}
                    disabled={busy}
                    onClick={() => void run(() => mobileAccess.set({ reach: 'tailscale' }), 'mobile-reach-tailscale')}
                  >
                    <MaterialIcon name="vpn_lock" size="small" /> {t('settings.mobileAccess.reachTailscale')}
                  </button>
                  <button
                    type="button"
                    className={`toggle-btn ${reach === 'both' ? 'active' : ''}`}
                    aria-pressed={reach === 'both'}
                    disabled={busy}
                    onClick={() => void run(() => mobileAccess.set({ reach: 'both' }), 'mobile-reach-both')}
                  >
                    <MaterialIcon name="hub" size="small" /> {t('settings.mobileAccess.reachBoth')}
                  </button>
                </div>
                <span className="setting-help">{t(REACH_HELP[reach])}</span>
              </div>

              {state?.portError && (
                <p className="callout callout--danger" role="status">
                  {state.portError === 'in_use'
                    ? t('settings.mobileAccess.portInUse', { port: state.port })
                    : t('settings.mobileAccess.portFailed', { port: state.port, message: state.portError })}
                </p>
              )}

              {overLan && (
                <>
                  <p className="callout callout--warning">{t('settings.mobileAccess.lanWarning')}</p>
                  {state?.listening && !addresses.some(address => addressKind(address) === 'lan') && (
                    <p className="callout callout--info" role="status">{t('settings.mobileAccess.noLanAddress')}</p>
                  )}
                </>
              )}

              {overTailscale && tailscale && (
                <div className="setting-item mobile-access-tailscale">
                  <span className="setting-label">{t('settings.mobileAccess.tailscaleLabel')}</span>
                  {!tailscale.installed && (
                    <>
                      <p className="callout callout--info" role="status">{t('settings.mobileAccess.tailscaleMissing')}</p>
                      <div className="api-access-actions">
                        <button type="button" className="btn btn--secondary" onClick={() => openLink(TAILSCALE_DOWNLOAD_URL)}>
                          <MaterialIcon name="open_in_new" size="small" /> {t('settings.mobileAccess.tailscaleGet')}
                        </button>
                      </div>
                    </>
                  )}
                  {tailscale.installed && !tailscale.running && (
                    <p className="callout callout--info" role="status">
                      {tailscale.error ? t('settings.mobileAccess.tailscaleUnreadable') : t('settings.mobileAccess.tailscaleStopped')}
                    </p>
                  )}
                  {tailscale.running && tailscale.serveUrl && (
                    <p className="callout callout--info" role="status">
                      {t('settings.mobileAccess.tailscaleServing', { url: tailscale.serveUrl })}
                    </p>
                  )}
                  {tailscale.running && tailscale.funnel && (
                    <p className="callout callout--danger" role="alert">{t('settings.mobileAccess.tailscaleFunnel')}</p>
                  )}
                  {tailscale.running && !tailscale.serveUrl && (
                    <>
                      {directAddress && (
                        <p className="callout callout--info" role="status">
                          {t('settings.mobileAccess.tailscaleDirect', { address: directAddress })}
                        </p>
                      )}
                      <p className="setting-help">
                        {tailscale.commands.start
                          ? t('settings.mobileAccess.tailscaleRun')
                          : t('settings.mobileAccess.tailscaleNoPort')}
                      </p>
                      {tailscale.commands.start && (
                        <>
                          <code className="api-access-value">{tailscale.commands.start}</code>
                          <div className="api-access-actions">
                            <button type="button" className="btn btn--secondary" onClick={() => void copy('command', tailscale.commands.start)}>
                              <MaterialIcon name={copied === 'command' ? 'check' : 'content_copy'} size="small" /> {t('settings.mobileAccess.copyCommand')}
                            </button>
                          </div>
                        </>
                      )}
                    </>
                  )}
                  {tailscale.installed && (
                    <div className="api-access-actions">
                      <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => void run(() => mobileAccess.get(), 'mobile-tailscale-checked')}>
                        <MaterialIcon name="refresh" size="small" /> {t('settings.mobileAccess.tailscaleCheck')}
                      </button>
                    </div>
                  )}
                  {tailscale.running && tailscale.commands.stop && (
                    <span className="setting-help">{t('settings.mobileAccess.tailscaleStop', { command: tailscale.commands.stop })}</span>
                  )}
                </div>
              )}

              {overTailscale && (
                <div className="setting-item">
                  <label htmlFor="mobile-access-url">{t('settings.mobileAccess.addressOverrideLabel')}</label>
                  <div className="api-access-port">
                    <input
                      id="mobile-access-url"
                      type="url"
                      inputMode="url"
                      placeholder="https://desktop.example.ts.net"
                      value={urlDraft}
                      aria-describedby="mobile-access-url-help"
                      onChange={event => setUrlDraft(event.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn--secondary"
                      disabled={busy || !urlChanged}
                      onClick={() => void run(() => mobileAccess.set({ publicUrl: urlDraft.trim() || null }), 'mobile-address-changed')}
                    >
                      {t('settings.mobileAccess.saveAddress')}
                    </button>
                  </div>
                  <span id="mobile-access-url-help" className="setting-help">{t('settings.mobileAccess.addressOverrideHelp')}</span>
                </div>
              )}

              {addresses.length > 0 && (
                <div className="setting-item">
                  <span className="setting-label">{t('settings.mobileAccess.addressLabel')}</span>
                  <ul className="mobile-access-addresses">
                    {addresses.map(address => (
                      <li key={address}>
                        <code className="api-access-value">{address}</code>
                        <span className="badge badge--neutral">{t(ADDRESS_KIND_LABEL[addressKind(address)])}</span>
                        <button type="button" className="btn btn--ghost" onClick={() => void copy(address, address)} aria-label={t('settings.mobileAccess.copyAddress', { address })}>
                          <MaterialIcon name={copied === address ? 'check' : 'content_copy'} size="small" />
                        </button>
                      </li>
                    ))}
                  </ul>
                  <span className="setting-help">{t('settings.mobileAccess.addressHelp')}</span>
                </div>
              )}

              <div className="setting-item">
                <label htmlFor="mobile-access-port">{t('settings.mobileAccess.portLabel')}</label>
                <div className="api-access-port">
                  <input
                    id="mobile-access-port"
                    type="number"
                    inputMode="numeric"
                    min={1024}
                    max={65535}
                    step={1}
                    value={portDraft}
                    aria-invalid={!portValid}
                    aria-describedby="mobile-access-port-help"
                    onChange={event => setPortDraft(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && portChanged) void run(() => mobileAccess.set({ port: draftPort }), 'mobile-port-changed');
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn--secondary"
                    disabled={busy || !portChanged}
                    onClick={() => void run(() => mobileAccess.set({ port: draftPort }), 'mobile-port-changed')}
                  >
                    {t('settings.mobileAccess.savePort')}
                  </button>
                </div>
                <span id="mobile-access-port-help" className="setting-help">
                  {portValid ? t('settings.mobileAccess.portHelp', { port: state?.defaultPort ?? 47821 }) : t('settings.mobileAccess.portInvalid')}
                </span>
              </div>

              <div className="setting-item mobile-access-pairing">
                <span id="mobile-pair-label" className="setting-label">{t('settings.mobileAccess.pairLabel')}</span>
                {!offer && (
                  <>
                    <div className="toggle-group" role="group" aria-labelledby="mobile-pair-label">
                      <button type="button" className={`toggle-btn ${access === 'full' ? 'active' : ''}`} aria-pressed={access === 'full'} onClick={() => setAccess('full')}>
                        <MaterialIcon name="edit" size="small" /> {t('settings.mobileAccess.accessFull')}
                      </button>
                      <button type="button" className={`toggle-btn ${access === 'read' ? 'active' : ''}`} aria-pressed={access === 'read'} onClick={() => setAccess('read')}>
                        <MaterialIcon name="visibility" size="small" /> {t('settings.mobileAccess.accessRead')}
                      </button>
                    </div>
                    <span className="setting-help">
                      {access === 'full' ? t('settings.mobileAccess.accessFullHelp') : t('settings.mobileAccess.accessReadHelp')}
                    </span>
                    <div className="api-access-actions">
                      <button type="button" className="btn btn--primary" disabled={busy || !canPair} onClick={() => void startPairing()}>
                        <MaterialIcon name="qr_code_2" size="small" /> {t('settings.mobileAccess.pairStart')}
                      </button>
                    </div>
                    {!canPair && state?.listening && (
                      <span className="setting-help">{t('settings.mobileAccess.pairNeedsAddress')}</span>
                    )}
                  </>
                )}
                {offer && offerLink && (
                  <div className="mobile-access-offer">
                    <QrCode className="mobile-access-qr" value={offerLink} label={t('settings.mobileAccess.qrLabel')} />
                    <div className="mobile-access-offer__body">
                      <p>{t('settings.mobileAccess.pairSteps')}</p>
                      <p className="mobile-access-code" aria-label={t('settings.mobileAccess.codeLabel')}>{groupCode(offer.code)}</p>
                      <p className="setting-help">
                        {t('settings.mobileAccess.pairExpires', { time: new Date(offer.expiresAt).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' }) })}{' '}
                        {offer.access === 'read' ? t('settings.mobileAccess.pairAccessRead') : t('settings.mobileAccess.pairAccessFull')}
                      </p>
                      {offer.links.length > 1 && (
                        <div className="segmented" role="group" aria-label={t('settings.mobileAccess.addressLabel')}>
                          {offer.links.map((link, index) => (
                            <button type="button" key={link} aria-pressed={index === linkIndex} onClick={() => setLinkIndex(index)}>
                              {new URL(link).host}
                            </button>
                          ))}
                        </div>
                      )}
                      <code className="api-access-value">{offerLink}</code>
                      <div className="api-access-actions">
                        <button type="button" className="btn btn--secondary" onClick={() => void copy('link', offerLink)}>
                          <MaterialIcon name={copied === 'link' ? 'check' : 'content_copy'} size="small" /> {t('settings.mobileAccess.copyLink')}
                        </button>
                        <button type="button" className="btn btn--ghost" disabled={busy} onClick={() => void run(() => mobileAccess.cancelPairing(), 'mobile-pairing-cancelled')}>
                          {t('settings.mobileAccess.pairCancel')}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {!unavailable && state !== null && (
            <div className="setting-item">
              <span className="setting-label">{t('settings.mobileAccess.devicesLabel')}</span>
              {devices.length === 0 ? (
                <span className="setting-help">{t('settings.mobileAccess.noDevices')}</span>
              ) : (
                <ul className="mobile-access-devices">
                  {devices.map(device => (
                    <li key={device.id}>
                      <div>
                        <p className="mobile-access-devices__name">
                          {device.name}{' '}
                          <span className={`badge ${device.access === 'read' ? 'badge--neutral' : 'badge--success'}`}>
                            {device.access === 'read' ? t('settings.mobileAccess.accessRead') : t('settings.mobileAccess.accessFull')}
                          </span>
                        </p>
                        <p className="setting-help">
                          {t('settings.mobileAccess.devicePaired', { time: formatTime(device.createdAt) })}{' '}
                          {device.lastSeenAt
                            ? t('settings.mobileAccess.deviceSeen', { time: formatTime(device.lastSeenAt) })
                            : t('settings.mobileAccess.deviceNeverSeen')}
                        </p>
                      </div>
                      <button
                        type="button"
                        className="btn btn--ghost"
                        disabled={busy}
                        aria-label={t('settings.mobileAccess.removeDevice', { name: device.name })}
                        onClick={() => void run(() => mobileAccess.revoke({ id: device.id }), 'mobile-device-removed', t('settings.mobileAccess.deviceRemoved', { name: device.name }))}
                      >
                        <MaterialIcon name="link_off" size="small" /> {t('settings.mobileAccess.remove')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {devices.length > 0 && <span className="setting-help">{t('settings.mobileAccess.devicesHelp')}</span>}
            </div>
          )}

          {GUIDE_URL && (
            <div className="api-access-actions">
              <button type="button" className="btn btn--ghost" onClick={() => openLink(GUIDE_URL)}>
                <MaterialIcon name="menu_book" size="small" /> {t('settings.mobileAccess.guide')}
              </button>
            </div>
          )}

          <p className="visually-hidden" role="status" aria-live="polite">{notice}</p>
          {problem && <p className="callout callout--danger" role="alert">{problem}</p>}
        </div>
      )}
    </section>
  );
}
