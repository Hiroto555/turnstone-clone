import { expect, it, vi } from 'vitest';

const { ready, signalReady, loadFile, windows } = vi.hoisted(() => {
  let signalReady!: () => void;
  const ready = new Promise<void>(resolve => { signalReady = resolve; });
  return { ready, signalReady, loadFile: vi.fn(), windows: vi.fn() };
});

vi.mock('../src/supervisor.js', () => ({
  Supervisor: class { start = vi.fn() },
}));

vi.mock('electron', () => ({
  app: { whenReady: () => ready, on: vi.fn(), requestSingleInstanceLock: () => true,
    getVersion: () => '1', getPath: () => '/profile' },
  safeStorage: {},
  session: { defaultSession: {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  } },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: class {
    constructor(options: unknown) { windows(options); }
    webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() };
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
  expect(windows).toHaveBeenCalledWith(expect.objectContaining({
    webPreferences: {
      contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false,
      preload: expect.stringMatching(/preload\.cjs$/),
    },
  }));
});
