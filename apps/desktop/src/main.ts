import { app, BrowserWindow, clipboard, dialog, ipcMain, powerMonitor, safeStorage, session, shell } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Auth, Vault } from './auth.js';
import { register } from './ipc.js';
import { Supervisor } from './supervisor.js';

const page = join(import.meta.dirname, 'renderer', 'index.html');
let window: BrowserWindow | null = null;

async function openWindow(disconnect: () => void) {
  window = new BrowserWindow({
    width: 1260, height: 820, minWidth: 680, minHeight: 540,
    backgroundColor: '#f7f8f6',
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
  window.webContents.on('will-frame-navigate', event => event.preventDefault());
  window.webContents.on('did-start-navigation', disconnect);
  window.webContents.on('render-process-gone', disconnect);
  window.on('closed', () => { disconnect(); window = null; });
  await window.loadFile(page);
}

function startup() {
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  const home = app.getPath('userData');
  const auth = new Auth(new Vault(join(home, 'vault'), safeStorage), join(home, 'codex'), {
    async confirm(provider) {
      if (!window) return false;
      const result = await dialog.showMessageBox(window, {
        type: 'question', buttons: ['キャンセル', '取り込む'], defaultId: 0, cancelId: 0,
        message: (provider === 'openai' ? 'OpenAI API キー' : 'GitHub トークン') +
          'をクリップボードから取り込みますか？',
        detail: 'OS の暗号化機能で保存し、取り込んだ値をクリップボードから消去します。',
      });
      return result.response === 1;
    },
    readText: () => clipboard.readText(), clear: () => clipboard.clear(),
    openExternal: url => shell.openExternal(url),
  });
  const core = new Supervisor(join(home, 'runtime'), {
    stream: auth.stream.bind(auth),
    listOpen: auth.listOpen.bind(auth),
    get: auth.getPullRequest.bind(auth),
    async approve({ provider, runId, attempt }, signal) {
      if (!window && !stopping && !signal.aborted && process.platform === 'darwin') {
        await openWindow(disconnect);
      }
      if (stopping || !window || window.isDestroyed() || signal.aborted) return false;
      const result = await dialog.showMessageBox(window, {
        signal, type: 'question', buttons: ['拒否', 'この 1 回だけ許可'], defaultId: 0, cancelId: 0,
        message: (provider === 'openai' ? 'OpenAI API' : 'ChatGPT') + ' に送信しますか？',
        detail: 'Bot の指示、会話、共有・個別の Brain、調査対象のデータが含まれる場合があります。' +
          '\n実行 ' + runId + ' · 試行 ' + attempt,
      });
      return result.response === 1 && !signal.aborted;
    },
  });
  const resumes = new EventTarget();
  const stopStreams = register(ipcMain, () => window?.webContents, pathToFileURL(page).href, {
    resumes,
    version: app.getVersion(), coreState: () => core.status(), endpoint: core.current, retryCore: () => core.retryNow(),
    status: id => auth.status(id), signIn: id => auth.signIn(id), signOut: id => auth.signOut(id),
    listPullRequests: repo => auth.listPullRequests(repo),
  });
  const disconnect = () => { stopStreams(); auth.cancelPending(); };
  let stopping = false;
  const resume = () => {
    if (core.resume()) resumes.dispatchEvent(new Event('resume'));
  };
  powerMonitor.on('resume', resume);
  function shutdown(failed: boolean) {
    if (stopping) return;
    stopping = true;
    powerMonitor.off('resume', resume);
    stopStreams();
    // stop() aborts the private broker synchronously before Codex begins draining.
    void Promise.allSettled([core.stop(), auth.dispose()]).then(results => {
      app.exit(failed || results.some(result => result.status === 'rejected') ? 1 : 0);
    });
  }
  app.on('before-quit', event => {
    event.preventDefault();
    shutdown(false);
  });
  app.on('activate', () => { if (!window && !stopping) void openWindow(disconnect); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  core.start();
  return openWindow(disconnect).catch(() => shutdown(true));
}

// Electron emits ready only after the ESM entry point finishes evaluating.
if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(startup).catch(() => {
  console.error('Desktop startup failed');
  app.exit(1);
});
