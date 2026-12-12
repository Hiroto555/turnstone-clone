import { app, BrowserWindow, ipcMain, session } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DesktopInfo } from '@turnstone/shared';

const page = join(import.meta.dirname, 'renderer', 'index.html');
let window: BrowserWindow | null = null;

async function openWindow() {
  window = new BrowserWindow({
    width: 1080,
    height: 720,
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.on('closed', () => { window = null; });
  await window.loadFile(page);
}

// Electron emits ready only after the ESM entry point finishes evaluating.
app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  ipcMain.handle('turnstone:info', (event): DesktopInfo => {
    if (!window || event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== pathToFileURL(page).href) {
      throw new Error('Forbidden');
    }
    return { version: app.getVersion() };
  });
  app.on('activate', () => { if (!window) void openWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  return openWindow();
}).catch(() => {
  console.error('Desktop startup failed');
  app.exit(1);
});
