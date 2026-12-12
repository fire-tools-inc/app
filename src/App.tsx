import { BrowserRouter, HashRouter, Routes, Route, useNavigate } from 'react-router';
// Use HashRouter under file:// (Electron) and in a device client (served from
// a fixed /app/ path by a desktop app) so deep links work without server routes.
const Router = typeof window !== 'undefined' && (window.location.protocol === 'file:' || isDeviceClient()) ? HashRouter : BrowserRouter;
import { createContext, lazy, startTransition, Suspense, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { HomePage } from './components/HomePage';
import { AppNavigation } from './components/AppNavigation';
import { CookieConsent } from './components/CookieConsent';
import { DemoBanner } from './components/DemoBanner';
import { NotFoundPage } from './components/NotFoundPage';
import { QuestionnairePrompt } from './components/QuestionnairePrompt';
import { PolicyModal } from './components/PolicyModal';
import type { PolicyType } from './components/PolicyModal';
import { AuditLogProvider } from './contexts/AuditLogContext';
import { loadSettings, type UserSettings } from './utils/cookieSettings';
import { loadTourCompleted } from './utils/tourPreferences';
import { syncPreferencesFromBackend } from './utils/uiPreferencesSync';
import { loadSidebarCollapsed, saveSidebarCollapsed } from './utils/navigationPreferences';
import { logger } from './utils/logger';
import { initBackendStorage, isBackendStorageCandidate } from './utils/backendSync';
import { isDeviceClient } from './utils/deviceClient';
import { useDataEpoch } from './hooks/useBackendSync';
import { SyncBanner } from './components/SyncStatus';
import { isSupportedLanguage, setLanguage } from './i18n';
import {
  LazyAssetAllocationPage,
  LazyDebtPayoffPage,
  LazyExpenseTrackerPage,
  LazyFIRECalculatorPage,
  LazyInvestmentGrowthPage,
  LazyLogMonthPage,
  LazyMonteCarloPage,
  LazyNetWorthTrackerPage,
  LazyPortfolioBacktestPage,
  LazyPortfolioBreakdownPage,
  LazyQuestionnairePage,
  LazyReverseFIRECalculatorPage,
  LazySettingsPage,
  LazyWithdrawalRatePage,
  preloadRoute,
} from './routes/lazyPages';
import './App.css';
import { MaterialIcon } from './components/MaterialIcon';

const GuidedTour = lazy(async () => {
  try {
    const module = await import('./components/GuidedTour');
    return { default: module.GuidedTour };
  } catch (error) {
    logger.error('guided-tour', 'chunk-load-failed', 'failed to load guided tour', {
      pii: { error: error instanceof Error ? error.message : String(error) },
    });
    return { default: () => null };
  }
});

const UpdateNotification = lazy(async () => {
  try {
    return await import('./components/UpdateNotification');
  } catch (error) {
    logger.error('updater', 'chunk-load-failed', 'failed to load update notification', {
      pii: { error: error instanceof Error ? error.message : String(error) },
    });
    return { default: () => null };
  }
});

// Context for policy modal
interface PolicyModalContextType {
  openPolicy: (type: PolicyType) => void;
  closePolicy: () => void;
}

export const PolicyModalContext = createContext<PolicyModalContextType>({
  openPolicy: () => {},
  closePolicy: () => {},
});

export const usePolicyModal = () => useContext(PolicyModalContext);

// Component to handle policy route and redirect to home while opening modal
function PolicyRouteRedirect({ policyType }: { policyType: PolicyType }) {
  const navigate = useNavigate();
  const { openPolicy } = usePolicyModal();
  
  useEffect(() => {
    // Open the policy modal
    openPolicy(policyType);
    // Navigate to home page
    navigate('/', { replace: true });
  }, [navigate, openPolicy, policyType]);
  
  return null;
}

// Bridges Electron menu IPC events into React Router navigation.
// Lives inside <Router> so it can use useNavigate().
function NavigateBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.fireTools : undefined;
    if (!bridge?.onNavigate) return;
    const unsubscribe = bridge.onNavigate((path: string) => {
      if (typeof path === 'string' && path.startsWith('/')) {
        void preloadRoute(path);
        startTransition(async () => {
          await navigate(path);
        });
      }
    });
    return () => {
      try { unsubscribe?.(); } catch { /* ignore */ }
    };
  }, [navigate]);
  return null;
}

