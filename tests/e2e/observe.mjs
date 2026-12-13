import { subscribe } from 'node:diagnostics_channel';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { platform } from 'node:process';
import { URLSearchParams } from 'node:url';

// Keep native clicks and keystrokes out of the test profile on a shared Mac.
// Playwright still drives the live renderer, including its focus and tab order.
if (platform === 'darwin') {
  const { app } = createRequire(import.meta.url)('electron');
  app.on('browser-window-created', (_event, window) => {
    window.setFocusable(false);
    window.setIgnoreMouseEvents(true);
    window.webContents.setBackgroundThrottling(false);
    window.on('show', () => window.hide());
    window.webContents.once('did-finish-load', () => window.hide());
  });
}

// Main only. Observe real forks and outgoing SSE headers, never the authorization field.
const core = resolve(import.meta.dirname, '../../apps/desktop/dist/core.mjs');
const pids = [];
const subscriptions = [];
const requests = [];
globalThis.observed = { pids, subscriptions };
globalThis.coreRequests = requests;

subscribe('child_process', ({ process: child }) => {
  child.once('spawn', () => {
    if (child.spawnargs[1] !== core) return;
    pids.push(child.pid);
    child.on('message', ({ type, runId, attempt }) => {
      if (type === 'approve' || type === 'model') requests.push({ type, runId, attempt, pid: child.pid });
    });
  });
});

subscribe('undici:client:sendHeaders', ({ request, headers }) => {
  if (!request.path.startsWith('/v1/events?')) return;
  subscriptions.push({
    thread: new URLSearchParams(request.path.split('?')[1]).get('threadId'),
    cursor: /^last-event-id: *(\d+)/im.exec(headers)?.[1],
  });
});
