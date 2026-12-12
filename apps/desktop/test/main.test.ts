import { expect, it, vi } from 'vitest';

const { ready, signalReady, loadFile } = vi.hoisted(() => {
  let signalReady!: () => void;
  const ready = new Promise<void>(resolve => { signalReady = resolve; });
  return { ready, signalReady, loadFile: vi.fn() };
});

vi.mock('electron', () => ({
  app: { whenReady: () => ready, on: vi.fn() },
  session: { defaultSession: {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  } },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: class {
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
});
