import { expect, it, vi } from 'vitest';

const { ready, signalReady, loadFile, windows, webContents } = vi.hoisted(() => {
  let signalReady!: () => void;
  const ready = new Promise<void>(resolve => { signalReady = resolve; });
  const webContents = { setWindowOpenHandler: vi.fn(), on: vi.fn() };
  return { ready, signalReady, loadFile: vi.fn(), windows: vi.fn(), webContents };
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
