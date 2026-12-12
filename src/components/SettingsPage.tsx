import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { loadSettings, saveSettings, subscribeToSettingsChanges, DEFAULT_SETTINGS, DEFAULT_FIRE_ASSET_CLASS_INCLUSION, DEFAULT_BACKEND_SETTINGS, DEFAULT_UPDATER_SETTINGS, MIN_KEEP_BACKUPS, MAX_KEEP_BACKUPS, type UserSettings, type BackendSettings, type UpdaterSettings } from '../utils/cookieSettings';
import { SUPPORTED_CURRENCIES, DEFAULT_FALLBACK_RATES, type SupportedCurrency } from '../types/currency';
import { ALL_COUNTRIES, isEUCountry } from '../types/country';
import { recalculateFallbackRates, convertAssetsToNewCurrency, convertNetWorthDataToNewCurrency, convertExpenseDataToNewCurrency, convertFireCalculatorInputsToNewCurrency } from '../utils/currencyConverter';
import { exportFireCalculatorToCSV, exportAssetAllocationToCSV, importFireCalculatorFromCSV, importAssetAllocationFromCSV, exportExpenseTrackerToCSV, importExpenseTrackerFromCSV, exportNetWorthTrackerToJSON, importNetWorthTrackerFromJSON } from '../utils/csvExport';
import { loadFireCalculatorInputs, loadAssetAllocation, saveFireCalculatorInputs, saveAssetAllocation, clearAllData, loadExpenseTrackerData, saveExpenseTrackerData, loadNetWorthTrackerData, saveNetWorthTrackerData, hasStoredExpenseTrackerData, hasStoredNetWorthTrackerData } from '../utils/cookieStorage';
import { clearReceiptOriginals } from '../utils/documentImportApi';
import { DEFAULT_INPUTS, getDemoNetWorthData, getDemoAssetAllocationData } from '../utils/defaults';
import { generateDemoExpenseData } from '../utils/demoExpenseData';
import { formatWithSeparator, validateNumberInput } from '../utils/inputValidation';
import { clearTourPreference } from '../utils/tourPreferences';
import { clearQuestionnairePromptPreference } from '../utils/questionnairePromptPreferences';
import { exportAllDataAsJSON, importAllDataFromJSON, serializeAllDataExport } from '../utils/dataExportImport';
import { loadNotificationState, updateNotificationPreferences, clearNotifications, addNotification } from '../utils/notificationStorage';
import { ensureNativeNotificationPermission, showNativeNotification } from '../utils/nativeNotifications';
import { type NotificationPreferences, DEFAULT_NOTIFICATION_PREFERENCES } from '../types/notification';
import { generateDemoTourNotifications } from '../utils/notificationGenerator';
import { 
  ExpenseTrackerData, 
  CustomCategory, 
  CategoryOverride,
} from '../types/expenseTracker';
import type { NetWorthTrackerData } from '../types/netWorthTracker';
import { Tooltip } from './Tooltip';
import { MaterialIcon } from './MaterialIcon';
import { ApiAccessSection } from './ApiAccessSection';
import { MobileAccessSection } from './MobileAccessSection';
import { DeviceConnectionSection } from './DeviceConnectionSection';
import { isDeviceClient } from '../utils/deviceClient';
import { PageHeader } from './PageHeader';
import { WorkbookImportDialog, downloadWorkbookTemplateFile } from './WorkbookImportDialog';
import { ExpenseWorkbookImportDialog, downloadExpenseTemplateFile } from './ExpenseWorkbookImportDialog';
import { OperationsWorkbookImportDialog, downloadOperationsTemplateFile } from './OperationsWorkbookImportDialog';
import { AssetClass } from '../types/assetAllocation';
import { formatAssetName } from '../utils/allocationCalculator';
import { fetchAssetPrices } from '../utils/dcaCalculator';
import { fetchExchangeRatesAsMap } from '../utils/exchangeRateApi';
import { CategoryManagerDialog } from './CategoryManagerDialog';
import { planningCategoryReferenceCount, prepareExpenseTrackerRestore, removeExpenseCategory } from '../utils/expensePlanning';
import { SearchableSelect } from './SearchableSelect';
import { LanguageSelector } from './LanguageSelector';
import { getEmbeddedBackendInfo } from '../utils/apiBase';
import { apiFetch, BackendProbeError, BackendUnavailableError, probeBackend } from '../utils/apiClient';
import { SyncStatusPanel } from './SyncStatus';
import {
  checkForUpdates as runUpdateCheck,
  createBackupNow,
  listBackups as listUpdaterBackups,
  restoreBackup as restoreUpdaterBackup,
  setUpdaterPrefs as persistUpdaterPrefs,
  updaterBridgeAvailable,
  backupsBridgeAvailable,
  type BackupRecord,
} from '../utils/updater';
import { API_ENDPOINTS, type ApiEndpoint } from '../utils/apiCatalog';
import { IS_DEMO_MODE } from '../utils/demoMode';
import { LLM_PROVIDER_PRESETS, getLlmProviderPreset, resolveLlmProvider } from '../utils/llmProviders';
import type { LlmCategorizationConfig, LlmProvider } from '../types/pdfImport';
import { downloadLogs, logger } from '../utils/logger';
import { useAuditLog } from '../contexts/AuditLogContext';
import { AUDIT_ACTION_TYPES, type AuditActionType } from '../types/auditLog';
import { AboutSection } from './AboutSection';
import { getSearchableText, getSearchTerms, matchesSearchTerms, SETTINGS_SEARCH_ATTRIBUTES } from '../utils/settingsSearch';
import './SettingsPage.css';

interface SettingsPageProps {
  onSettingsChange?: (settings: UserSettings) => void;
}

// Section identifiers for collapsible state
const SETTINGS_SECTIONS = ['language', 'account', 'fire', 'display', 'privacy', 'security', 'backend', 'deviceConnection', 'apiAccess', 'mobileAccess', 'updater', 'advanced', 'experimental', 'notifications', 'email', 'disclaimer', 'currency', 'marketData', 'categories', 'data', 'auditLog', 'support', 'about'] as const;
type SettingsSection = typeof SETTINGS_SECTIONS[number];
/** Collapsible sections plus the AI model configuration disclosure. */
type CollapsiblePanel = SettingsSection | 'aiConfiguration';
/** Values of `data-settings-section`, which the search matches against. */
type SettingsSearchSection = SettingsSection | 'aiFeatures';

interface SettingsSearchResult {
  /** Normalized query the result was computed for. */
  query: string;
  hidden: ReadonlySet<string>;
  matches: number;
}

const EMPTY_SEARCH_RESULT: SettingsSearchResult = { query: '', hidden: new Set(), matches: 0 };