function App() {
  // SPA lives under /demo on the web so the landing page can sit at the root.
  // The web basename mirrors Vite's BASE_URL (e.g. /<repo>/demo on GitHub
  // Pages), so it tracks the repo automatically. Electron detection covers
  // both packaged (file://) and unpackaged dev (http://) launches via the
  // preload bridge that only exists inside Electron.
  const isElectron =
    typeof window !== 'undefined' &&
    (window.location.protocol === 'file:' || Boolean(window.fireTools));
  const basename = isElectron || isDeviceClient()
    ? '/'
    : import.meta.env.BASE_URL.replace(/\/+$/, '') || '/';
  const { t, i18n } = useTranslation();
  
  // Load settings from localStorage
  const [settings, setSettings] = useState<UserSettings>(() => loadSettings());
  // With a backend, routes wait until the local cache reflects the database
  // (or the boot timeout passes and the app continues offline).
  const [storageReady, setStorageReady] = useState(() => !isBackendStorageCandidate());
  const dataEpoch = useDataEpoch();
  const [isNavigationOpen, setIsNavigationOpen] = useState(false);
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(loadSidebarCollapsed);
  const [uiPreferencesRevision, setUiPreferencesRevision] = useState(0);
  // The tour loads sample data, which a paired device would send to the
  // desktop: onboarding belongs to the desktop app.
  const shouldLoadTour = useMemo(
    () => uiPreferencesRevision > 0 && !isDeviceClient() && !loadTourCompleted(),
    [uiPreferencesRevision],
  );
  
  // Policy modal state
  const [policyModalType, setPolicyModalType] = useState<PolicyType | null>(null);

  // Reload shell-level settings after the database copy reached the cache.
  const refreshStoredSettings = useCallback(() => {
    const next = loadSettings();
    setSettings(next);
    if (isSupportedLanguage(next.language) && next.language !== i18n.language) {
      setLanguage(next.language).catch((error: unknown) => {
        logger.error('app', 'language-sync-failed', 'The saved language could not be applied.', {
          pii: { error: error instanceof Error ? error.message : String(error) },
        });
      });
    }
  }, [i18n]);

  useEffect(() => {
    if (storageReady) {
      // No backend: the local stores stay authoritative, nothing to wait for.
      void initBackendStorage();
      return;
    }
    let cancelled = false;
    void initBackendStorage().finally(() => {
      if (cancelled) return;
      setStorageReady(true);
      refreshStoredSettings();
    });
    return () => {
      cancelled = true;
    };
  }, [storageReady, refreshStoredSettings]);

  // A remote change remounts the routed page; refresh shell-level settings too.
  useEffect(() => {
    if (dataEpoch > 0) refreshStoredSettings();
  }, [dataEpoch, refreshStoredSettings]);

  // Sync optional UI prefs in the background so backend startup never blocks
  // the application shell. The tour and questionnaire prompt wait for the
  // sync, with local cookies used after the timeout.
  useEffect(() => {
    let cancelled = false;
    const TIMEOUT_MS = 800;
    const refreshPreferenceUi = () => {
      if (cancelled) return;
      startTransition(() => {
        setUiPreferencesRevision((revision) => revision + 1);
      });
    };
    const timer = setTimeout(() => {
      refreshPreferenceUi();
    }, TIMEOUT_MS);
    syncPreferencesFromBackend().finally(() => {
      if (cancelled) return;
      clearTimeout(timer);
      refreshPreferenceUi();
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);
  
  const handleSettingsChange = useCallback((newSettings: UserSettings) => {
    setSettings(newSettings);
  }, []);

  const handleSidebarCollapsedChange = useCallback((collapsed: boolean) => {
    setIsSidebarCollapsed(collapsed);
    saveSidebarCollapsed(collapsed);
  }, []);
  
  const openPolicy = useCallback((type: PolicyType) => {
    setPolicyModalType(type);
  }, []);
  
  const closePolicy = useCallback(() => {
    setPolicyModalType(null);
  }, []);
  const policyContext = useMemo(() => ({ openPolicy, closePolicy }), [openPolicy, closePolicy]);

  return (
    <Router basename={basename}>
      <AuditLogProvider>
        <PolicyModalContext.Provider value={policyContext}>
        <div className={`app${isElectron ? ' app--electron' : ''}${isSidebarCollapsed ? ' app--sidebar-collapsed' : ''}`}>
          <NavigateBridge />
          <a href="#main-content" className="skip-link" onClick={event => {
            event.preventDefault();
            const main = document.getElementById('main-content');
            if (main) {
              main.tabIndex = -1;
              main.focus();
            }
          }}>{t('app.skipToContent')}</a>

          <AppNavigation
            accountName={settings.accountName}
            showPortfolioBreakdown={settings.experimentalFeatures?.portfolioBreakdown ?? false}
            isOpen={isNavigationOpen}
            onOpenChange={setIsNavigationOpen}
            isCollapsed={isSidebarCollapsed}
            onCollapsedChange={handleSidebarCollapsedChange}
          />

          <div className="app-workspace" inert={isNavigationOpen}>
          {isElectron && <div className="app-titlebar" aria-hidden="true" />}
          <DemoBanner />
          <SyncBanner dataEpoch={dataEpoch} />
          {isElectron && (
            <Suspense fallback={null}>
              <UpdateNotification />
            </Suspense>
          )}
          <Suspense
            fallback={(
              <main className="route-loading" id="main-content" role="status" aria-live="polite">
                <MaterialIcon name="progress_activity" size="large" />
                <span>{t('common.loading')}</span>
              </main>
            )}
          >
            {!storageReady ? (
              <main className="route-loading" id="main-content" role="status" aria-live="polite">
                <MaterialIcon name="progress_activity" size="large" />
                <span>{t('sync.loading')}</span>
              </main>
            ) : (
            <Routes key={dataEpoch}>
              <Route path="/" element={<HomePage />} />
              <Route path="/fire-calculator" element={<LazyFIRECalculatorPage />} />
              <Route path="/reverse-fire-calculator" element={<LazyReverseFIRECalculatorPage />} />
              <Route path="/monte-carlo" element={<LazyMonteCarloPage />} />
              <Route path="/investment-growth" element={<LazyInvestmentGrowthPage />} />
              <Route path="/withdrawal-rate" element={<LazyWithdrawalRatePage />} />
              <Route path="/asset-allocation" element={<LazyAssetAllocationPage />} />
              <Route path="/portfolio-backtest" element={<LazyPortfolioBacktestPage />} />
              <Route path="/portfolio-breakdown" element={settings.experimentalFeatures?.portfolioBreakdown ? <LazyPortfolioBreakdownPage /> : <NotFoundPage />} />
              <Route path="/expense-tracker" element={<LazyExpenseTrackerPage />} />
              <Route path="/net-worth-tracker" element={<LazyNetWorthTrackerPage />} />
              <Route path="/log-month" element={<LazyLogMonthPage />} />
              <Route path="/debt-payoff" element={<LazyDebtPayoffPage />} />
              <Route path="/questionnaire" element={<LazyQuestionnairePage />} />
              <Route path="/settings" element={<LazySettingsPage onSettingsChange={handleSettingsChange} />} />
              <Route path="/privacy-policy" element={<PolicyRouteRedirect policyType="privacy" />} />
              <Route path="/cookie-policy" element={<PolicyRouteRedirect policyType="cookie" />} />
              <Route path="*" element={<NotFoundPage />} />
            </Routes>
            )}
          </Suspense>

          {!isElectron && (
            <footer className="app-footer">
              <p>
                {t('app.disclaimer')}
              </p>
              <div className="footer-links">
                <button 
                  type="button" 
                  className="footer-link-btn" 
                  onClick={() => openPolicy('privacy')}
                >
                  {t('app.privacyPolicy')}
                </button>
                <span className="footer-separator">•</span>
                <button 
                  type="button" 
                  className="footer-link-btn" 
                  onClick={() => openPolicy('cookie')}
                >
                  {t('app.cookiePolicy')}
                </button>
                <span className="footer-separator">•</span>
                <a href="https://github.com/fire-tools-inc/app" target="_blank" rel="noopener noreferrer">{t('app.github')}</a>
              </div>
            </footer>
          )}
          </div>

          <PolicyModal 
            isOpen={policyModalType !== null} 
            onClose={closePolicy} 
            policyType={policyModalType || 'privacy'}
            onSwitchPolicy={openPolicy}
          />
          {!isElectron && !isDeviceClient() && <CookieConsent />}
          {shouldLoadTour && (
            <Suspense fallback={null}>
              <GuidedTour />
            </Suspense>
          )}
          {uiPreferencesRevision > 0 && (
            <QuestionnairePrompt preferencesRevision={uiPreferencesRevision} />
          )}
        </div>
      </PolicyModalContext.Provider>
      </AuditLogProvider>
    </Router>
  );
}

export default App;
