import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendSyncEngine, type BackendSyncEngineOptions } from '../../src/utils/backendSync/engine';
import type { ResolvedBackend } from '../../src/utils/apiBase';
import { loadFireCalculatorInputs, saveFireCalculatorInputs } from '../../src/utils/cookieStorage';
import { saveDevicePairing, type DeviceAccess } from '../../src/utils/deviceClient';
import { expectDiagnostic } from './diagnostics';
import { FakeSyncServer } from './backendSyncFakeServer';
import { calculatorFixture } from './backendSyncFixtures';

const TOKEN = 'synthetic-device-token';
const device: ResolvedBackend = { baseUrl: 'http://desktop.test/api/v1', token: TOKEN, mode: 'device' };

let server: FakeSyncServer;
let engines: BackendSyncEngine[] = [];
let backup: ReturnType<typeof vi.fn<() => Promise<{ ok: boolean; error?: string }>>>;

function createEngine(options: BackendSyncEngineOptions = {}): BackendSyncEngine {
  const engine = new BackendSyncEngine({
    resolveBackend: async () => device,
    expectsBackend: () => true,
    createBackup: backup,
    flushDelayMs: 0,
    pollIntervalMs: 60_000,
    bootTimeoutMs: 2_000,
    ...options,
  });
  engines.push(engine);
  return engine;
}

async function settle(engine: BackendSyncEngine): Promise<void> {
  await engine.whenIdle();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await engine.whenIdle();
}

const pairAs = (access: DeviceAccess) => saveDevicePairing({
  token: TOKEN, device: { id: 'synthetic-device', name: 'Synthetic phone', access },
});
const writes = () => server.requests.filter((request) => request.method !== 'GET');
const calculatorWrites = () => writes().filter((request) => request.path === '/state/calculator');
const desktopSavings = () => (server.data('calculator') as { initialSavings: number }).initialSavings;

beforeEach(() => {
  localStorage.clear();
  server = new FakeSyncServer();
  server.requiredToken = TOKEN;
  vi.stubGlobal('fetch', vi.fn(server.fetch));
  backup = vi.fn(async () => ({ ok: true }));
});

afterEach(() => {
  engines.forEach((engine) => engine.dispose());
  engines = [];
  vi.unstubAllGlobals();
});

describe('paired device with full access', () => {
  beforeEach(() => pairAs('full'));

  it('takes the desktop copy when the device is empty', async () => {
    server.seed('calculator', calculatorFixture(), true);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    expect(loadFireCalculatorInputs()?.initialSavings).toBe(123456);
    expect(engine.getStatus().conflicts).toEqual([]);
    expect(calculatorWrites()).toEqual([]);
  });

  it('asks which copy to keep, and backs up the desktop before the device copy replaces it', async () => {
    saveFireCalculatorInputs(calculatorFixture());
    server.seed('calculator', { ...calculatorFixture(), initialSavings: 1 }, true);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    expect(engine.getStatus().conflicts).toEqual(['calculator']);
    expect(calculatorWrites()).toEqual([]);

    await engine.resolveConflicts('device');
    await settle(engine);
    expect(backup).toHaveBeenCalledOnce();
    expect(desktopSavings()).toBe(123456);
    expect(engine.getStatus().conflicts).toEqual([]);
  });

  it('leaves the desktop untouched when its backup fails', async () => {
    backup = vi.fn(async () => ({ ok: false, error: 'synthetic backup failure' }));
    saveFireCalculatorInputs(calculatorFixture());
    server.seed('calculator', { ...calculatorFixture(), initialSavings: 1 }, true);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    await engine.resolveConflicts('device');
    await settle(engine);
    expect(desktopSavings()).toBe(1);
    expect(engine.getStatus().issues).toEqual([{ domain: 'calculator', kind: 'backupFailed', message: 'synthetic backup failure' }]);
  });

  it('asks before replacing data on a desktop that never initialized the domain', async () => {
    saveFireCalculatorInputs(calculatorFixture());
    server.seed('calculator', { ...calculatorFixture(), initialSavings: 1 }, false);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    expect(engine.getStatus().conflicts).toEqual(['calculator']);
    expect(desktopSavings()).toBe(1);
  });

  it('saves edits made on the device to the desktop', async () => {
    server.seed('calculator', calculatorFixture(), true);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    saveFireCalculatorInputs({ ...calculatorFixture(), initialSavings: 2222 });
    await engine.flushNow();
    await settle(engine);
    expect(desktopSavings()).toBe(2222);
  });
});

