import { subscribe } from 'node:diagnostics_channel';
import { resolve } from 'node:path';
import { URLSearchParams } from 'node:url';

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