export const SettingsPage: React.FC<SettingsPageProps> = ({ onSettingsChange }) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { entries: auditEntries, logAuditEvent, clearLog: clearAuditEntries } = useAuditLog();
  const [settings, setSettings] = useState<UserSettings>(() => {
    try { return loadSettings(); } catch { return DEFAULT_SETTINGS; }
  });
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const messageTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [rateTextValues, setRateTextValues] = useState<Record<string, string>>({});
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPreferences>(DEFAULT_NOTIFICATION_PREFERENCES);
  
  // Category management state
  const [showCategoryManager, setShowCategoryManager] = useState(false);
  const [expenseData, setExpenseData] = useState<ExpenseTrackerData | null>(null);
  
  // Market data state
  const [marketDataPrices, setMarketDataPrices] = useState<Record<string, number | null>>({});
  const [marketDataRates, setMarketDataRates] = useState<{ rates: Record<string, number>; isUsingFallback: boolean; lastUpdate: string; error?: string } | null>(null);
  const [isMarketDataLoading, setIsMarketDataLoading] = useState(false);
  const [marketDataFetchedAt, setMarketDataFetchedAt] = useState<string | null>(null);

  // Backend connection state
  const [backendDraftUrl, setBackendDraftUrl] = useState<string>('');
  const [backendDraftToken, setBackendDraftToken] = useState<string>('');
  const [backendTestState, setBackendTestState] = useState<{ status: 'idle' | 'testing' | 'success' | 'error'; message?: string }>({ status: 'idle' });
  const [embeddedBackendUrl, setEmbeddedBackendUrl] = useState<string | null>(null);
  const [embeddedBackendError, setEmbeddedBackendError] = useState<string | null>(null);
  const isElectron = typeof window !== 'undefined' && !!window.fireTools?.getEmbeddedBackend;

  // DB encryption (Electron only)
  const [dbEncStatus, setDbEncStatus] = useState<{
    encrypted: boolean;
    safeStorageAvailable: boolean;
    hasStoredPassphrase: boolean;
  } | null>(null);
  const [dbEncAction, setDbEncAction] = useState<'set' | 'rotate' | 'remove'>('set');
  const [dbEncCurrent, setDbEncCurrent] = useState('');
  const [dbEncNew, setDbEncNew] = useState('');
  const [dbEncConfirm, setDbEncConfirm] = useState('');
  const [dbEncBusy, setDbEncBusy] = useState(false);
  const [dbEncMessage, setDbEncMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  // Auto-updater state (Electron only)
  const hasUpdaterBridge = updaterBridgeAvailable();
  const hasBackupsBridge = backupsBridgeAvailable();
  const [updaterBackups, setUpdaterBackups] = useState<BackupRecord[]>([]);
  const [updaterBusy, setUpdaterBusy] = useState<'idle' | 'check' | 'backup' | 'restore' | 'list'>('idle');
  const [updaterFeedback, setUpdaterFeedback] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(null);

  // API explorer state (advanced settings)
  const [apiSelectedIndex, setApiSelectedIndex] = useState<number>(0);
  const [apiPath, setApiPath] = useState<string>(API_ENDPOINTS[0]?.path ?? '/health');
  const [apiMethod, setApiMethod] = useState<ApiEndpoint['method']>(API_ENDPOINTS[0]?.method ?? 'GET');
  const [apiBody, setApiBody] = useState<string>('');
  const [apiResponse, setApiResponse] = useState<{ status: number; body: string; ms: number } | null>(null);
  const [apiBusy, setApiBusy] = useState(false);
  const [apiError, setApiError] = useState<string | null>(null);

  // Audit log filters (privacy-first: view/filter/clear only, never auto-export)
  const [auditActionFilter, setAuditActionFilter] = useState<AuditActionType | 'all'>('all');
  const [auditFromDate, setAuditFromDate] = useState<string>('');
  const [auditToDate, setAuditToDate] = useState<string>('');
  const [expandedAuditEntries, setExpandedAuditEntries] = useState<Set<string>>(new Set());
  const [isWorkbookImportOpen, setIsWorkbookImportOpen] = useState(false);
  const [isExpenseWorkbookOpen, setIsExpenseWorkbookOpen] = useState(false);
  const [isOperationsImportOpen, setIsOperationsImportOpen] = useState(false);
  
  // Account section expanded by default, others collapsed
  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<CollapsiblePanel>>(
    () => {
      const collapsed = new Set<CollapsiblePanel>([...SETTINGS_SECTIONS, 'aiConfiguration']);
      collapsed.delete('account');
      return collapsed;
    }
  );

  // Settings search: matching sections open in a search-only state, so
  // clearing the query restores the saved expand/collapse choices.
  const [searchQuery, setSearchQuery] = useState('');
  const searchTerms = useMemo(() => getSearchTerms(searchQuery), [searchQuery]);
  const searchKey = searchTerms.join(' ');
  const isSearching = searchTerms.length > 0;
  const [searchCollapsedSections, setSearchCollapsedSections] = useState<ReadonlySet<CollapsiblePanel>>(() => new Set());
  const [searchResult, setSearchResult] = useState<SettingsSearchResult>(EMPTY_SEARCH_RESULT);
  const searchResultRef = useRef<SettingsSearchResult>(EMPTY_SEARCH_RESULT);
  const settingsContainerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  // The first render for a new query precedes the layout-effect scan.
  const searchMatchCount = isSearching && searchResult.query === searchKey ? searchResult.matches : null;

  const isSectionCollapsed = (panel: CollapsiblePanel) => (isSearching ? searchCollapsedSections : collapsedSections).has(panel);
  const isSectionHidden = (section: SettingsSearchSection) => isSearching && searchResult.hidden.has(section);

  // Toggle section collapse state
  const toggleSection = (panel: CollapsiblePanel) => {
    const toggle = (prev: ReadonlySet<CollapsiblePanel>) => {
      const next = new Set(prev);
      if (next.has(panel)) {
        next.delete(panel);
      } else {
        next.add(panel);
      }
      return next;
    };
    if (isSearching) setSearchCollapsedSections(toggle);
    else setCollapsedSections(toggle);
  };

  const commitSearchResult = (next: SettingsSearchResult) => {
    const previous = searchResultRef.current;
    if (
      previous.query === next.query
      && previous.matches === next.matches
      && previous.hidden.size === next.hidden.size
      && [...next.hidden].every(key => previous.hidden.has(key))
    ) return;
    searchResultRef.current = next;
    setSearchResult(next);
  };

  const handleSearchChange = (value: string) => {
    setSearchQuery(value);
    // A new query shows every match expanded again.
    setSearchCollapsedSections(prev => (prev.size === 0 ? prev : new Set()));
    if (getSearchTerms(value).length === 0) commitSearchResult(EMPTY_SEARCH_RESULT);
  };

  const clearSearch = () => {
    handleSearchChange('');
    searchInputRef.current?.focus();
  };

  // Reads the rendered sections (never mutating them) and hides the ones
  // whose text does not contain every query word.
  const applySettingsSearch = () => {
    const container = settingsContainerRef.current;
    if (!container || searchTerms.length === 0) return;
    const collapsedWhileSearching: ReadonlySet<string> = searchCollapsedSections;
    const hidden = new Set<string>();
    let matches = 0;
    container.querySelectorAll<HTMLElement>('[data-settings-section]').forEach(section => {
      const key = section.dataset.settingsSection;
      if (!key) return;
      // Only a visible match can be collapsed, and its content is not rendered.
      // A section being edited stays visible even if its text stops matching.
      if (
        collapsedWhileSearching.has(key)
        || section.contains(document.activeElement)
        || matchesSearchTerms(getSearchableText(section), searchTerms)
      ) {
        matches += 1;
      } else {
        hidden.add(key);
      }
    });
    commitSearchResult({ query: searchKey, hidden, matches });
  };

  const applySettingsSearchRef = useRef(applySettingsSearch);
  useLayoutEffect(() => {
    applySettingsSearchRef.current = applySettingsSearch;
    if (isSearching) applySettingsSearch();
  });

  // Child sections can render more text after loading (for example API
  // access status), so re-check matches when the rendered text changes.
  useEffect(() => {
    const container = settingsContainerRef.current;
    if (!isSearching || !container || typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => applySettingsSearchRef.current());
    observer.observe(container, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: SETTINGS_SEARCH_ATTRIBUTES,
    });
    return () => observer.disconnect();
  }, [isSearching]);

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Escape' || searchQuery === '') return;
    event.preventDefault();
    event.stopPropagation();
    handleSearchChange('');
  };

  // Initialize rate text values when settings load, default currency, or decimal separator changes
  useEffect(() => {
    const textValues: Record<string, string> = {};
    SUPPORTED_CURRENCIES.filter(c => c.code !== settings.currencySettings.defaultCurrency).forEach((currency) => {
      const rate = settings.currencySettings.fallbackRates[currency.code] ?? DEFAULT_FALLBACK_RATES[currency.code];
      textValues[currency.code] = formatWithSeparator(rate, settings.decimalSeparator);
    });
    setRateTextValues(textValues);
  }, [settings.currencySettings.fallbackRates, settings.currencySettings.defaultCurrency, settings.decimalSeparator]);

  // Load settings on mount
  useEffect(() => {
    const loaded = loadSettings();
    setSettings(loaded);

    // Push the persisted log-size cap to the Electron main process so a
    // user-customised value survives app restarts.
    try {
      const bridge = (globalThis as { fireTools?: { logs?: { setMaxMb?: (n: number) => unknown } } }).fireTools;
      const mb = Math.max(1, Math.min(500, Math.floor(loaded.maxLogFileSizeMb ?? 50)));
      void bridge?.logs?.setMaxMb?.(mb);
    } catch { /* no-op outside Electron */ }

    // Load notification preferences
    const notifState = loadNotificationState();
    setNotificationPrefs(notifState.preferences);
    
    // Load expense tracker data for category management
    const expenseTrackerData = loadExpenseTrackerData();
    if (expenseTrackerData) {
      setExpenseData(expenseTrackerData);
    }
    
    setIsLoading(false);
  }, []);

  useEffect(() => subscribeToSettingsChanges(() => setSettings(loadSettings())), []);

  useEffect(() => () => {
    if (messageTimer.current) clearTimeout(messageTimer.current);
  }, []);

  // Seed backend draft URL from loaded settings & fetch embedded info
  useEffect(() => {
    setBackendDraftUrl(settings.backend?.customUrl ?? '');
  }, [settings.backend?.customUrl]);

  useEffect(() => {
    setBackendDraftToken(settings.backend?.customToken ?? '');
  }, [settings.backend?.customToken]);

  useEffect(() => {
    if (!isElectron) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Poll until the embedded backend reports a URL or error. The main
    // process answers immediately even while `startEmbedded()` is still
    // running, so a single fetch on mount races the server boot.
    const poll = async () => {
      if (cancelled) return;
      try {
        const info = await getEmbeddedBackendInfo();
        if (cancelled) return;
        if (info?.error) {
          setEmbeddedBackendError(info.error);
          setEmbeddedBackendUrl(null);
          return;
        }
        if (info?.url) {
          setEmbeddedBackendUrl(info.url);
          setEmbeddedBackendError(null);
          return;
        }
      } catch (err) {
        if (cancelled) return;
        setEmbeddedBackendError(err instanceof Error ? err.message : String(err));
        setEmbeddedBackendUrl(null);
        return;
      }
      timer = setTimeout(poll, 500);
    };
    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isElectron]);

  // Load DB encryption status (Electron only)
  const refreshDbEncStatus = async () => {
    const bridge = window.fireTools;
    if (!bridge?.getDbEncryptionStatus) return;
    try {
      const status = await bridge.getDbEncryptionStatus();
      setDbEncStatus(status);
      setDbEncAction(status.encrypted ? 'rotate' : 'set');
    } catch (err) {
      logger.error('settings', 'db-enc-status-failed', `Failed to load DB encryption status: ${(err as Error)?.message ?? String(err)}`);
    }
  };

  useEffect(() => {
    if (!isElectron) return;
    refreshDbEncStatus();
  }, [isElectron]);

  const resetDbEncForm = () => {
    setDbEncCurrent('');
    setDbEncNew('');
    setDbEncConfirm('');
  };

  const handleDbPassphraseSubmit = async () => {
    const bridge = window.fireTools;
    if (!bridge?.setDbPassphrase) return;
    setDbEncMessage(null);

    if (dbEncAction === 'set' || dbEncAction === 'rotate') {
      if (dbEncNew.length < 8) {
        setDbEncMessage({ type: 'error', text: 'Passphrase must be at least 8 characters.' });
        return;
      }
      if (dbEncNew !== dbEncConfirm) {
        setDbEncMessage({ type: 'error', text: 'Passphrases do not match.' });
        return;
      }
    }
    if ((dbEncAction === 'rotate' || dbEncAction === 'remove') && !dbEncCurrent) {
      setDbEncMessage({ type: 'error', text: 'Current passphrase is required.' });
      return;
    }

    setDbEncBusy(true);
    try {
      const result = await bridge.setDbPassphrase({
        action: dbEncAction,
        currentPassphrase: dbEncAction === 'set' ? undefined : dbEncCurrent,
        newPassphrase: dbEncAction === 'remove' ? undefined : dbEncNew,
      });
      if (result.ok) {
        const msg =
          dbEncAction === 'set'
            ? `Database encryption enabled.${result.backupPath ? ` Unencrypted backup saved to: ${result.backupPath}` : ''}`
            : dbEncAction === 'rotate'
              ? 'Passphrase rotated successfully.'
              : 'Database encryption disabled.';
        setDbEncMessage({ type: 'success', text: msg });
        resetDbEncForm();
        await refreshDbEncStatus();
      } else {
        const detail = result.backupPath ? ` Backup: ${result.backupPath}` : '';
        setDbEncMessage({ type: 'error', text: `${result.message}${detail}` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setDbEncMessage({ type: 'error', text: `Unexpected error: ${message}` });
    } finally {
      setDbEncBusy(false);
    }
  };

  // Show temporary message
  const showMessage = (type: 'success' | 'error', text: string) => {
    if (messageTimer.current) clearTimeout(messageTimer.current);
    setMessage({ type, text });
    messageTimer.current = setTimeout(() => {
      setMessage(null);
      messageTimer.current = null;
    }, 3000);
  };
  
  // Open category manager
  const handleOpenCategoryManager = () => {
    // Reload expense data in case it changed
    const data = loadExpenseTrackerData();
    if (data) {
      setExpenseData(data);
    }
    setShowCategoryManager(true);
  };
  
  // Add custom category
  const handleAddCategory = useCallback((category: CustomCategory) => {
    if (!expenseData) return;
    
    const newData = {
      ...expenseData,
      customCategories: [...(expenseData.customCategories || []), category],
    };
    setExpenseData(newData);
    saveExpenseTrackerData(newData);
    showMessage('success', t('settings.messages.categoryAdded', { name: category.name }));
  }, [expenseData]);
  
  // Update custom category
  const handleUpdateCategory = useCallback((category: CustomCategory) => {
    if (!expenseData) return;
    
    const newData = {
      ...expenseData,
      customCategories: (expenseData.customCategories || []).map(c =>
        c.id === category.id ? category : c
      ),
    };
    setExpenseData(newData);
    saveExpenseTrackerData(newData);
    showMessage('success', t('settings.messages.categoryUpdatedWithName', { name: category.name }));
  }, [expenseData]);
  
  // Delete custom category
  const handleDeleteCategory = useCallback((categoryId: string, reassignTo?: string) => {
    if (!expenseData) return;
    try {
      const current = loadExpenseTrackerData() ?? expenseData;
      const category = current.customCategories?.find(item => item.id === categoryId);
      const next = removeExpenseCategory(current, categoryId, reassignTo);
      saveExpenseTrackerData(next);
      setExpenseData(next);
      showMessage('success', t('settings.messages.categoryDeleted', { name: category?.name || t('common.unknown') }));
    } catch (error) {
      logger.error('settings', 'category-delete-failed', 'Category deletion could not be saved.', {
        pii: { error: error instanceof Error ? error.message : String(error) },
      });
      showMessage('error', t('planning.saveFailed'));
    }
  }, [expenseData, t]);
  
  // Update built-in category override
  const handleUpdateBuiltInCategory = useCallback((override: CategoryOverride) => {
    if (!expenseData) return;
    
    const existingOverrides = expenseData.categoryOverrides || [];
    const existingIndex = existingOverrides.findIndex(o => o.id === override.id);
    
    let newOverrides: CategoryOverride[];
    if (existingIndex >= 0) {
      newOverrides = existingOverrides.map((o, i) => 
        i === existingIndex ? { ...o, ...override } : o
      );
    } else {
      newOverrides = [...existingOverrides, override];
    }
    
    const newData = {
      ...expenseData,
      categoryOverrides: newOverrides,
    };
    setExpenseData(newData);
    saveExpenseTrackerData(newData);
    showMessage('success', t('settings.messages.categoryUpdated'));
  }, [expenseData]);
  
  // Get expense count for category
  const getExpenseCountForCategory = useCallback((categoryId: string): number => {
    if (!expenseData) return 0;
    let count = 0;
    for (const yearData of expenseData.years) {
      for (const monthData of yearData.months) {
        count += monthData.expenses.filter(e => e.category === categoryId).length;
      }
    }
    return count;
  }, [expenseData]);

  // Fetch all market data (asset prices + exchange rates)
  const handleFetchMarketData = async () => {
    setIsMarketDataLoading(true);

    // Get all assets with tickers
    const { assets } = loadAssetAllocation();
    const tickers = assets
      ? [...new Set(assets.filter(a => a.ticker && a.ticker.trim()).map(a => a.ticker.trim().toUpperCase()))]
      : [];

    // Fetch asset prices and exchange rates in parallel
    const [prices, ratesResult] = await Promise.all([
      tickers.length > 0 ? fetchAssetPrices(tickers) : Promise.resolve({}),
      fetchExchangeRatesAsMap(),
    ]);

    setMarketDataPrices(prices);
    setMarketDataRates(ratesResult);
    setMarketDataFetchedAt(new Date().toISOString());
    setIsMarketDataLoading(false);

    // Persist live exchange rates to settings if available
    if (!ratesResult.isUsingFallback) {
      const newSettings = {
        ...settings,
        currencySettings: {
          ...settings.currencySettings,
          fallbackRates: ratesResult.rates,
          lastApiUpdate: ratesResult.lastUpdate,
        },
      };
      setSettings(newSettings);
      saveSettings(newSettings);
      onSettingsChange?.(newSettings);
    }
  };

  // Handle settings change
  const handleSettingChange = <K extends keyof UserSettings>(key: K, value: UserSettings[K]) => {
    const newSettings = { ...(IS_DEMO_MODE ? settings : loadSettings()), [key]: value };
    try {
      saveSettings(newSettings);
    } catch (error) {
      logger.error('settings', 'setting-save-failed', 'Could not save the setting.', {
        pii: { setting: String(key), error: error instanceof Error ? error.message : String(error) },
      });
      showMessage('error', t('aiSettings.saveFailed'));
      return;
    }
    setSettings(newSettings);
    onSettingsChange?.(newSettings);
    logAuditEvent('UPDATE_SETTINGS', { setting: String(key) });
    showMessage('success', t('settings.messages.settingsSaved'));
  };

  const llmProvider = resolveLlmProvider(settings.llmCategorization);
  const llmPreset = getLlmProviderPreset(llmProvider);
  const updateLlmConfig = (patch: Partial<LlmCategorizationConfig>) => {
    const current = settings.llmCategorization;
    // A key or model entered for one service must never be sent to another one.
    const providerChanged = patch.provider !== undefined && patch.provider !== llmProvider;
    handleSettingChange('llmCategorization', {
      provider: llmProvider,
      baseUrl: current?.baseUrl ?? '',
      apiKey: providerChanged ? '' : current?.apiKey ?? '',
      model: providerChanged ? '' : current?.model ?? '',
      ...patch,
    });
  };

  // Audit log: newest-first, filtered by action type and date range.
  const filteredAuditEntries = useMemo(() => {
    const fromMs = auditFromDate ? new Date(auditFromDate).getTime() : null;
    // Include the whole "to" day by adding 24h.
    const toMs = auditToDate ? new Date(auditToDate).getTime() + 24 * 60 * 60 * 1000 : null;
    return auditEntries
      .filter(entry => {
        if (auditActionFilter !== 'all' && entry.actionType !== auditActionFilter) return false;
        const ts = new Date(entry.timestamp).getTime();
        if (fromMs !== null && ts < fromMs) return false;
        if (toMs !== null && ts >= toMs) return false;
        return true;
      })
      .slice()
      .reverse();
  }, [auditEntries, auditActionFilter, auditFromDate, auditToDate]);

  const toggleAuditEntry = (id: string) => {
    setExpandedAuditEntries(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleClearAuditLog = () => {
    if (confirm(t('auditLog.clearConfirm'))) {
      clearAuditEntries();
      setExpandedAuditEntries(new Set());
      showMessage('success', t('auditLog.cleared'));
    }
  };

  const handleResetAuditFilters = () => {
    setAuditActionFilter('all');
    setAuditFromDate('');
    setAuditToDate('');
  };

  // Auto-updater helpers
  const updaterSettings: UpdaterSettings = settings.updater ?? DEFAULT_UPDATER_SETTINGS;

  const handleUpdaterChange = (patch: Partial<UpdaterSettings>) => {
    const next: UpdaterSettings = { ...updaterSettings, ...patch };
    if (typeof next.keepBackups === 'number') {
      const floored = Math.floor(next.keepBackups);
      next.keepBackups = Math.min(MAX_KEEP_BACKUPS, Math.max(MIN_KEEP_BACKUPS, Number.isFinite(floored) ? floored : DEFAULT_UPDATER_SETTINGS.keepBackups));
    }
    handleSettingChange('updater', next);
    if (hasUpdaterBridge) {
      persistUpdaterPrefs(next).catch((err) => logger.error('settings', 'updater-prefs-failed', `persistUpdaterPrefs failed: ${(err as Error)?.message ?? String(err)}`));
    }
  };

  const refreshBackupsList = useCallback(async () => {
    if (!hasBackupsBridge) return;
    setUpdaterBusy('list');
    try {
      const list = await listUpdaterBackups();
      setUpdaterBackups(list);
    } catch (err) {
      setUpdaterFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUpdaterBusy('idle');
    }
  }, [hasBackupsBridge]);

  useEffect(() => {
    if (hasBackupsBridge) void refreshBackupsList();
  }, [hasBackupsBridge, refreshBackupsList]);

  const handleManualCheck = async () => {
    if (!hasUpdaterBridge) return;
    setUpdaterBusy('check');
    setUpdaterFeedback(null);
    try {
      const state = await runUpdateCheck();
      if (state.status === 'available') {
        setUpdaterFeedback({ kind: 'success', text: t('settings.updater.feedback.available', { defaultValue: 'Update available: v{{version}}', version: state.info?.version ?? '?' }) });
      } else if (state.status === 'not-available') {
        setUpdaterFeedback({ kind: 'info', text: t('settings.updater.feedback.upToDate', { defaultValue: 'You are on the latest version.' }) });
      } else if (state.status === 'error') {
        setUpdaterFeedback({ kind: 'error', text: state.error ?? 'Update check failed' });
      } else if (state.status === 'disabled-dev') {
        setUpdaterFeedback({ kind: 'info', text: t('settings.updater.feedback.disabledDev', { defaultValue: 'Auto-update is disabled in development builds.' }) });
      } else if (state.status === 'disabled-missing-dep') {
        setUpdaterFeedback({ kind: 'error', text: t('settings.updater.feedback.missingDep', { defaultValue: 'electron-updater is not bundled with this build.' }) });
      }
    } catch (err) {
      setUpdaterFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUpdaterBusy('idle');
    }
  };

  const handleCreateBackup = async () => {
    if (!hasBackupsBridge) return;
    setUpdaterBusy('backup');
    setUpdaterFeedback(null);
    try {
      const rec = await createBackupNow();
      if (rec) {
        setUpdaterFeedback({ kind: 'success', text: t('settings.updater.feedback.backupCreated', { defaultValue: 'Backup created.' }) });
        await refreshBackupsList();
      } else {
        setUpdaterFeedback({ kind: 'error', text: t('settings.updater.feedback.backupFailed', { defaultValue: 'Backup failed.' }) });
      }
    } catch (err) {
      setUpdaterFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUpdaterBusy('idle');
    }
  };

  const handleRestoreBackup = async (backupId: string) => {
    if (!hasBackupsBridge) return;
    const confirmed = window.confirm(t('settings.updater.confirmRestore', { defaultValue: 'Restore this backup? The app will need to be restarted afterwards. A safety snapshot of current data will be taken first.' }));
    if (!confirmed) return;
    setUpdaterBusy('restore');
    setUpdaterFeedback(null);
    try {
      const res = await restoreUpdaterBackup(backupId);
      if (res.ok) {
        setUpdaterFeedback({
          kind: 'success',
          text: t('settings.updater.feedback.restored', {
            defaultValue: 'Restore complete. Please restart the app to apply.',
          }),
        });
        await refreshBackupsList();
      } else {
        setUpdaterFeedback({ kind: 'error', text: res.error ?? 'Restore failed' });
      }
    } catch (err) {
      setUpdaterFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUpdaterBusy('idle');
    }
  };


  // Backend mode change
  const handleBackendModeChange = (mode: BackendSettings['mode']) => {
    const next: BackendSettings = mode === 'custom'
      ? {
          mode: 'custom',
          customUrl: settings.backend?.customUrl ?? backendDraftUrl ?? '',
          ...(settings.backend?.customToken ? { customToken: settings.backend.customToken } : {}),
        }
      : { mode: 'embedded' };
    handleSettingChange('backend', next);
    setBackendTestState({ status: 'idle' });
  };

  // Save custom URL (commit draft)
  const handleSaveBackendUrl = () => {
    const trimmed = backendDraftUrl.trim();
    if (!trimmed) {
      showMessage('error', t('settings.backend.urlRequired'));
      return;
    }
    try {
      new URL(trimmed);
    } catch {
      showMessage('error', t('settings.backend.urlInvalid'));
      return;
    }
    const token = backendDraftToken.trim();
    handleSettingChange('backend', { mode: 'custom', customUrl: trimmed, ...(token ? { customToken: token } : {}) });
  };

  // Test backend connection (uses draft URL when in custom mode, else embedded)
  const handleTestBackend = async () => {
    setBackendTestState({ status: 'testing' });
    let origin: string | null = null;
    let token: string | null = null;
    const mode = settings.backend?.mode ?? 'embedded';
    if (mode === 'custom') {
      const trimmed = backendDraftUrl.trim();
      if (!trimmed) {
        setBackendTestState({ status: 'error', message: t('settings.backend.urlRequired') });
        return;
      }
      try { new URL(trimmed); } catch {
        setBackendTestState({ status: 'error', message: t('settings.backend.urlInvalid') });
        return;
      }
      origin = trimmed;
      token = backendDraftToken.trim() || null;
    } else {
      let url = embeddedBackendUrl;
      if (!url) {
        // Backend might still be starting; ask main one more time before
        // declaring it unavailable to avoid a stale-state false negative.
        try {
          const info = await getEmbeddedBackendInfo();
          if (info?.url) {
            url = info.url;
            setEmbeddedBackendUrl(info.url);
            setEmbeddedBackendError(null);
          } else if (info?.error) {
            setEmbeddedBackendError(info.error);
          }
        } catch {
          // Fall through to the error branch below.
        }
      }
      if (!url) {
        setBackendTestState({ status: 'error', message: embeddedBackendError || t('settings.backend.embeddedUnavailable') });
        return;
      }
      origin = url;
      token = (await getEmbeddedBackendInfo())?.token ?? null;
    }
    try {
      await probeBackend(origin, { token });
      setBackendTestState({ status: 'success', message: t('settings.backend.testSuccess') });
    } catch (err) {
      const msg = err instanceof BackendProbeError && err.reason === 'unauthorized'
        ? t('settings.backend.tokenRejected')
        : err instanceof Error ? err.message : String(err);
      setBackendTestState({ status: 'error', message: `${t('settings.backend.testError')}: ${msg}` });
    }
  };

  // API explorer: send arbitrary request to embedded/custom backend
  const handleApiSelect = (idx: number) => {
    const ep = API_ENDPOINTS[idx];
    if (!ep) return;
    setApiSelectedIndex(idx);
    setApiPath(ep.path);
    setApiMethod(ep.method);
    setApiBody('');
    setApiResponse(null);
    setApiError(null);
  };

  const handleApiSend = async () => {
    setApiBusy(true);
    setApiError(null);
    setApiResponse(null);
    try {
      const trimmedPath = apiPath.trim();
      if (!trimmedPath.startsWith('/')) {
        setApiError(t('settings.advanced.pathMustStartWithSlash'));
        return;
      }
      let bodyPayload: string | undefined;
      if (apiMethod !== 'GET' && apiMethod !== 'DELETE' && apiBody.trim()) {
        try {
          JSON.parse(apiBody);
          bodyPayload = apiBody;
        } catch {
          setApiError(t('settings.advanced.invalidJson'));
          return;
        }
      }
      const started = performance.now();
      const res = await apiFetch(trimmedPath, {
        method: apiMethod,
        headers: bodyPayload ? { 'Content-Type': 'application/json' } : undefined,
        body: bodyPayload,
      });
      const ms = Math.round(performance.now() - started);
      const text = await res.text();
      let pretty = text;
      try {
        pretty = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // not JSON; show as-is
      }
      setApiResponse({ status: res.status, body: pretty, ms });
    } catch (err) {
      setApiError(err instanceof BackendUnavailableError
        ? t('settings.advanced.noBackend')
        : err instanceof Error ? err.message : String(err));
    } finally {
      setApiBusy(false);
    }
  };

  // Handle fallback rate change
  const handleFallbackRateChange = (currency: SupportedCurrency, rate: number) => {
    if (rate <= 0) {
      showMessage('error', t('settings.messages.ratePositive'));
      return;
    }
    
    const newSettings = {
      ...settings,
      currencySettings: {
        ...settings.currencySettings,
        fallbackRates: {
          ...settings.currencySettings.fallbackRates,
          [currency]: rate,
        },
      },
    };
    setSettings(newSettings);
    saveSettings(newSettings);
    onSettingsChange?.(newSettings);
    showMessage('success', t('settings.messages.rateUpdated', { currency }));
  };

  // Handle rate text input change (while typing)
  const handleRateTextChange = (currency: SupportedCurrency, textValue: string) => {
    setRateTextValues(prev => ({ ...prev, [currency]: textValue }));
  };

  // Handle rate text input blur (commit change)
  const handleRateTextBlur = (currency: SupportedCurrency) => {
    const textValue = rateTextValues[currency] || '';
    
    // Use shared validation function with decimal separator support
    const result = validateNumberInput(textValue, {
      min: 0.0001,
      allowNegative: false,
      allowDecimals: true,
      required: true,
      decimalSeparator: settings.decimalSeparator,
    });
    
    if (!result.isValid || result.parsedValue === undefined || result.parsedValue <= 0) {
      // Reset to current value on invalid input
      const currentRate = settings.currencySettings.fallbackRates[currency] ?? DEFAULT_FALLBACK_RATES[currency];
      setRateTextValues(prev => ({ 
        ...prev, 
        [currency]: formatWithSeparator(currentRate, settings.decimalSeparator) 
      }));
      showMessage('error', result.errorMessage || t('settings.messages.ratePositive'));
      return;
    }
    
    handleFallbackRateChange(currency, result.parsedValue);
  };

  // Reset fallback rates to defaults
  const handleResetFallbackRates = () => {
    const newSettings = {
      ...settings,
      currencySettings: {
        ...settings.currencySettings,
        fallbackRates: { ...DEFAULT_FALLBACK_RATES },
      },
    };
    setSettings(newSettings);
    saveSettings(newSettings);
    onSettingsChange?.(newSettings);
    showMessage('success', t('settings.messages.fallbackRatesReset'));
  };

  // Export all data as a single JSON file
  const handleExportAllJSON = () => {
    try {
      const fireInputs = loadFireCalculatorInputs();
      const { assets, assetClassTargets } = loadAssetAllocation();
      const expenseData = loadExpenseTrackerData();
      const netWorthData = loadNetWorthTrackerData();
      
      const exportData = exportAllDataAsJSON(
        fireInputs,
        assets,
        assetClassTargets,
        expenseData,
        netWorthData,
        settings.currencySettings.defaultCurrency
      );
      
      const jsonString = serializeAllDataExport(exportData);
      downloadFile(jsonString, `fire-tools-all-data-${getDateString()}.json`, 'application/json');
      
      showMessage('success', t('settings.messages.allDataExportedJson'));
    } catch (error) {
      showMessage('error', t('settings.messages.exportFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
    }
  };

  // Export all data as separate CSV/JSON files (legacy behavior)
  const handleExportAll = () => {
    try {
      // Export FIRE Calculator data
      const fireInputs = loadFireCalculatorInputs() || DEFAULT_INPUTS;
      const fireCSV = exportFireCalculatorToCSV(fireInputs);
      downloadFile(fireCSV, `fire-calculator-data-${getDateString()}.csv`, 'text/csv');

      // Export Asset Allocation data
      const { assets, assetClassTargets } = loadAssetAllocation();
      if (assets && assetClassTargets) {
        const assetCSV = exportAssetAllocationToCSV(assets, assetClassTargets);
        downloadFile(assetCSV, `asset-allocation-data-${getDateString()}.csv`, 'text/csv');
      }

      // Export Cashflow Tracker data
      const expenseData = loadExpenseTrackerData();
      if (expenseData) {
        const expenseCSV = exportExpenseTrackerToCSV(expenseData);
        downloadFile(expenseCSV, `cashflow-tracker-data-${getDateString()}.csv`, 'text/csv');
      }

      // Export Net Worth Tracker data
      const netWorthData = loadNetWorthTrackerData();
      if (netWorthData) {
        const netWorthJSON = exportNetWorthTrackerToJSON(netWorthData);
        downloadFile(netWorthJSON, `net-worth-tracker-data-${getDateString()}.json`, 'application/json');
      }

      showMessage('success', t('settings.messages.dataExportedSeparate'));
    } catch (error) {
      showMessage('error', t('settings.messages.exportFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
    }
  };

  // Import all data from a JSON file
  const handleImportAllJSON = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const json = e.target?.result as string;
        const imported = importAllDataFromJSON(
          json,
          settings.currencySettings.defaultCurrency,
          settings.currencySettings.fallbackRates
        );
        if (imported.expenseTracker) {
          const current = loadExpenseTrackerData();
          if (imported.expenseTracker.planning === undefined && current?.planning && !window.confirm(t('planning.legacyImport'))) return;
          imported.expenseTracker = prepareExpenseTrackerRestore(imported.expenseTracker, current);
        }
        
        // Save all imported data
        if (imported.fireCalculator) {
          saveFireCalculatorInputs(imported.fireCalculator);
        }
        if (imported.assetAllocation.assets && imported.assetAllocation.assetClassTargets) {
          saveAssetAllocation(imported.assetAllocation.assets, imported.assetAllocation.assetClassTargets);
        }
        if (imported.expenseTracker) {
          saveExpenseTrackerData(imported.expenseTracker);
        }
        if (imported.netWorthTracker) {
          saveNetWorthTrackerData(imported.netWorthTracker);
        }
        
        showMessage('success', t('settings.messages.allDataImported'));
      } catch (error) {
        showMessage('error', t('settings.messages.importFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
      }
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  const handleDownloadWorkbookTemplate = async () => {
    try {
      await downloadWorkbookTemplateFile();
      showMessage('success', t('workbookImport.templateDownloaded'));
    } catch (error) {
      logger.error('settings', 'template-failed', 'spreadsheet template could not be created', {
        pii: { error: error instanceof Error ? error.message : String(error) },
      });
      showMessage('error', t('workbookImport.errors.templateFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
    }
  };

  const getExpenseWorkbookData = useCallback(() => loadExpenseTrackerData(), []);
  // Saved data that cannot be read must not be replaced by an import.
  const expenseStoreUnreadable = () => !loadExpenseTrackerData() && hasStoredExpenseTrackerData();
  const openExpenseWorkbookImport = () => {
    if (expenseStoreUnreadable()) {
      showMessage('error', t('workbookImport.unreadableCashflow'));
      return;
    }
    setIsExpenseWorkbookOpen(true);
  };
  const applyExpenseWorkbook = useCallback((next: ExpenseTrackerData) => {
    try {
      if (!loadExpenseTrackerData() && hasStoredExpenseTrackerData()) throw new Error('Saved expense data is unreadable');
      saveExpenseTrackerData(next);
      // Category editors on this page save from this state; keep it current.
      setExpenseData(next);
      return true;
    } catch (error) {
      logger.error('settings', 'expense-workbook-save-failed', 'expenses workbook could not be saved', {
        pii: { error: error instanceof Error ? error.message : String(error) },
      });
      return false;
    }
  }, []);

  const getNetWorthForOperations = useCallback(() => loadNetWorthTrackerData(), []);
  const openOperationsImport = () => {
    if (!loadNetWorthTrackerData() && hasStoredNetWorthTrackerData()) {
      showMessage('error', t('workbookImport.unreadableNetWorth'));
      return;
    }
    setIsOperationsImportOpen(true);
  };
  const applyOperationsImport = useCallback((next: NetWorthTrackerData) => {
    try {
      if (!loadNetWorthTrackerData() && hasStoredNetWorthTrackerData()) throw new Error('Saved net worth data is unreadable');
      saveNetWorthTrackerData(next);
      return true;
    } catch (error) {
      logger.error('settings', 'operations-save-failed', 'imported operations could not be saved', {
        pii: { error: error instanceof Error ? error.message : String(error) },
      });
      return false;
    }
  }, []);
  const handleDownloadOperationsTemplate = async () => {
    try {
      await downloadOperationsTemplateFile();
      showMessage('success', t('workbookImport.templateDownloaded'));
    } catch (error) {
      logger.error('settings', 'template-failed', 'operations template could not be created', {
        pii: { error: error instanceof Error ? error.message : String(error) },
      });
      showMessage('error', t('workbookImport.errors.templateFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
    }
  };

  const handleDownloadExpenseTemplate = async () => {
    try {
      await downloadExpenseTemplateFile(new Date().getFullYear(), loadExpenseTrackerData());
      showMessage('success', t('workbookImport.templateDownloaded'));
    } catch (error) {
      logger.error('settings', 'template-failed', 'expenses template could not be created', {
        pii: { error: error instanceof Error ? error.message : String(error) },
      });
      showMessage('error', t('workbookImport.errors.templateFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
    }
  };

  // Helper to download file
  const downloadFile = (content: string, filename: string, mimeType: string) => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  // Helper to get date string for filenames
  const getDateString = () => new Date().toISOString().split('T')[0];

  // Import FIRE Calculator data
  const handleImportFire = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const csv = e.target?.result as string;
        const imported = importFireCalculatorFromCSV(csv);
        saveFireCalculatorInputs(imported);
        showMessage('success', t('settings.messages.fireImported'));
      } catch (error) {
        showMessage('error', t('settings.messages.importFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
      }
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  // Import Asset Allocation data
  const handleImportAssets = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const csv = e.target?.result as string;
        const imported = importAssetAllocationFromCSV(csv);
        saveAssetAllocation(imported.assets, imported.assetClassTargets);
        showMessage('success', t('settings.messages.assetAllocationImported'));
      } catch (error) {
        showMessage('error', t('settings.messages.importFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
      }
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  // Import Cashflow Tracker data
  const handleImportCashflow = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const csv = e.target?.result as string;
        const imported = importExpenseTrackerFromCSV(csv);
        const current = loadExpenseTrackerData();
        if (imported.planning === undefined && current?.planning && !window.confirm(t('planning.legacyImport'))) return;
        const next = prepareExpenseTrackerRestore(imported, current);
        saveExpenseTrackerData(next);
        setExpenseData(next);
        showMessage('success', t('settings.messages.cashflowImported'));
      } catch (error) {
        showMessage('error', t('settings.messages.importFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
      }
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  // Import Net Worth Tracker data
  const handleImportNetWorth = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const json = e.target?.result as string;
        const imported = importNetWorthTrackerFromJSON(json);
        saveNetWorthTrackerData(imported);
        showMessage('success', t('settings.messages.netWorthImported'));
      } catch (error) {
        showMessage('error', t('settings.messages.importFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
      }
    };
    reader.readAsText(file);
    event.target.value = '';
  };

  // Reset all data
  const handleResetAll = async () => {
    if (IS_DEMO_MODE) return;
    if (confirm(t('settings.confirm.resetAll'))) {
      try {
        await clearReceiptOriginals();
        clearAllData();
        showMessage('success', t('settings.messages.allDataReset'));
      } catch (error) {
        logger.error('settings', 'reset-failed', 'Data reset could not be completed.', { pii: { error: String(error) } });
        showMessage('error', t('receiptImport.resetFailed'));
      }
    }
  };

  // Load demo data
  const handleLoadDemoData = () => {
    if (confirm(t('settings.confirm.loadDemo'))) {
      try {
        // First, reset default currency to EUR and fallback rates BEFORE loading demo data
        // This ensures all demo data is loaded with EUR as the default currency
        const newSettings = {
          ...settings,
          currencySettings: {
            ...settings.currencySettings,
            defaultCurrency: 'EUR' as SupportedCurrency,
            fallbackRates: { ...DEFAULT_FALLBACK_RATES },
          },
        };
        setSettings(newSettings);
        saveSettings(newSettings);
        onSettingsChange?.(newSettings);
        
        // Load demo FIRE Calculator data
        saveFireCalculatorInputs(DEFAULT_INPUTS);
        
        // Load demo Asset Allocation data
        const { assets, assetClassTargets } = getDemoAssetAllocationData();
        saveAssetAllocation(assets, assetClassTargets);
        
        // Load demo Cashflow Tracker data with full year of randomized data
        const cashflowData = generateDemoExpenseData();
        saveExpenseTrackerData(cashflowData);
        
        // Load demo Net Worth Tracker data
        const netWorthData = getDemoNetWorthData();
        saveNetWorthTrackerData(netWorthData);
        
        showMessage('success', t('settings.messages.demoLoaded'));
      } catch (error) {
        showMessage('error', t('settings.messages.demoLoadFailed', { message: error instanceof Error ? error.message : t('common.unknownError') }));
      }
    }
  };

  // Handle notification preference change
  const handleNotificationPrefChange = <K extends keyof NotificationPreferences>(
    key: K,
    value: NotificationPreferences[K]
  ) => {
    const newPrefs = { ...notificationPrefs, [key]: value };
    setNotificationPrefs(newPrefs);
    updateNotificationPreferences({ [key]: value });
    showMessage('success', t('settings.messages.notificationPreferencesSaved'));

    // When the user opts in to native OS notifications, prompt the browser
    // for permission so the very next notification can actually fire. In
    // Electron this is a no-op (permission is granted by the OS).
    if (key === 'enableNativeNotifications' && value === true) {
      void ensureNativeNotificationPermission();
    }
  };

  // Clear all notifications
  const handleClearNotifications = () => {
    if (confirm(t('settings.confirm.clearNotifications'))) {
      clearNotifications();
      showMessage('success', t('settings.messages.notificationsCleared'));
    }
  };

  // Trigger test notifications
  const handleTriggerTestNotifications = async () => {
    // If the user has native notifications enabled but hasn't granted
    // browser permission yet, request it now so the test actually fires
    // a visible OS toast (Electron grants this implicitly).
    if (notificationPrefs.enableNativeNotifications) {
      await ensureNativeNotificationPermission();
    }

    const testNotifications = generateDemoTourNotifications();
    testNotifications.forEach(notification => {
      addNotification(notification);
    });

    // Additionally fire one explicit native-only ping so the user can
    // confirm the OS-level path works even if they have in-app disabled.
    if (notificationPrefs.enableNativeNotifications) {
      void showNativeNotification({
        title: t('settings.testNotificationNativeTitle'),
        message: t('settings.testNotificationNativeBody'),
        priority: 'MEDIUM',
      });
    }

    showMessage('success', t('settings.messages.testNotificationsCreated', { count: testNotifications.length }));
  };

  if (isLoading) {
    return <main className="settings-page loading" id="main-content" role="status">{t('settings.loadingSettings')}</main>;
  }

  return (
    <main className="page settings-page" id="main-content" tabIndex={-1}>
      <PageHeader title={t('settings.title')} />
      <div className="settings-search" role="search">
        <label htmlFor="settings-search-input" className="visually-hidden">{t('settings.search.label')}</label>
        <div className="settings-search__control">
          <MaterialIcon name="search" className="settings-search__icon" />
          <input
            ref={searchInputRef}
            id="settings-search-input"
            className="input settings-search__input"
            type="search"
            value={searchQuery}
            placeholder={t('settings.search.placeholder')}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => handleSearchChange(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {searchQuery !== '' && (
            <button
              type="button"
              className="btn btn--ghost btn--icon settings-search__clear"
              aria-label={t('settings.search.clear')}
              title={t('settings.search.clear')}
              onClick={clearSearch}
            >
              <MaterialIcon name="close" size="small" />
            </button>
          )}
        </div>
      </div>
      <p className="visually-hidden" role="status" aria-live="polite">
        {searchMatchCount === null
          ? ''
          : searchMatchCount === 0
            ? t('settings.search.noResults', { query: searchQuery.trim() })
            : t('settings.search.results', { count: searchMatchCount })}
      </p>
      <div ref={settingsContainerRef} className={`settings-container${isSearching ? ' is-searching' : ''}`}>

        {message && (
          <div className={`settings-message ${message.type}`} role={message.type === 'error' ? 'alert' : 'status'}>
            {message.text}
          </div>
        )}

        {searchMatchCount === 0 && (
          <div className="settings-search-empty">
            <MaterialIcon name="search_off" />
            <p className="settings-search-empty__title">{t('settings.search.noResults', { query: searchQuery.trim() })}</p>
            <p className="setting-help">{t('settings.search.noResultsHelp')}</p>
            <button type="button" className="btn btn--secondary" onClick={clearSearch}>
              {t('settings.search.clear')}
            </button>
          </div>
        )}

        <section className="settings-section ai-features-settings" aria-labelledby="ai-features-heading" data-settings-section="aiFeatures" hidden={isSectionHidden('aiFeatures')}>
          <h2 id="ai-features-heading"><MaterialIcon name="auto_awesome" /> {t('aiSettings.heading')}</h2>
          <p id="ai-features-help" className="setting-help">{t('aiSettings.help')}</p>
          <div className="toggle-group" role="group" aria-labelledby="ai-features-heading" aria-describedby="ai-features-help">
            <button
              type="button"
              className={`toggle-btn ${!settings.aiFeaturesEnabled ? 'active' : ''}`}
              aria-pressed={!settings.aiFeaturesEnabled}
              disabled={IS_DEMO_MODE}
              onClick={() => handleSettingChange('aiFeaturesEnabled', false)}
            >
              {t('aiSettings.disableAll')}
            </button>
            <button
              type="button"
              className={`toggle-btn ${settings.aiFeaturesEnabled ? 'active' : ''}`}
              aria-pressed={settings.aiFeaturesEnabled}
              disabled={IS_DEMO_MODE}
              onClick={() => handleSettingChange('aiFeaturesEnabled', true)}
            >
              {t('aiSettings.enableAll')}
            </button>
          </div>
          {IS_DEMO_MODE && <p className="setting-help">{t('demo.disabledAction')}</p>}
          <details className="ai-model-settings" open={!isSectionCollapsed('aiConfiguration')}>
            <summary
              onClick={(event) => {
                // Keep the disclosure state in React so search can open it and restore it.
                event.preventDefault();
                toggleSection('aiConfiguration');
              }}
            >
              {t('aiSettings.configuration')}
            </summary>
            <div className="setting-item">
              <h3>{t('settings.aiCategorizationOptional')}</h3>
              <p className="setting-help">{t('settings.aiCategorizationHelp')}</p>
              <div className="form-group">
                <label htmlFor="llmProvider">{t('aiSettings.provider')}</label>
                <select
                  id="llmProvider"
                  disabled={IS_DEMO_MODE}
                  value={llmProvider}
                  aria-describedby="llmProviderHelp llmProviderNote"
                  onChange={(e) => {
                    const provider = e.target.value as LlmProvider;
                    const preset = getLlmProviderPreset(provider);
                    updateLlmConfig({ provider, ...(preset.baseUrl ? { baseUrl: preset.baseUrl } : {}) });
                  }}
                >
                  {LLM_PROVIDER_PRESETS.map(preset => (
                    <option key={preset.id} value={preset.id}>{t(`aiSettings.providers.${preset.id}`)}</option>
                  ))}
                </select>
                <span id="llmProviderHelp" className="setting-help">{t('aiSettings.providerHelp')}</span>
                <span id="llmProviderNote" className="setting-help">{t(`aiSettings.providerNotes.${llmProvider}`)}</span>
              </div>
              <div className="form-group">
                <label htmlFor="llmBaseUrl">{t('settings.baseUrl')}</label>
                <input
                  id="llmBaseUrl"
                  type="url"
                  disabled={IS_DEMO_MODE}
                  placeholder={llmPreset.baseUrl || t('settings.placeholders.llmBaseUrl')}
                  value={settings.llmCategorization?.baseUrl ?? ''}
                  onChange={(e) => updateLlmConfig({ baseUrl: e.target.value })}
                />
              </div>
              <div className="form-group">
                <label htmlFor="llmApiKey">{t('settings.apiKey')}</label>
                <input
                  id="llmApiKey"
                  type="password"
                  autoComplete="off"
                  disabled={IS_DEMO_MODE}
                  required={llmPreset.apiKeyRequired}
                  aria-describedby="llmApiKeyHelp"
                  placeholder={t('settings.placeholders.apiKey')}
                  value={settings.llmCategorization?.apiKey ?? ''}
                  onChange={(e) => updateLlmConfig({ apiKey: e.target.value })}
                />
                <span id="llmApiKeyHelp" className="setting-help">
                  {llmPreset.apiKeyRequired ? t('aiSettings.apiKeyRequired') : t('settings.localModelKeyHelp')}
                </span>
              </div>
              <div className="form-group">
                <label htmlFor="llmModel">{t('settings.model')}</label>
                <input
                  id="llmModel"
                  type="text"
                  disabled={IS_DEMO_MODE}
                  placeholder={llmPreset.modelPlaceholder}
                  value={settings.llmCategorization?.model ?? ''}
                  onChange={(e) => updateLlmConfig({ model: e.target.value })}
                />
              </div>
              <span className="setting-help">{t('settings.aiCategorizationStoredHelp')}</span>
            </div>
          </details>
        </section>

        {/* Language Settings */}
        <section className="settings-section collapsible-section" data-settings-section="language" hidden={isSectionHidden('language')}>
          <button
            className="collapsible-header"
            onClick={() => toggleSection('language')}
            aria-expanded={!isSectionCollapsed('language')}
            aria-controls="language-content"
          >
            <h2><MaterialIcon name="language" /> {t('settings.language')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('language')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('language') && (
            <div id="language-content" className="collapsible-content">
              <LanguageSelector />
            </div>
          )}
        </section>

        {/* Account Settings */}
        <section className="settings-section collapsible-section" data-settings-section="account" hidden={isSectionHidden('account')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('account')}
            aria-expanded={!isSectionCollapsed('account')}
            aria-controls="account-content"
          >
            <h2><MaterialIcon name="person" /> {t('settings.sections.account')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('account')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('account') && (
            <div id="account-content" className="collapsible-content">
              <div className="setting-item account-name-setting">
                <div className="label-with-tooltip">
                  <label htmlFor="accountName">{t('settings.accountName')}</label>
                  <Tooltip content={t('settings.tooltips.accountName')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <input
                  id="accountName"
                  type="text"
                  value={settings.accountName}
                  onChange={(e) => handleSettingChange('accountName', e.target.value)}
                  maxLength={100}
                  placeholder={t('settings.placeholders.myPortfolio')}
                  className="account-name-input"
                />
                <span className="setting-help">{t('settings.accountNameHelp')}</span>
              </div>
            </div>
          )}
        </section>

        {/* FIRE Calculation Settings */}
        <section className="settings-section collapsible-section" data-settings-section="fire" hidden={isSectionHidden('fire')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('fire')}
            aria-expanded={!isSectionCollapsed('fire')}
            aria-controls="fire-content"
          >
            <h2><MaterialIcon name="local_fire_department" /> {t('settings.sections.fire')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('fire')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('fire') && (
            <div id="fire-content" className="collapsible-content">
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label>{t('settings.fireAssetClassesIncluded')}</label>
                  <Tooltip content={t('settings.tooltips.fireAssetClasses')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <span className="setting-help">{t('settings.fireAssetClassesHelp')}</span>
                <div className="fire-asset-class-grid">
                  {(Object.keys(settings.fireAssetClassInclusion) as AssetClass[]).map(ac => (
                    <label key={ac} className="toggle-switch-label fire-asset-checkbox">
                      <input
                        type="checkbox"
                        checked={settings.fireAssetClassInclusion[ac]}
                        onChange={(e) => {
                          const newInclusion = {
                            ...settings.fireAssetClassInclusion,
                            [ac]: e.target.checked,
                          };
                          handleSettingChange('fireAssetClassInclusion', newInclusion);
                        }}
                      />
                      <span className="toggle-switch"></span>
                      <span>{formatAssetName(ac)}</span>
                    </label>
                  ))}
                </div>
                <button
                  className="secondary-btn btn-small"
                  onClick={() => handleSettingChange('fireAssetClassInclusion', DEFAULT_FIRE_ASSET_CLASS_INCLUSION)}
                  style={{ marginTop: '0.5rem' }}
                >
                  {t('common.resetToDefaults')}
                </button>
              </div>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label className="toggle-switch-label">
                    <input
                      type="checkbox"
                      checked={settings.includePrimaryResidenceInFIRE ?? true}
                      onChange={(e) => handleSettingChange('includePrimaryResidenceInFIRE', e.target.checked)}
                    />
                    <span className="toggle-switch"></span>
                    <span>{t('settings.includePrimaryResidence')}</span>
                  </label>
                  <Tooltip content={t('settings.tooltips.primaryResidence')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <span className="setting-help">{t('settings.primaryResidenceHelp')}</span>
              </div>
            </div>
          )}
        </section>

        {/* Display Settings */}
        <section className="settings-section collapsible-section" data-settings-section="display" hidden={isSectionHidden('display')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('display')}
            aria-expanded={!isSectionCollapsed('display')}
            aria-controls="display-content"
          >
            <h2><MaterialIcon name="palette" /> {t('settings.sections.display')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('display')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('display') && (
            <div id="display-content" className="collapsible-content">
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="defaultCurrency">{t('settings.defaultCurrency')}</label>
                  <Tooltip content={t('settings.tooltips.defaultCurrency')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <SearchableSelect
                  options={SUPPORTED_CURRENCIES.map(c => ({
                    id: c.code,
                    label: `${c.symbol} ${c.name} (${c.code})`,
                  }))}
                  value={settings.currencySettings.defaultCurrency}
                  searchThreshold={settings.searchThreshold ?? 8}
                  onChange={(val) => {
                    const newCurrency = val as SupportedCurrency;
                    const oldCurrency = settings.currencySettings.defaultCurrency;
                    
                    if (newCurrency === oldCurrency) {
                      return;
                    }
                    
                    // Get current fallback rates before recalculation
                    const currentRates = settings.currencySettings.fallbackRates;
                    
                    // Convert all asset values to the new currency BEFORE recalculating rates
                    const { assets, assetClassTargets } = loadAssetAllocation();
                    if (assets && assetClassTargets) {
                      const convertedAssets = convertAssetsToNewCurrency(assets, oldCurrency, newCurrency, currentRates);
                      saveAssetAllocation(convertedAssets, assetClassTargets);
                    }
                    
                    // Convert Net Worth Tracker data
                    const netWorthData = loadNetWorthTrackerData();
                    if (netWorthData) {
                      const convertedNetWorth = convertNetWorthDataToNewCurrency(netWorthData, oldCurrency, newCurrency, currentRates);
                      saveNetWorthTrackerData(convertedNetWorth);
                    }
                    
                    // Convert Expense Tracker data
                    const expenseData = loadExpenseTrackerData();
                    if (expenseData) {
                      const convertedExpense = convertExpenseDataToNewCurrency(expenseData, oldCurrency, newCurrency, currentRates);
                      saveExpenseTrackerData(convertedExpense);
                    }
                    
                    // Convert FIRE Calculator inputs
                    const fireInputs = loadFireCalculatorInputs();
                    if (fireInputs) {
                      const convertedFireInputs = convertFireCalculatorInputsToNewCurrency(fireInputs, oldCurrency, newCurrency, currentRates);
                      saveFireCalculatorInputs(convertedFireInputs);
                    }
                    
                    // Recalculate fallback rates relative to the new default currency
                    const newFallbackRates = recalculateFallbackRates(
                      currentRates,
                      oldCurrency,
                      newCurrency
                    );
                    
                    const newSettings = {
                      ...settings,
                      currencySettings: {
                        ...settings.currencySettings,
                        defaultCurrency: newCurrency,
                        fallbackRates: newFallbackRates,
                      },
                    };
                    setSettings(newSettings);
                    saveSettings(newSettings);
                    onSettingsChange?.(newSettings);
                    showMessage('success', t('settings.messages.defaultCurrencyChanged', { currency: newCurrency }));
                  }}
                  ariaLabel={t('settings.defaultCurrency')}
                />
                <span className="setting-help">{t('settings.defaultCurrencyHelp')}</span>
              </div>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label>{t('settings.decimalSeparator')}</label>
                  <Tooltip content={t('settings.tooltips.decimalSeparator')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${settings.decimalSeparator === '.' ? 'active' : ''}`}
                    onClick={() => handleSettingChange('decimalSeparator', '.')}
                  >
                    {t('settings.pointFormat')}
                  </button>
                  <button
                    className={`toggle-btn ${settings.decimalSeparator === ',' ? 'active' : ''}`}
                    onClick={() => handleSettingChange('decimalSeparator', ',')}
                  >
                    {t('settings.commaFormat')}
                  </button>
                </div>
              </div>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="decimalPlaces">{t('settings.decimalPlaces')}</label>
                  <Tooltip content={t('settings.tooltips.decimalPlaces')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <select
                  id="decimalPlaces"
                  value={settings.decimalPlaces ?? 2}
                  onChange={(e) => handleSettingChange('decimalPlaces', parseInt(e.target.value, 10))}
                >
                  <option value={0}>{t('settings.decimalPlaceOptions.zero')}</option>
                  <option value={1}>{t('settings.decimalPlaceOptions.one')}</option>
                  <option value={2}>{t('settings.decimalPlaceOptions.two')}</option>
                  <option value={3}>{t('settings.decimalPlaceOptions.three')}</option>
                  <option value={4}>{t('settings.decimalPlaceOptions.four')}</option>
                </select>
                <span className="setting-help">{t('settings.decimalPlacesHelp')}</span>
              </div>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="dateFormat">{t('settings.dateFormat')}</label>
                  <Tooltip content={t('settings.tooltips.dateFormat')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <select
                  id="dateFormat"
                  value={settings.dateFormat ?? 'DD/MM/YYYY'}
                  onChange={(e) => handleSettingChange('dateFormat', e.target.value as 'DD/MM/YYYY' | 'MM/DD/YYYY' | 'YYYY-MM-DD')}
                >
                  <option value="DD/MM/YYYY">{t('settings.dateFormatOptions.dmy')}</option>
                  <option value="MM/DD/YYYY">{t('settings.dateFormatOptions.mdy')}</option>
                  <option value="YYYY-MM-DD">{t('settings.dateFormatOptions.iso')}</option>
                </select>
                <span className="setting-help">{t('settings.dateFormatHelp')}</span>
              </div>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="searchThreshold">{t('settings.searchThreshold')}</label>
                  <Tooltip content={t('settings.tooltips.searchThreshold')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <select
                  id="searchThreshold"
                  value={settings.searchThreshold ?? 8}
                  onChange={(e) => handleSettingChange('searchThreshold', parseInt(e.target.value, 10))}
                >
                  <option value={0}>{t('settings.searchThresholdOptions.always')}</option>
                  <option value={4}>{t('settings.searchThresholdOptions.four')}</option>
                  <option value={6}>{t('settings.searchThresholdOptions.six')}</option>
                  <option value={8}>{t('settings.searchThresholdOptions.eight')}</option>
                  <option value={10}>{t('settings.searchThresholdOptions.ten')}</option>
                  <option value={15}>{t('settings.searchThresholdOptions.fifteen')}</option>
                  <option value={999}>{t('settings.searchThresholdOptions.never')}</option>
                </select>
                <span className="setting-help">{t('settings.searchThresholdHelp')}</span>
              </div>
            </div>
          )}
        </section>

        {/* Privacy & Region Settings */}
        <section className="settings-section collapsible-section" data-settings-section="privacy" hidden={isSectionHidden('privacy')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('privacy')}
            aria-expanded={!isSectionCollapsed('privacy')}
            aria-controls="privacy-content"
          >
            <h2><MaterialIcon name="privacy_tip" /> {t('settings.sections.privacy')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('privacy')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('privacy') && (
            <div id="privacy-content" className="collapsible-content">
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="privacyMode">{t('settings.privacyMode')}</label>
                  <Tooltip content={t('settings.tooltips.privacyMode')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${!settings.privacyMode ? 'active' : ''}`}
                    onClick={() => handleSettingChange('privacyMode', false)}
                  >
                    <MaterialIcon name="visibility" size="small" /> {t('common.showValues')}
                  </button>
                  <button
                    className={`toggle-btn ${settings.privacyMode ? 'active' : ''}`}
                    onClick={() => handleSettingChange('privacyMode', true)}
                  >
                    <MaterialIcon name="visibility_off" size="small" /> {t('common.hideValues')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.privacyModeHelp')}</span>
              </div>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="loggingPiiEnabled">{t('settings.loggingPii')}</label>
                  <Tooltip content={t('settings.tooltips.loggingPii')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${!settings.loggingPiiEnabled ? 'active' : ''}`}
                    onClick={() => handleSettingChange('loggingPiiEnabled', false)}
                  >
                    <MaterialIcon name="lock" size="small" /> {t('settings.loggingPiiOff')}
                  </button>
                  <button
                    className={`toggle-btn ${settings.loggingPiiEnabled ? 'active' : ''}`}
                    onClick={() => {
                      handleSettingChange('loggingPiiEnabled', true);
                      logger.userAction('settings', 'logging-pii-enabled', 'user enabled PII logging');
                    }}
                  >
                    <MaterialIcon name="lock_open" size="small" /> {t('settings.loggingPiiOn')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.loggingPiiHelp')}</span>
                {settings.loggingPiiEnabled && (
                  <span className="setting-help" style={{ color: 'var(--color-error, #d32f2f)', fontWeight: 600 }}>
                    <MaterialIcon name="warning" size="small" /> {t('settings.loggingPiiWarning')}
                  </span>
                )}
                <div style={{ marginTop: '0.5rem' }}>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      downloadLogs();
                      logger.userAction('settings', 'export-logs', 'user exported diagnostic logs');
                    }}
                  >
                    <MaterialIcon name="download" size="small" /> {t('settings.exportLogs')}
                  </button>
                </div>
                <div style={{ marginTop: '1rem' }}>
                  <div className="label-with-tooltip">
                    <label htmlFor="maxLogFileSizeMb">{t('settings.maxLogFileSize')}</label>
                    <Tooltip content={t('settings.tooltips.maxLogFileSize')}>
                      <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                    </Tooltip>
                  </div>
                  <input
                    id="maxLogFileSizeMb"
                    type="number"
                    min={1}
                    max={500}
                    step={1}
                    value={settings.maxLogFileSizeMb ?? 50}
                    onChange={(e) => {
                      const raw = Number(e.target.value);
                      if (!Number.isFinite(raw)) return;
                      const clamped = Math.max(1, Math.min(500, Math.floor(raw)));
                      handleSettingChange('maxLogFileSizeMb', clamped);
                      const bridge = (globalThis as { fireTools?: { logs?: { setMaxMb?: (n: number) => unknown } } }).fireTools;
                      try { void bridge?.logs?.setMaxMb?.(clamped); } catch { /* no-op */ }
                    }}
                    style={{ maxWidth: '8rem' }}
                  />
                  <span className="setting-help">{t('settings.maxLogFileSizeHelp')}</span>
                </div>
              </div>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="country">{t('settings.country')}</label>
                  <Tooltip content={t('settings.tooltips.country')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <SearchableSelect
                  options={[
                    { id: '', label: t('settings.selectCountryOptional') },
                    ...ALL_COUNTRIES.map(c => ({
                      id: c.code,
                      label: `${c.flag} ${c.name}`,
                    }))
                  ]}
                  value={settings.country || ''}
                  onChange={(val) => handleSettingChange('country', val || undefined)}
                  searchThreshold={settings.searchThreshold ?? 8}
                  ariaLabel={t('settings.country')}
                />
                {(() => {
                  const isEU = settings.country && isEUCountry(settings.country);
                  if (isEU) {
                    return (
                      <span className="setting-help eu-notice">
                        <MaterialIcon name="info" size="small" /> {t('settings.euResidentNotice')}
                      </span>
                    );
                  } else if (settings.country) {
                    return (
                      <span className="setting-help">{t('settings.countrySetTo', { country: ALL_COUNTRIES.find(c => c.code === settings.country)?.name })}</span>
                    );
                  }
                  return null;
                })()}
              </div>
            </div>
          )}
        </section>

        <DeviceConnectionSection
          collapsed={isSectionCollapsed('deviceConnection')}
          onToggle={() => toggleSection('deviceConnection')}
          hidden={isSectionHidden('deviceConnection')}
          sectionKey="deviceConnection"
        />

        {/* Backend: a device client always uses the desktop that served it. */}
        <section className="settings-section collapsible-section" data-settings-section="backend" hidden={isSectionHidden('backend') || isDeviceClient()}>
          <button
            className="collapsible-header"
            onClick={() => toggleSection('backend')}
            aria-expanded={!isSectionCollapsed('backend')}
            aria-controls="backend-content"
          >
            <h2><MaterialIcon name="dns" /> {t('settings.sections.backend')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('backend')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('backend') && (
            <div id="backend-content" className="collapsible-content">
              <p className="setting-help">{t('settings.backend.description')}</p>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label>{t('settings.backend.mode')}</label>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${(settings.backend?.mode ?? DEFAULT_BACKEND_SETTINGS.mode) === 'embedded' ? 'active' : ''}`}
                    onClick={() => handleBackendModeChange('embedded')}
                    disabled={!isElectron}
                    title={!isElectron ? t('settings.backend.embeddedOnlyDesktop') : undefined}
                  >
                    <MaterialIcon name="memory" size="small" /> {t('settings.backend.embedded')}
                  </button>
                  <button
                    className={`toggle-btn ${(settings.backend?.mode ?? DEFAULT_BACKEND_SETTINGS.mode) === 'custom' ? 'active' : ''}`}
                    onClick={() => handleBackendModeChange('custom')}
                  >
                    <MaterialIcon name="cloud" size="small" /> {t('settings.backend.custom')}
                  </button>
                </div>
              </div>

              {(settings.backend?.mode ?? DEFAULT_BACKEND_SETTINGS.mode) === 'embedded' ? (
                <div className="setting-item">
                  <span className="setting-help">
                    {isElectron
                      ? (embeddedBackendError
                        ? `${t('settings.backend.embeddedUnavailable')}: ${embeddedBackendError}`
                        : embeddedBackendUrl
                          ? `${t('settings.backend.embeddedRunningAt')}: ${embeddedBackendUrl}`
                          : t('settings.backend.embeddedStarting'))
                      : t('settings.backend.embeddedOnlyDesktop')}
                  </span>
                </div>
              ) : (
                <div className="setting-item">
                  <div className="label-with-tooltip">
                    <label htmlFor="backendCustomUrl">{t('settings.backend.customUrl')}</label>
                  </div>
                  <input
                    id="backendCustomUrl"
                    type="url"
                    value={backendDraftUrl}
                    onChange={(e) => setBackendDraftUrl(e.target.value)}
                    placeholder={t('settings.backend.customUrlPlaceholder')}
                  />
                  <span className="setting-help">{t('settings.backend.customUrlHelp')}</span>
                  <div className="label-with-tooltip" style={{ marginTop: '0.75rem' }}>
                    <label htmlFor="backendCustomToken">{t('settings.backend.accessToken')}</label>
                  </div>
                  <input
                    id="backendCustomToken"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={backendDraftToken}
                    onChange={(e) => setBackendDraftToken(e.target.value)}
                    aria-describedby="backendCustomTokenHelp"
                  />
                  <span id="backendCustomTokenHelp" className="setting-help">{t('settings.backend.accessTokenHelp')}</span>
                  <div className="toggle-group" style={{ marginTop: '0.5rem' }}>
                    <button className="toggle-btn" onClick={handleSaveBackendUrl}>
                      <MaterialIcon name="save" size="small" /> {t('common.save')}
                    </button>
                  </div>
                </div>
              )}

              <div className="setting-item">
                <div className="toggle-group">
                  <button
                    className="toggle-btn"
                    onClick={handleTestBackend}
                    disabled={backendTestState.status === 'testing'}
                  >
                    <MaterialIcon name="wifi_tethering" size="small" /> {backendTestState.status === 'testing' ? t('settings.backend.testing') : t('settings.backend.test')}
                  </button>
                </div>
                {backendTestState.status === 'success' && (
                  <span className="setting-help" style={{ color: 'var(--success-color, #22c55e)' }}>
                    <MaterialIcon name="check_circle" size="small" /> {backendTestState.message}
                  </span>
                )}
                {backendTestState.status === 'error' && (
                  <span className="setting-help" style={{ color: 'var(--error-color, #ef4444)' }}>
                    <MaterialIcon name="error" size="small" /> {backendTestState.message}
                  </span>
                )}
              </div>
            </div>
          )}
        </section>

        <ApiAccessSection
          collapsed={isSectionCollapsed('apiAccess')}
          onToggle={() => toggleSection('apiAccess')}
          hidden={isSectionHidden('apiAccess')}
          sectionKey="apiAccess"
        />

        <MobileAccessSection
          collapsed={isSectionCollapsed('mobileAccess')}
          onToggle={() => toggleSection('mobileAccess')}
          hidden={isSectionHidden('mobileAccess')}
          sectionKey="mobileAccess"
        />

        {/* Security — DB encryption (Electron only) */}
        {isElectron && (
          <section className="settings-section collapsible-section" data-settings-section="security" hidden={isSectionHidden('security')}>
            <button
              className="collapsible-header"
              onClick={() => toggleSection('security')}
              aria-expanded={!isSectionCollapsed('security')}
              aria-controls="security-content"
            >
              <h2><MaterialIcon name="lock" /> Security <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('security')) ? ' is-open' : ''}`} /></h2>
            </button>
            {!isSectionCollapsed('security') && (
              <div id="security-content" className="collapsible-content">
                <p className="setting-help">
                  Encrypt your local database file at rest with a passphrase. The passphrase is stored in your OS keychain (Keychain on macOS, Credential Vault on Windows, Secret Service on Linux) and never written to disk in plain text.
                </p>

                {dbEncStatus === null ? (
                  <div className="setting-item"><span className="setting-help">Loading status…</span></div>
                ) : !dbEncStatus.safeStorageAvailable ? (
                  <div className="setting-item">
                    <span className="setting-help" style={{ color: 'var(--error-color, #ef4444)' }}>
                      <MaterialIcon name="error" size="small" /> OS keychain is not available. On Linux, install gnome-keyring or kwallet and relaunch the app.
                    </span>
                  </div>
                ) : (
                  <>
                    <div className="setting-item">
                      <span className="setting-help">
                        Status: <strong>{dbEncStatus.encrypted ? 'Encrypted' : 'Not encrypted'}</strong>
                      </span>
                    </div>

                    <div className="setting-item">
                      <div className="label-with-tooltip">
                        <label>Action</label>
                      </div>
                      <div className="toggle-group">
                        <button
                          className={`toggle-btn ${dbEncAction === 'set' ? 'active' : ''}`}
                          onClick={() => { setDbEncAction('set'); resetDbEncForm(); setDbEncMessage(null); }}
                          disabled={dbEncStatus.encrypted}
                          title={dbEncStatus.encrypted ? 'Database is already encrypted' : undefined}
                        >
                          <MaterialIcon name="lock" size="small" /> Enable
                        </button>
                        <button
                          className={`toggle-btn ${dbEncAction === 'rotate' ? 'active' : ''}`}
                          onClick={() => { setDbEncAction('rotate'); resetDbEncForm(); setDbEncMessage(null); }}
                          disabled={!dbEncStatus.encrypted}
                        >
                          <MaterialIcon name="key" size="small" /> Rotate
                        </button>
                        <button
                          className={`toggle-btn ${dbEncAction === 'remove' ? 'active' : ''}`}
                          onClick={() => { setDbEncAction('remove'); resetDbEncForm(); setDbEncMessage(null); }}
                          disabled={!dbEncStatus.encrypted}
                        >
                          <MaterialIcon name="lock_open" size="small" /> Disable
                        </button>
                      </div>
                    </div>

                    {(dbEncAction === 'rotate' || dbEncAction === 'remove') && (
                      <div className="setting-item">
                        <div className="label-with-tooltip">
                          <label htmlFor="dbEncCurrent">Current passphrase</label>
                        </div>
                        <input
                          id="dbEncCurrent"
                          type="password"
                          value={dbEncCurrent}
                          onChange={(e) => setDbEncCurrent(e.target.value)}
                          autoComplete="current-password"
                        />
                      </div>
                    )}

                    {(dbEncAction === 'set' || dbEncAction === 'rotate') && (
                      <>
                        <div className="setting-item">
                          <div className="label-with-tooltip">
                            <label htmlFor="dbEncNew">New passphrase</label>
                          </div>
                          <input
                            id="dbEncNew"
                            type="password"
                            value={dbEncNew}
                            onChange={(e) => setDbEncNew(e.target.value)}
                            autoComplete="new-password"
                          />
                          <span className="setting-help">At least 8 characters. Use something memorable; there is no recovery if forgotten.</span>
                        </div>
                        <div className="setting-item">
                          <div className="label-with-tooltip">
                            <label htmlFor="dbEncConfirm">Confirm new passphrase</label>
                          </div>
                          <input
                            id="dbEncConfirm"
                            type="password"
                            value={dbEncConfirm}
                            onChange={(e) => setDbEncConfirm(e.target.value)}
                            autoComplete="new-password"
                          />
                        </div>
                      </>
                    )}

                    {dbEncAction === 'set' && (
                      <div className="setting-item">
                        <span className="setting-help" style={{ color: 'var(--warning-color, #f59e0b)' }}>
                          <MaterialIcon name="warning" size="small" /> An unencrypted backup of the database will be saved alongside the original before encryption is applied. Delete it once you have verified the encrypted database works.
                        </span>
                      </div>
                    )}
                    {dbEncAction === 'remove' && (
                      <div className="setting-item">
                        <span className="setting-help" style={{ color: 'var(--warning-color, #f59e0b)' }}>
                          <MaterialIcon name="warning" size="small" /> Disabling encryption will leave the database readable by anyone with access to the file.
                        </span>
                      </div>
                    )}

                    <div className="setting-item">
                      <div className="toggle-group">
                        <button
                          className="toggle-btn"
                          onClick={handleDbPassphraseSubmit}
                          disabled={dbEncBusy}
                        >
                          <MaterialIcon name="save" size="small" /> {dbEncBusy ? 'Working…' : 'Apply'}
                        </button>
                      </div>
                      {dbEncMessage && (
                        <span
                          className="setting-help"
                          style={{
                            color:
                              dbEncMessage.type === 'success'
                                ? 'var(--success-color, #22c55e)'
                                : dbEncMessage.type === 'error'
                                  ? 'var(--error-color, #ef4444)'
                                  : undefined,
                          }}
                        >
                          <MaterialIcon
                            name={dbEncMessage.type === 'success' ? 'check_circle' : dbEncMessage.type === 'error' ? 'error' : 'info'}
                            size="small"
                          />{' '}
                          {dbEncMessage.text}
                        </span>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </section>
        )}

        {/* Updater — auto-update & backups (Electron only) */}
        <section className="settings-section collapsible-section" data-settings-section="updater" hidden={isSectionHidden('updater')}>
          <button
            className="collapsible-header"
            onClick={() => toggleSection('updater')}
            aria-expanded={!isSectionCollapsed('updater')}
            aria-controls="updater-content"
          >
            <h2><MaterialIcon name="system_update" /> {t('settings.sections.updater', { defaultValue: 'Updates & Backups' })} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('updater')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('updater') && (
            <div id="updater-content" className="collapsible-content">
              <p className="setting-help">{t('settings.updater.description', { defaultValue: 'Configure how the desktop app downloads and installs updates. A snapshot of your data is taken before each install so you can roll back.' })}</p>

              {!hasUpdaterBridge && (
                <p className="setting-help" style={{ marginTop: '0.75rem' }}>
                  <MaterialIcon name="desktop_access_disabled" size="small" /> {t('settings.updater.desktopOnly', { defaultValue: 'Auto-updates are only available in the desktop app.' })}
                </p>
              )}

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="updaterAutoCheck">{t('settings.updater.autoCheck', { defaultValue: 'Check for updates automatically' })}</label>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${!updaterSettings.autoCheck ? 'active' : ''}`}
                    onClick={() => handleUpdaterChange({ autoCheck: false })}
                    disabled={!hasUpdaterBridge}
                  >
                    {t('settings.disabled')}
                  </button>
                  <button
                    className={`toggle-btn ${updaterSettings.autoCheck ? 'active' : ''}`}
                    onClick={() => handleUpdaterChange({ autoCheck: true })}
                    disabled={!hasUpdaterBridge}
                  >
                    {t('settings.enabled')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.updater.autoCheckHelp', { defaultValue: 'Periodically check GitHub Releases for a newer version.' })}</span>
              </div>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="updaterAutoDownload">{t('settings.updater.autoDownload', { defaultValue: 'Download updates automatically' })}</label>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${!updaterSettings.autoDownload ? 'active' : ''}`}
                    onClick={() => handleUpdaterChange({ autoDownload: false })}
                    disabled={!hasUpdaterBridge}
                  >
                    {t('settings.disabled')}
                  </button>
                  <button
                    className={`toggle-btn ${updaterSettings.autoDownload ? 'active' : ''}`}
                    onClick={() => handleUpdaterChange({ autoDownload: true })}
                    disabled={!hasUpdaterBridge}
                  >
                    {t('settings.enabled')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.updater.autoDownloadHelp', { defaultValue: 'When off, you will be notified and asked before downloading.' })}</span>
              </div>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="updaterNotifyOnly">{t('settings.updater.notifyOnly', { defaultValue: 'Notify only (never install)' })}</label>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${!updaterSettings.notifyOnly ? 'active' : ''}`}
                    onClick={() => handleUpdaterChange({ notifyOnly: false })}
                    disabled={!hasUpdaterBridge}
                  >
                    {t('settings.disabled')}
                  </button>
                  <button
                    className={`toggle-btn ${updaterSettings.notifyOnly ? 'active' : ''}`}
                    onClick={() => handleUpdaterChange({ notifyOnly: true })}
                    disabled={!hasUpdaterBridge}
                  >
                    {t('settings.enabled')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.updater.notifyOnlyHelp', { defaultValue: 'You will be notified when an update is available but nothing will be downloaded or installed.' })}</span>
              </div>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="updaterKeepBackups">{t('settings.updater.keepBackups', { defaultValue: 'Backups to keep' })}</label>
                </div>
                <input
                  id="updaterKeepBackups"
                  type="number"
                  min={MIN_KEEP_BACKUPS}
                  max={MAX_KEEP_BACKUPS}
                  step={1}
                  value={updaterSettings.keepBackups}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10);
                    if (!Number.isNaN(v)) handleUpdaterChange({ keepBackups: v });
                  }}
                  style={{ width: '6rem' }}
                  disabled={!hasUpdaterBridge}
                />
                <span className="setting-help">{t('settings.updater.keepBackupsHelp', { defaultValue: 'Older backups are rotated out automatically. At least one backup is always kept.' })}</span>
              </div>

              <div className="setting-item updater-actions">
                <button
                  className="secondary-btn"
                  onClick={handleManualCheck}
                  disabled={!hasUpdaterBridge || updaterBusy !== 'idle'}
                >
                  <MaterialIcon name="refresh" size="small" /> {updaterBusy === 'check' ? t('settings.updater.checking', { defaultValue: 'Checking…' }) : t('settings.updater.checkNow', { defaultValue: 'Check for updates now' })}
                </button>
                <button
                  className="secondary-btn"
                  onClick={handleCreateBackup}
                  disabled={!hasBackupsBridge || updaterBusy !== 'idle'}
                >
                  <MaterialIcon name="save" size="small" /> {updaterBusy === 'backup' ? t('settings.updater.backingUp', { defaultValue: 'Backing up…' }) : t('settings.updater.createBackup', { defaultValue: 'Create backup now' })}
                </button>
                <button
                  className="secondary-btn"
                  onClick={refreshBackupsList}
                  disabled={!hasBackupsBridge || updaterBusy !== 'idle'}
                >
                  <MaterialIcon name="cached" size="small" /> {t('settings.updater.refreshList', { defaultValue: 'Refresh list' })}
                </button>
              </div>

              {updaterFeedback && (
                <div
                  className="setting-help"
                  role="status"
                  style={{
                    marginTop: '0.5rem',
                    padding: '0.5rem 0.75rem',
                    borderRadius: '6px',
                    background: updaterFeedback.kind === 'error' ? 'rgba(220,53,69,0.12)' : updaterFeedback.kind === 'success' ? 'rgba(40,167,69,0.12)' : 'rgba(13,110,253,0.12)',
                    color: updaterFeedback.kind === 'error' ? '#a51d2d' : updaterFeedback.kind === 'success' ? '#1e7e34' : '#0a58ca',
                  }}
                >
                  {updaterFeedback.text}
                </div>
              )}

              <div className="setting-item" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                <h3 style={{ margin: '0.5rem 0' }}>{t('settings.updater.backupsList', { defaultValue: 'Available backups' })}</h3>
                {!hasBackupsBridge ? (
                  <p className="setting-help">{t('settings.updater.desktopOnly', { defaultValue: 'Auto-updates are only available in the desktop app.' })}</p>
                ) : updaterBackups.length === 0 ? (
                  <p className="setting-help">{t('settings.updater.noBackups', { defaultValue: 'No backups yet.' })}</p>
                ) : (
                  <table className="backup-table" style={{ width: '100%', borderCollapse: 'collapse', marginTop: '0.5rem' }}>
                    <thead>
                      <tr style={{ textAlign: 'left', borderBottom: '1px solid var(--color-border, #ddd)' }}>
                        <th style={{ padding: '0.25rem 0.5rem' }}>{t('settings.updater.col.timestamp', { defaultValue: 'When' })}</th>
                        <th style={{ padding: '0.25rem 0.5rem' }}>{t('settings.updater.col.version', { defaultValue: 'Version' })}</th>
                        <th style={{ padding: '0.25rem 0.5rem' }}>{t('settings.updater.col.size', { defaultValue: 'Size' })}</th>
                        <th style={{ padding: '0.25rem 0.5rem' }}>{t('settings.updater.col.valid', { defaultValue: 'Valid' })}</th>
                        <th style={{ padding: '0.25rem 0.5rem' }}>{t('settings.updater.col.actions', { defaultValue: 'Actions' })}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {updaterBackups.map((b) => {
                        const ts = (() => {
                          try { return new Date(b.timestamp).toLocaleString(); } catch { return b.timestamp; }
                        })();
                        // Prefer the manifest-provided totalBytes (computed in
                        // backup.cjs); fall back to summing file entries for
                        // older payloads.
                        const totalSize = typeof b.totalBytes === 'number'
                          ? b.totalBytes
                          : Array.isArray(b.files)
                            ? b.files.reduce((acc, f) => acc + (typeof f.bytes === 'number' ? f.bytes : 0), 0)
                            : 0;
                        const sizeKb = totalSize > 0 ? `${(totalSize / 1024).toFixed(1)} KB` : '—';
                        return (
                          <tr key={b.id} style={{ borderBottom: '1px solid var(--color-border, #eee)' }}>
                            <td style={{ padding: '0.25rem 0.5rem' }}>{ts}</td>
                            <td style={{ padding: '0.25rem 0.5rem' }}>{b.version ?? '—'}</td>
                            <td style={{ padding: '0.25rem 0.5rem' }}>{sizeKb}</td>
                            <td style={{ padding: '0.25rem 0.5rem' }}>
                              {b.valid === false ? (
                                <span style={{ color: '#a51d2d' }}>✗</span>
                              ) : (
                                <span style={{ color: '#1e7e34' }}>✓</span>
                              )}
                            </td>
                            <td style={{ padding: '0.25rem 0.5rem' }}>
                              <button
                                className="secondary-btn"
                                onClick={() => handleRestoreBackup(b.id)}
                                disabled={updaterBusy !== 'idle' || b.valid === false}
                              >
                                {t('settings.updater.restoreBackup', { defaultValue: 'Restore' })}
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Advanced — API explorer */}
        <section className="settings-section collapsible-section" data-settings-section="advanced" hidden={isSectionHidden('advanced')}>
          <button
            className="collapsible-header"
            onClick={() => toggleSection('advanced')}
            aria-expanded={!isSectionCollapsed('advanced')}
            aria-controls="advanced-content"
          >
            <h2><MaterialIcon name="terminal" /> {t('settings.sections.advanced')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('advanced')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('advanced') && (
            <div id="advanced-content" className="collapsible-content">
              <p className="setting-help">{t('settings.advanced.description')}</p>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="apiEndpointSelect">{t('settings.advanced.endpoint')}</label>
                </div>
                <select
                  id="apiEndpointSelect"
                  value={apiSelectedIndex}
                  onChange={(e) => handleApiSelect(Number(e.target.value))}
                >
                  {API_ENDPOINTS.map((ep, idx) => (
                    <option key={`${ep.method}-${ep.path}`} value={idx}>
                      {ep.method} {ep.path} — {ep.summary}
                    </option>
                  ))}
                </select>
              </div>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="apiMethodInput">{t('settings.advanced.method')}</label>
                </div>
                <select
                  id="apiMethodInput"
                  value={apiMethod}
                  onChange={(e) => setApiMethod(e.target.value as ApiEndpoint['method'])}
                >
                  <option value="GET">GET</option>
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                  <option value="PATCH">PATCH</option>
                  <option value="DELETE">DELETE</option>
                </select>
              </div>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="apiPathInput">{t('settings.advanced.path')}</label>
                </div>
                <input
                  id="apiPathInput"
                  type="text"
                  value={apiPath}
                  onChange={(e) => setApiPath(e.target.value)}
                  placeholder="/health"
                />
                <span className="setting-help">{t('settings.advanced.pathHelp')}</span>
              </div>

              {(apiMethod === 'POST' || apiMethod === 'PUT' || apiMethod === 'PATCH') && (
                <div className="setting-item">
                  <div className="label-with-tooltip">
                    <label htmlFor="apiBodyInput">{t('settings.advanced.body')}</label>
                  </div>
                  <textarea
                    id="apiBodyInput"
                    value={apiBody}
                    onChange={(e) => setApiBody(e.target.value)}
                    placeholder='{"key": "value"}'
                    rows={4}
                  />
                </div>
              )}

              <div className="setting-item">
                <div className="toggle-group">
                  <button
                    className="toggle-btn"
                    onClick={handleApiSend}
                    disabled={apiBusy}
                  >
                    <MaterialIcon name="send" size="small" /> {apiBusy ? t('settings.advanced.sending') : t('settings.advanced.send')}
                  </button>
                </div>
                {apiError && (
                  <span className="setting-help" style={{ color: 'var(--error-color, #ef4444)' }}>
                    <MaterialIcon name="error" size="small" /> {apiError}
                  </span>
                )}
              </div>

              {apiResponse && (
                <div className="setting-item">
                  <div className="label-with-tooltip">
                    <label>
                      {t('settings.advanced.response')} —{' '}
                      <span style={{ color: apiResponse.status >= 200 && apiResponse.status < 300 ? 'var(--success-color, #22c55e)' : 'var(--error-color, #ef4444)' }}>
                        {apiResponse.status}
                      </span>{' '}
                      <span style={{ color: 'var(--text-secondary, #888)' }}>({apiResponse.ms}ms)</span>
                    </label>
                  </div>
                  <pre
                    style={{
                      maxHeight: '300px',
                      overflow: 'auto',
                      padding: '0.75rem',
                      background: 'var(--bg-secondary, #1a1a1a)',
                      border: '1px solid var(--border-color, #333)',
                      borderRadius: '4px',
                      fontFamily: 'monospace',
                      fontSize: '0.8rem',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {apiResponse.body || '(empty)'}
                  </pre>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Experimental Features */}
        <section className="settings-section collapsible-section" data-settings-section="experimental" hidden={isSectionHidden('experimental')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('experimental')}
            aria-expanded={!isSectionCollapsed('experimental')}
            aria-controls="experimental-content"
          >
            <h2><MaterialIcon name="science" /> {t('settings.sections.experimental')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('experimental')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('experimental') && (
            <div id="experimental-content" className="collapsible-content">
              <p className="setting-help" style={{ marginBottom: '1rem' }}>
                <MaterialIcon name="warning" size="small" /> {t('settings.experimentalPreviewWarning')}
              </p>
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="experimentalPortfolioBreakdown">{t('settings.portfolioBreakdownPage')}</label>
                  <Tooltip content={t('settings.tooltips.portfolioBreakdown')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${!settings.experimentalFeatures?.portfolioBreakdown ? 'active' : ''}`}
                    onClick={() => handleSettingChange('experimentalFeatures', { ...settings.experimentalFeatures, portfolioBreakdown: false })}
                  >
                    {t('settings.disabled')}
                  </button>
                  <button
                    className={`toggle-btn ${settings.experimentalFeatures?.portfolioBreakdown ? 'active' : ''}`}
                    onClick={() => handleSettingChange('experimentalFeatures', { ...settings.experimentalFeatures, portfolioBreakdown: true })}
                  >
                    {t('settings.enabled')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.portfolioBreakdownHelp')}</span>
              </div>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label htmlFor="experimentalPdfImport">{t('settings.pdfImport')}</label>
                  <Tooltip content={t('settings.tooltips.pdfImport')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${!settings.experimentalFeatures?.pdfImport ? 'active' : ''}`}
                    onClick={() => handleSettingChange('experimentalFeatures', { ...settings.experimentalFeatures, pdfImport: false })}
                  >
                    {t('settings.disabled')}
                  </button>
                  <button
                    className={`toggle-btn ${settings.experimentalFeatures?.pdfImport ? 'active' : ''}`}
                    onClick={() => handleSettingChange('experimentalFeatures', { ...settings.experimentalFeatures, pdfImport: true })}
                  >
                    {t('settings.enabled')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.pdfImportHelp')}</span>
              </div>
            </div>
          )}
        </section>

        {/* Notification Settings */}
        <section className="settings-section collapsible-section" data-settings-section="notifications" hidden={isSectionHidden('notifications')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('notifications')}
            aria-expanded={!isSectionCollapsed('notifications')}
            aria-controls="notifications-content"
          >
            <h2><MaterialIcon name="notifications" /> {t('settings.sections.notifications')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('notifications')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('notifications') && (
            <div id="notifications-content" className="collapsible-content">
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label>{t('settings.enableInAppNotifications')}</label>
                  <Tooltip content={t('settings.tooltips.inAppNotifications')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${notificationPrefs.enableInAppNotifications ? 'active' : ''}`}
                    onClick={() => handleNotificationPrefChange('enableInAppNotifications', true)}
                  >
                    {t('settings.enabled')}
                  </button>
                  <button
                    className={`toggle-btn ${!notificationPrefs.enableInAppNotifications ? 'active' : ''}`}
                    onClick={() => handleNotificationPrefChange('enableInAppNotifications', false)}
                  >
                    {t('settings.disabled')}
                  </button>
                </div>
              </div>

              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label>{t('settings.enableNativeNotifications')}</label>
                  <Tooltip content={t('settings.tooltips.nativeNotifications')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${notificationPrefs.enableNativeNotifications ? 'active' : ''}`}
                    onClick={() => handleNotificationPrefChange('enableNativeNotifications', true)}
                  >
                    {t('settings.enabled')}
                  </button>
                  <button
                    className={`toggle-btn ${!notificationPrefs.enableNativeNotifications ? 'active' : ''}`}
                    onClick={() => handleNotificationPrefChange('enableNativeNotifications', false)}
                  >
                    {t('settings.disabled')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.enableNativeNotificationsHelp')}</span>
              </div>

              {notificationPrefs.enableInAppNotifications && (
                <>
                  <div className="setting-item">
                    <label className="toggle-switch-label">
                      <input
                        type="checkbox"
                        checked={notificationPrefs.newMonthReminders}
                        onChange={(e) => handleNotificationPrefChange('newMonthReminders', e.target.checked)}
                      />
                      <span className="toggle-switch"></span>
                      <span>{t('settings.newMonthReminders')}</span>
                    </label>
                    <span className="setting-help">{t('settings.newMonthRemindersHelp')}</span>
                  </div>

                  <div className="setting-item">
                    <label className="toggle-switch-label">
                      <input
                        type="checkbox"
                        checked={notificationPrefs.newQuarterReminders}
                        onChange={(e) => handleNotificationPrefChange('newQuarterReminders', e.target.checked)}
                      />
                      <span className="toggle-switch"></span>
                      <span>{t('settings.newQuarterReminders')}</span>
                    </label>
                    <span className="setting-help">{t('settings.newQuarterRemindersHelp')}</span>
                  </div>

                  <div className="setting-item">
                    <label className="toggle-switch-label">
                      <input
                        type="checkbox"
                        checked={notificationPrefs.taxReminders}
                        onChange={(e) => handleNotificationPrefChange('taxReminders', e.target.checked)}
                      />
                      <span className="toggle-switch"></span>
                      <span>{t('settings.taxPaymentReminders')}</span>
                    </label>
                    <span className="setting-help">{t('settings.taxPaymentRemindersHelp')}</span>
                  </div>

                  <div className="setting-item">
                    <label className="toggle-switch-label">
                      <input
                        type="checkbox"
                        checked={notificationPrefs.dcaReminders}
                        onChange={(e) => handleNotificationPrefChange('dcaReminders', e.target.checked)}
                      />
                      <span className="toggle-switch"></span>
                      <span>{t('settings.dcaInvestmentReminders')}</span>
                    </label>
                    <span className="setting-help">{t('settings.dcaInvestmentRemindersHelp')}</span>
                  </div>

                  <div className="setting-item">
                    <label className="toggle-switch-label">
                      <input
                        type="checkbox"
                        checked={notificationPrefs.fireMilestones}
                        onChange={(e) => handleNotificationPrefChange('fireMilestones', e.target.checked)}
                      />
                      <span className="toggle-switch"></span>
                      <span>{t('settings.fireMilestoneAlerts')}</span>
                    </label>
                    <span className="setting-help">{t('settings.fireMilestoneAlertsHelp')}</span>
                  </div>
                </>
              )}

              <div className="setting-item">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="science" /> {t('settings.testMode')}</h3>
                  <Tooltip content={t('settings.tooltips.testMode')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.testModeHelp')}</p>
                <button className="secondary-btn" onClick={handleTriggerTestNotifications}>
                  <MaterialIcon name="notifications_active" /> {t('settings.triggerTestNotifications')}
                </button>
              </div>

              <div className="setting-item">
                <button className="secondary-btn" onClick={handleClearNotifications}>
                  <MaterialIcon name="delete" /> {t('settings.clearAllNotifications')}
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Email Preferences */}
        <section className="settings-section collapsible-section" data-settings-section="email" hidden={isSectionHidden('email')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('email')}
            aria-expanded={!isSectionCollapsed('email')}
            aria-controls="email-content"
          >
            <h2><MaterialIcon name="email" /> {t('settings.sections.email')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('email')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('email') && (
            <div id="email-content" className="collapsible-content">
              <div className="setting-item">
                <div className="label-with-tooltip">
                  <label>{t('settings.emailNotifications')}</label>
                  <Tooltip content={t('settings.tooltips.emailNotifications')}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <div className="toggle-group">
                  <button
                    className={`toggle-btn ${notificationPrefs.enableEmailNotifications ? 'active' : ''}`}
                    onClick={() => handleNotificationPrefChange('enableEmailNotifications', true)}
                    disabled
                  >
                    {t('settings.enabled')}
                  </button>
                  <button
                    className={`toggle-btn ${!notificationPrefs.enableEmailNotifications ? 'active' : ''}`}
                    onClick={() => handleNotificationPrefChange('enableEmailNotifications', false)}
                  >
                    {t('settings.disabled')}
                  </button>
                </div>
                <span className="setting-help">{t('settings.emailNotificationsUnavailable')}</span>
              </div>

              {notificationPrefs.enableEmailNotifications && (
                <>
                  <div className="setting-item">
                    <label htmlFor="emailAddress">{t('settings.emailAddress')}</label>
                    <input
                      id="emailAddress"
                      type="email"
                      value={notificationPrefs.emailAddress}
                      onChange={(e) => handleNotificationPrefChange('emailAddress', e.target.value)}
                      placeholder={t('settings.placeholders.email')}
                      disabled
                    />
                  </div>

                  <div className="setting-item">
                    <label htmlFor="emailFrequency">{t('settings.emailFrequency')}</label>
                    <select
                      id="emailFrequency"
                      value={notificationPrefs.emailFrequency}
                      onChange={(e) => handleNotificationPrefChange('emailFrequency', e.target.value as NotificationPreferences['emailFrequency'])}
                      disabled
                    >
                      <option value="NEVER">{t('settings.frequency.never')}</option>
                      <option value="DAILY">{t('settings.frequency.daily')}</option>
                      <option value="WEEKLY">{t('settings.frequency.weekly')}</option>
                      <option value="MONTHLY">{t('settings.frequency.monthly')}</option>
                    </select>
                  </div>
                </>
              )}
            </div>
          )}
        </section>

        {/* Currency Settings */}
        <section className="settings-section collapsible-section" data-settings-section="currency" hidden={isSectionHidden('currency')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('currency')}
            aria-expanded={!isSectionCollapsed('currency')}
            aria-controls="currency-content"
          >
            <h2>
              <MaterialIcon name="currency_exchange" /> {t('settings.sections.currency')}
              <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('currency')) ? ' is-open' : ''}`} />
            </h2>
          </button>
          {!isSectionCollapsed('currency') && (
            <div id="currency-content" className="collapsible-content">
              <div className="exchange-rate-warning">
                <MaterialIcon name="warning" />
                <p>
                  {t('settings.exchangeRateWarning')}
                </p>
              </div>
              
              <div className="subsection-header-with-tooltip">
                <h3>{t('settings.fallbackRates')}</h3>
                <Tooltip content={t('settings.tooltips.fallbackRates')} position="right" maxWidth={350}>
                  <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                </Tooltip>
              </div>
              <p className="section-description">
                {t('settings.fallbackRatesDescription', { currency: settings.currencySettings.defaultCurrency })}
              </p>
              <div className="fallback-rates-grid">
                {SUPPORTED_CURRENCIES.filter(c => c.code !== settings.currencySettings.defaultCurrency).map((currency) => (
                  <div key={currency.code} className="rate-item">
                    <label htmlFor={`rate-${currency.code}`}>
                      {currency.code} ({currency.name})
                    </label>
                    <div className="rate-input-wrapper">
                      <span className="rate-prefix">{t('settings.oneCurrencyEquals', { currency: currency.code })}</span>
                      <input
                        id={`rate-${currency.code}`}
                        type="text"
                        value={rateTextValues[currency.code] ?? formatWithSeparator(
                          settings.currencySettings.fallbackRates[currency.code] ?? DEFAULT_FALLBACK_RATES[currency.code],
                          settings.decimalSeparator
                        )}
                        onChange={(e) => handleRateTextChange(currency.code, e.target.value)}
                        onBlur={() => handleRateTextBlur(currency.code)}
                      />
                      <span className="rate-suffix">{settings.currencySettings.defaultCurrency}</span>
                    </div>
                  </div>
                ))}
              </div>
              <button className="secondary-btn" onClick={handleResetFallbackRates}>
                {t('settings.resetToDefaultRates')}
              </button>
            </div>
          )}
        </section>

        {/* Market Data */}
        <section className="settings-section collapsible-section" data-settings-section="marketData" hidden={isSectionHidden('marketData')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('marketData')}
            aria-expanded={!isSectionCollapsed('marketData')}
            aria-controls="marketdata-content"
          >
            <h2>
              <MaterialIcon name="trending_up" /> {t('settings.sections.marketData')}
              <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('marketData')) ? ' is-open' : ''}`} />
            </h2>
          </button>
          {!isSectionCollapsed('marketData') && (
            <div id="marketdata-content" className="collapsible-content">
              <div className="market-data-disclaimer" role="note">
                <MaterialIcon name="info" />
                <div>
                  <strong>{t('settings.disclaimer')}</strong>
                  <p>
                    {t('settings.marketDataDisclaimer')}
                  </p>
                </div>
              </div>

              <div className="setting-item">
                <button
                  className="primary-btn"
                  onClick={handleFetchMarketData}
                  disabled={isMarketDataLoading}
                >
                  <MaterialIcon name={isMarketDataLoading ? 'hourglass_empty' : 'download'} size="small" />
                  {isMarketDataLoading ? t('settings.fetching') : t('settings.fetchCurrentMarketData')}
                </button>
                {marketDataFetchedAt && (
                  <span className="setting-help">
                    {t('settings.lastFetched')} {new Date(marketDataFetchedAt).toLocaleString()}
                  </span>
                )}
              </div>

              {/* Exchange Rates */}
              {marketDataRates && (
                <div className="setting-item">
                  <h3>{t('settings.exchangeRates')}</h3>
                  {marketDataRates.error && (
                    <div className="exchange-rate-warning">
                      <MaterialIcon name="warning" />
                      <p>{marketDataRates.error}</p>
                    </div>
                  )}
                  <p className="section-description">
                    {marketDataRates.isUsingFallback
                      ? t('settings.usingFallbackRates')
                      : t('settings.liveRatesFetchedAt', { date: new Date(marketDataRates.lastUpdate).toLocaleString() })}
                  </p>
                  <table className="market-data-table">
                    <thead>
                      <tr>
                        <th>{t('settings.currency')}</th>
                        <th>{t('settings.rateTo', { currency: settings.currencySettings.defaultCurrency })}</th>
                        <th>{t('settings.source')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {SUPPORTED_CURRENCIES.filter(c => c.code !== settings.currencySettings.defaultCurrency).map(currency => {
                        const liveRate = marketDataRates.rates[currency.code];
                        const defaultRate = DEFAULT_FALLBACK_RATES[currency.code];
                        const isLive = !marketDataRates.isUsingFallback && liveRate !== undefined && liveRate !== defaultRate;
                        return (
                          <tr key={currency.code}>
                            <td><strong>{currency.code}</strong> ({currency.name})</td>
                            <td>{liveRate !== undefined ? liveRate.toFixed(6) : 'N/A'}</td>
                            <td className={isLive ? 'market-data-live' : 'market-data-fallback'}>
                              {isLive ? t('settings.live') : t('settings.fallback')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Asset Prices */}
              {Object.keys(marketDataPrices).length > 0 && (
                <div className="setting-item">
                  <h3>{t('settings.assetPrices')}</h3>
                  <p className="section-description">
                    {t('settings.assetPricesDescription')}
                  </p>
                  <table className="market-data-table">
                    <thead>
                      <tr>
                        <th>{t('settings.ticker')}</th>
                        <th>{t('settings.price')}</th>
                        <th>{t('settings.status')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.entries(marketDataPrices).sort(([a], [b]) => a.localeCompare(b)).map(([ticker, price]) => (
                        <tr key={ticker}>
                          <td><strong>{ticker}</strong></td>
                          <td>{price !== null ? price.toFixed(2) : 'N/A'}</td>
                          <td className={price !== null ? 'market-data-live' : 'market-data-fallback'}>
                            {price !== null ? t('settings.available') : t('settings.unavailable')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {!marketDataRates && Object.keys(marketDataPrices).length === 0 && !isMarketDataLoading && (
                <p className="section-description">
                  {t('settings.fetchMarketDataPrompt')}
                </p>
              )}
            </div>
          )}
        </section>

        {/* Expense Categories */}
        <section className="settings-section collapsible-section" data-settings-section="categories" hidden={isSectionHidden('categories')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('categories')}
            aria-expanded={!isSectionCollapsed('categories')}
            aria-controls="categories-content"
          >
            <h2><MaterialIcon name="category" /> {t('settings.sections.categories')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('categories')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('categories') && (
            <div id="categories-content" className="collapsible-content">
              <p className="setting-help">
                {t('settings.categoriesDescription')}
              </p>
              <div className="setting-group">
                <button className="primary-btn" onClick={handleOpenCategoryManager}>
                  <MaterialIcon name="category" size="small" />
                  {t('settings.manageCategories')}
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Data Management */}
        <section className="settings-section collapsible-section" data-settings-section="data" hidden={isSectionHidden('data')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('data')}
            aria-expanded={!isSectionCollapsed('data')}
            aria-controls="data-content"
          >
            <h2><MaterialIcon name="save" /> {t('settings.sections.data')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('data')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('data') && (
            <div id="data-content" className="collapsible-content">
              <SyncStatusPanel />
              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3>{t('settings.exportAllData')}</h3>
                  <Tooltip content={t('settings.tooltips.exportAllData')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.exportAllDataHelp')}</p>
                <div className="export-buttons">
                  <button className="primary-btn" onClick={handleExportAllJSON}>
                    <MaterialIcon name="download" /> {t('settings.exportJsonSingleFile')}
                  </button>
                  <button className="secondary-btn" onClick={handleExportAll}>
                    <MaterialIcon name="download" /> {t('settings.exportSeparateFiles')}
                  </button>
                </div>
              </div>

              {!IS_DEMO_MODE && (
              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3>{t('settings.importAllData')}</h3>
                  <Tooltip content={t('settings.tooltips.importAllData')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.importAllDataHelp')}</p>
                <label className="primary-btn import-label">
                  <MaterialIcon name="upload" /> {t('settings.importAllDataJson')}
                  <input type="file" accept=".json" onChange={handleImportAllJSON} hidden />
                </label>
              </div>
              )}

              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="table_view" /> {t('workbookImport.title')}</h3>
                </div>
                <p className="setting-help">{t('workbookImport.settingsHelp')}</p>
                <div className="import-buttons">
                  {!IS_DEMO_MODE && (
                    <button type="button" className="primary-btn" onClick={() => setIsWorkbookImportOpen(true)}>
                      <MaterialIcon name="upload_file" /> {t('workbookImport.openButton')}
                    </button>
                  )}
                  <button type="button" className="secondary-btn" onClick={handleDownloadWorkbookTemplate}>
                    <MaterialIcon name="download" /> {t('workbookImport.downloadTemplate')}
                  </button>
                </div>
                <WorkbookImportDialog
                  isOpen={isWorkbookImportOpen}
                  onClose={() => setIsWorkbookImportOpen(false)}
                  onImported={() => setExpenseData(loadExpenseTrackerData())}
                />
                <p className="setting-help">{t('expenseWorkbookImport.settingsHelp')}</p>
                <div className="import-buttons">
                  {!IS_DEMO_MODE && (
                    <button type="button" className="primary-btn" onClick={openExpenseWorkbookImport}>
                      <MaterialIcon name="receipt_long" /> {t('expenseWorkbookImport.openButton')}
                    </button>
                  )}
                  <button type="button" className="secondary-btn" onClick={handleDownloadExpenseTemplate}>
                    <MaterialIcon name="download" /> {t('expenseWorkbookImport.downloadTemplate')}
                  </button>
                </div>
                <ExpenseWorkbookImportDialog
                  isOpen={isExpenseWorkbookOpen}
                  onClose={() => setIsExpenseWorkbookOpen(false)}
                  getCurrent={getExpenseWorkbookData}
                  onApply={applyExpenseWorkbook}
                />
                <p className="setting-help">{t('operationsWorkbookImport.settingsHelp')}</p>
                <div className="import-buttons">
                  {!IS_DEMO_MODE && (
                    <button type="button" className="primary-btn" onClick={openOperationsImport}>
                      <MaterialIcon name="swap_horiz" /> {t('operationsWorkbookImport.openButton')}
                    </button>
                  )}
                  <button type="button" className="secondary-btn" onClick={handleDownloadOperationsTemplate}>
                    <MaterialIcon name="download" /> {t('operationsWorkbookImport.downloadTemplate')}
                  </button>
                </div>
                <OperationsWorkbookImportDialog
                  isOpen={isOperationsImportOpen}
                  onClose={() => setIsOperationsImportOpen(false)}
                  getCurrent={getNetWorthForOperations}
                  onApply={applyOperationsImport}
                />
              </div>

              {!IS_DEMO_MODE && (
              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3>{t('settings.importIndividualFiles')}</h3>
                  <Tooltip content={t('settings.tooltips.importIndividualFiles')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.importIndividualFilesHelp')}</p>
                <div className="import-buttons">
                  <label className="secondary-btn import-label">
                    <MaterialIcon name="upload" /> {t('settings.importFireCalculator')}
                    <input type="file" accept=".csv" onChange={handleImportFire} hidden />
                  </label>
                  <label className="secondary-btn import-label">
                    <MaterialIcon name="upload" /> {t('settings.importAssetAllocation')}
                    <input type="file" accept=".csv" onChange={handleImportAssets} hidden />
                  </label>
                  <label className="secondary-btn import-label">
                    <MaterialIcon name="upload" /> {t('settings.importCashflowTracker')}
                    <input type="file" accept=".csv" onChange={handleImportCashflow} hidden />
                  </label>
                  <label className="secondary-btn import-label">
                    <MaterialIcon name="upload" /> {t('settings.importNetWorthTracker')}
                    <input type="file" accept=".json" onChange={handleImportNetWorth} hidden />
                  </label>
                </div>
              </div>
              )}

              {!isDeviceClient() && <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="school" /> {t('settings.guidedTour')}</h3>
                  <Tooltip content={t('settings.tooltips.guidedTour')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.guidedTourHelp')}</p>
                <button className="secondary-btn" onClick={() => {
                  clearTourPreference();
                  clearQuestionnairePromptPreference();
                  window.location.href = '/';
                }}>
                  <MaterialIcon name="refresh" /> {t('settings.restartTour')}
                </button>
              </div>}

              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="quiz" /> {t('settings.fireQuestionnaire')}</h3>
                  <Tooltip content={t('settings.tooltips.fireQuestionnaire')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.fireQuestionnaireHelp')}</p>
                <button className="secondary-btn" onClick={() => navigate('/questionnaire')}>
                  <MaterialIcon name="edit" /> {t('settings.retakeQuestionnaire')}
                </button>
              </div>

              {!IS_DEMO_MODE && (
              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="inventory_2" /> {t('settings.demoData')}</h3>
                  <Tooltip content={t('settings.tooltips.demoData')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.demoDataHelp')}</p>
                <button className="secondary-btn" onClick={handleLoadDemoData}>
                  <MaterialIcon name="sports_esports" /> {t('settings.loadDemoData')}
                </button>
              </div>
              )}

              {!IS_DEMO_MODE && (
              <div className="data-management-group danger-zone">
                <h3><MaterialIcon name="warning" /> {t('settings.dangerZone')}</h3>
                <p className="setting-help">{t('settings.actionCannotBeUndone')}</p>
                <button className="danger-btn" onClick={() => { void handleResetAll(); }}>
                  <MaterialIcon name="delete" /> {t('settings.resetAllData')}
                </button>
              </div>
              )}
            </div>
          )}
        </section>

        {/* {t('settings.support')} & Feedback */}
        <section className="settings-section collapsible-section" data-settings-section="support" hidden={isSectionHidden('support')}>
          <button 
            className="collapsible-header" 
            onClick={() => toggleSection('support')}
            aria-expanded={!isSectionCollapsed('support')}
            aria-controls="support-content"
          >
            <h2><MaterialIcon name="help" /> {t('settings.sections.support')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('support')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('support') && (
            <div id="support-content" className="collapsible-content">
              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="bug_report" /> {t('settings.reportBug')}</h3>
                  <Tooltip content={t('settings.tooltips.reportBug')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.reportBugHelp')}</p>
                <a 
                  href="https://github.com/fire-tools-inc/app/issues/new?template=bug_report.yml" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="secondary-btn external-link-btn"
                >
                  <MaterialIcon name="open_in_new" /> {t('settings.reportBug')}
                </a>
              </div>

              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="lightbulb" /> {t('settings.requestFeature')}</h3>
                  <Tooltip content={t('settings.tooltips.requestFeature')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.requestFeatureHelp')}</p>
                <a 
                  href="https://github.com/fire-tools-inc/app/issues/new?template=feature_request.yml" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="secondary-btn external-link-btn"
                >
                  <MaterialIcon name="open_in_new" /> {t('settings.requestFeature')}
                </a>
              </div>

              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="palette" /> {t('settings.uxUiSuggestion')}</h3>
                  <Tooltip content={t('settings.tooltips.uxUiSuggestion')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.uxUiSuggestionHelp')}</p>
                <a 
                  href="https://github.com/fire-tools-inc/app/issues/new?template=ux_ui_suggestion.yml" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="secondary-btn external-link-btn"
                >
                  <MaterialIcon name="open_in_new" /> {t('settings.suggestUxUiImprovement')}
                </a>
              </div>

              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="security" /> {t('settings.reportSecurityIssue')}</h3>
                  <Tooltip content={t('settings.tooltips.reportSecurityIssue')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.reportSecurityIssueHelp')}</p>
                <a 
                  href="https://github.com/fire-tools-inc/app/security/advisories/new" 
                  target="_blank" 
                  rel="noopener noreferrer"
                  className="secondary-btn external-link-btn"
                >
                  <MaterialIcon name="open_in_new" /> {t('settings.reportSecurityIssue')}
                </a>
              </div>

              <div className="data-management-group">
                <div className="subsection-header-with-tooltip">
                  <h3><MaterialIcon name="menu_book" /> {t('settings.documentation')}</h3>
                  <Tooltip content={t('settings.tooltips.documentation')} position="right" maxWidth={350}>
                    <span className="info-icon" aria-label={t('common.moreInfo')}>i</span>
                  </Tooltip>
                </div>
                <p className="setting-help">{t('settings.documentationHelp')}</p>
                <div className="export-buttons">
                  <a 
                    href="https://github.com/fire-tools-inc/app/blob/main/README.md" 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="secondary-btn external-link-btn"
                  >
                    <MaterialIcon name="open_in_new" /> README
                  </a>
                  <a 
                    href="https://github.com/fire-tools-inc/app/blob/main/CONTRIBUTING.md" 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="secondary-btn external-link-btn"
                  >
                    <MaterialIcon name="open_in_new" /> {t('settings.contributingGuide')}
                  </a>
                  <a 
                    href="https://github.com/fire-tools-inc/app/blob/main/SUPPORT.md" 
                    target="_blank" 
                    rel="noopener noreferrer"
                    className="secondary-btn external-link-btn"
                  >
                    <MaterialIcon name="open_in_new" /> {t('settings.support')}
                  </a>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Audit Log */}
        <section className="settings-section collapsible-section" data-settings-section="auditLog" hidden={isSectionHidden('auditLog')}>
          <button
            className="collapsible-header"
            onClick={() => toggleSection('auditLog')}
            aria-expanded={!isSectionCollapsed('auditLog')}
            aria-controls="audit-log-content"
          >
            <h2><MaterialIcon name="history" /> {t('settings.sections.auditLog')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('auditLog')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('auditLog') && (
            <div id="audit-log-content" className="collapsible-content">
              <p className="setting-help" style={{ marginBottom: '1rem' }}>
                <MaterialIcon name="privacy_tip" size="small" /> {t('auditLog.privacyNote')}
              </p>

              <div className="audit-log-filters" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'flex-end', marginBottom: '1rem' }}>
                <div className="form-group" style={{ margin: 0 }}>
                  <label htmlFor="auditActionFilter">{t('auditLog.filters.action')}</label>
                  <select
                    id="auditActionFilter"
                    value={auditActionFilter}
                    onChange={(e) => setAuditActionFilter(e.target.value as AuditActionType | 'all')}
                  >
                    <option value="all">{t('auditLog.filters.all')}</option>
                    {AUDIT_ACTION_TYPES.map(action => (
                      <option key={action} value={action}>{t(`auditLog.actions.${action}`)}</option>
                    ))}
                  </select>
                </div>
                <div className="form-group" style={{ margin: 0 }}>
                  <label htmlFor="auditFromDate">{t('auditLog.filters.from')}</label>
                  <input
                    id="auditFromDate"
                    type="date"
                    value={auditFromDate}
                    onChange={(e) => setAuditFromDate(e.target.value)}
                  />
                </div>
                <div className="form-group" style={{ margin: 0 }}>
                  <label htmlFor="auditToDate">{t('auditLog.filters.to')}</label>
                  <input
                    id="auditToDate"
                    type="date"
                    value={auditToDate}
                    onChange={(e) => setAuditToDate(e.target.value)}
                  />
                </div>
                <button type="button" className="secondary-btn" onClick={handleResetAuditFilters}>
                  {t('auditLog.filters.reset')}
                </button>
              </div>

              <p className="setting-help" style={{ marginBottom: '0.5rem' }}>
                {t('auditLog.count', { count: filteredAuditEntries.length })}
              </p>

              {filteredAuditEntries.length === 0 ? (
                <p className="setting-help">{t('auditLog.empty')}</p>
              ) : (
                <table className="audit-log-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr>
                      <th style={{ textAlign: 'left' }}>{t('auditLog.columns.timestamp')}</th>
                      <th style={{ textAlign: 'left' }}>{t('auditLog.columns.action')}</th>
                      <th style={{ textAlign: 'left' }}>{t('auditLog.columns.details')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAuditEntries.map(entry => {
                      const isExpanded = expandedAuditEntries.has(entry.id);
                      const payloadKeys = Object.keys(entry.payload);
                      return (
                        <tr key={entry.id}>
                          <td style={{ whiteSpace: 'nowrap', verticalAlign: 'top' }}>{new Date(entry.timestamp).toLocaleString()}</td>
                          <td style={{ verticalAlign: 'top' }}>{t(`auditLog.actions.${entry.actionType}`)}</td>
                          <td style={{ verticalAlign: 'top' }}>
                            {payloadKeys.length === 0 ? (
                              <span className="setting-help">—</span>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="footer-link-btn"
                                  onClick={() => toggleAuditEntry(entry.id)}
                                  aria-expanded={isExpanded}
                                >
                                  {isExpanded ? t('auditLog.hideDetails') : t('auditLog.showDetails')}
                                </button>
                                {isExpanded && (
                                  <ul style={{ margin: '0.25rem 0 0', paddingLeft: '1.1rem' }}>
                                    {payloadKeys.map(key => (
                                      <li key={key}><strong>{key}:</strong> {String(entry.payload[key])}</li>
                                    ))}
                                  </ul>
                                )}
                              </>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              {auditEntries.length > 0 && (
                <div style={{ marginTop: '1rem' }}>
                  <button type="button" className="danger-btn" onClick={handleClearAuditLog}>
                    <MaterialIcon name="delete" /> {t('auditLog.clear')}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* About */}
        <section className="settings-section collapsible-section" data-settings-section="about" hidden={isSectionHidden('about')}>
          <button
            className="collapsible-header"
            onClick={() => toggleSection('about')}
            aria-expanded={!isSectionCollapsed('about')}
            aria-controls="about-content"
          >
            <h2><MaterialIcon name="info" /> {t('settings.sections.about')} <MaterialIcon name="expand_more" size="small" className={`collapse-chevron${!(isSectionCollapsed('about')) ? ' is-open' : ''}`} /></h2>
          </button>
          {!isSectionCollapsed('about') && (
            <div id="about-content" className="collapsible-content">
              <AboutSection />
            </div>
          )}
        </section>
      </div>
      
      {/* Category Manager Dialog */}
      {showCategoryManager && expenseData && (
        <CategoryManagerDialog
          customCategories={expenseData.customCategories || []}
          categoryOverrides={expenseData.categoryOverrides || []}
          onAddCategory={handleAddCategory}
          onUpdateCategory={handleUpdateCategory}
          onDeleteCategory={handleDeleteCategory}
          onUpdateBuiltInCategory={handleUpdateBuiltInCategory}
          onClose={() => setShowCategoryManager(false)}
          getExpenseCountForCategory={getExpenseCountForCategory}
          getPlanningReferenceCount={categoryId => planningCategoryReferenceCount(expenseData, categoryId)}
        />
      )}
    </main>
  );
};