describe('paired view-only device', () => {
  beforeEach(() => pairAs('read'));

  it('mirrors the desktop without asking, initializing or writing', async () => {
    saveFireCalculatorInputs({ ...calculatorFixture(), initialSavings: 99 });
    server.seed('calculator', calculatorFixture(), true);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    expect(loadFireCalculatorInputs()?.initialSavings).toBe(123456);
    expect(engine.getStatus().conflicts).toEqual([]);
    expect(writes()).toEqual([]);
    expect(backup).not.toHaveBeenCalled();
  });

  it('does not initialize a domain the desktop has not initialized', async () => {
    server.seed('calculator', calculatorFixture(), false);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    expect(loadFireCalculatorInputs()?.initialSavings).toBe(123456);
    expect(server.isInitialized('calculator')).toBe(false);
    expect(writes()).toEqual([]);
  });

  it('keeps mirroring an uninitialized domain without reloading it on every poll', async () => {
    server.seed('calculator', calculatorFixture(), false);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    const events: number[] = [];
    engine.subscribeRemoteChanges((event) => events.push(event.generation));
    const reads = () => server.requestsTo('GET', '/state/calculator').length;
    const before = reads();

    await engine.pollNow();
    await settle(engine);
    await engine.pollNow();
    await settle(engine);
    expect(reads()).toBe(before);
    expect(events).toEqual([]);

    server.agentWrite('calculator', { set: { inputs: { ...calculatorFixture(), initialSavings: 4242 } } });
    await engine.pollNow();
    await settle(engine);
    expect(loadFireCalculatorInputs()?.initialSavings).toBe(4242);
    expect(reads()).toBe(before + 1);
    expect(server.isInitialized('calculator')).toBe(false);
  });

  it('lists a refused edit, restores the desktop data and stays connected', async () => {
    server.seed('calculator', calculatorFixture(), true);
    server.validators.calculator = () => ({
      status: 403, code: 'read_only_device', message: 'This device is paired as view only, so the change was not saved.',
    });
    const engine = createEngine();
    await engine.init();
    await settle(engine);

    saveFireCalculatorInputs({ ...calculatorFixture(), initialSavings: 5 });
    await engine.flushNow();
    await settle(engine);

    expectDiagnostic('error', 'The database refused a change.');
    const status = engine.getStatus();
    expect(status.state).toBe('saved');
    expect(status.rejected).toHaveLength(1);
    expect(status.rejected[0]).toMatchObject({ domain: 'calculator', status: 403, code: 'read_only_device' });
    expect(desktopSavings()).toBe(123456);
    expect(loadFireCalculatorInputs()?.initialSavings).toBe(123456);
  });

  it('still treats any other 403 as lost access', async () => {
    server.seed('calculator', calculatorFixture(), true);
    const engine = createEngine();
    await engine.init();
    await settle(engine);
    server.validators.calculator = () => ({ status: 403, code: 'desktop_only', message: 'Not available to devices.' });
    saveFireCalculatorInputs({ ...calculatorFixture(), initialSavings: 5 });
    await engine.flushNow();
    await settle(engine);
    expectDiagnostic('error', 'The backend rejected the access token.');
    expect(engine.getStatus().state).toBe('unauthorized');
  });
});
