import { expect, it, vi } from 'vitest';
import { Auth } from '../src/auth.js';
import { app, powerMonitor } from 'electron';

const stop = vi.hoisted(() => vi.fn());
const resume = vi.hoisted(() => vi.fn());

const { ready, signalReady, loadFile, windows, webContents } = vi.hoisted(() => {
  let signalReady!: () => void;
  const ready = new Promise<void>(resolve => { signalReady = resolve; });
  const webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() };
  return { ready, signalReady, loadFile: vi.fn(), windows: vi.fn(), webContents };
});

vi.mock('../src/supervisor.js', () => ({
  Supervisor: class { start = vi.fn(); stop = stop; resume = resume },
}));

vi.mock('electron', () => ({
  app: { whenReady: () => ready, on: vi.fn(), exit: vi.fn(), requestSingleInstanceLock: () => true,
    getVersion: () => '1', getPath: () => '/profile' },
  safeStorage: {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  session: { defaultSession: {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  } },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: class {
    constructor(options: unknown) { windows(options); }
    webContents = webContents;
    on = vi.fn();
    loadFile = loadFile;
  },
}));

it('finishes evaluating the entry point before Electron signals ready', async () => {
  await import('../src/main.js');
  expect(loadFile).not.toHaveBeenCalled();
  signalReady();
  await ready;
  expect(loadFile).toHaveBeenCalledOnce();
  const [open] = webContents.setWindowOpenHandler.mock.calls[0]!;
  expect(open({ url: 'https://example.org/' })).toEqual({ action: 'deny' });
  for (const name of ['will-navigate', 'will-frame-navigate']) {
    const preventDefault = vi.fn();
    const [, handle] = webContents.on.mock.calls.find(([event]) => event === name)!;
    handle({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  }
  expect(windows).toHaveBeenCalledWith(expect.objectContaining({
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false,
      preload: expect.stringMatching(/preload\.cjs$/),
    },
  }));
});

it('aborts the broker before draining and does not exit during drain or ordinary navigation', async () => {
  await import('../src/main.js');
  signalReady();
  await ready;
  let finish!: () => void;
  const drain = vi.spyOn(Auth.prototype, 'dispose').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const wake = vi.mocked(powerMonitor.on).mock.calls.find(([name]) => String(name) === 'resume')![1] as () => void;
  wake();
  expect(resume).toHaveBeenCalledOnce();
  webContents.on.mock.calls.find(([name]) => name === 'did-start-navigation')![1]();
  expect(drain).not.toHaveBeenCalled();
  const quit = vi.mocked(app.on).mock.calls.find(([name]) => String(name) === 'before-quit')![1] as
    (event: { preventDefault(): void }) => void;
  quit({ preventDefault: vi.fn() });
  quit({ preventDefault: vi.fn() });
  expect(stop).toHaveBeenCalledOnce();
  expect(powerMonitor.off).toHaveBeenCalledExactlyOnceWith('resume', wake);
  expect(stop).toHaveBeenCalledBefore(drain);
  expect(drain).toHaveBeenCalledOnce();
  await Promise.resolve();
  expect(app.exit).not.toHaveBeenCalled();
  finish();
  await vi.waitFor(() => expect(app.exit).toHaveBeenCalledExactlyOnceWith(0));
});
