import electron = require('electron');
import type { Notice, WorkspaceBridge } from './bridge.js';

const ipc = electron.ipcRenderer;
const bridge: WorkspaceBridge = {
  getInfo: () => ipc.invoke('turnstone:info'),
  retryCore: () => ipc.invoke('turnstone:retryCore'),
  health: input => ipc.invoke('turnstone:health', input),
  listBots: input => ipc.invoke('turnstone:listBots', input),
  createBot: (input, key) => ipc.invoke('turnstone:createBot', input, key),
  listThreads: input => ipc.invoke('turnstone:listThreads', input),
  createThread: (input, key) => ipc.invoke('turnstone:createThread', input, key),
  getThread: input => ipc.invoke('turnstone:getThread', input),
  startRun: (input, key) => ipc.invoke('turnstone:startRun', input, key),
  getRun: input => ipc.invoke('turnstone:getRun', input),
  cancelRun: (input, key) => ipc.invoke('turnstone:cancelRun', input, key),
  readBrain: input => ipc.invoke('turnstone:readBrain', input),
  commitBrain: (input, key) => ipc.invoke('turnstone:commitBrain', input, key),
  listRoutines: input => ipc.invoke('turnstone:listRoutines', input),
  createRoutine: (input, key) => ipc.invoke('turnstone:createRoutine', input, key),
  setRoutineEnabled: (input, key) => ipc.invoke('turnstone:setRoutineEnabled', input, key),
  listPullRequests: repository => ipc.invoke('turnstone:listPullRequests', repository),
  status: provider => ipc.invoke('turnstone:status', provider),
  signIn: provider => ipc.invoke('turnstone:signIn', provider),
  signOut: provider => ipc.invoke('turnstone:signOut', provider),
  subscribe(threadId, after, listener, onConnection) {
    const id = crypto.randomUUID();
    const receive = (_: Electron.IpcRendererEvent, key: string, notice: Notice) => {
      if (key !== id) return;
      if ('event' in notice) listener(notice.event);
      else onConnection?.(notice.connection);
    };
    let active = true;
    ipc.on('turnstone:notice', receive);
    void ipc.invoke('turnstone:subscribe', id, threadId, after).catch(() => {
      if (active) onConnection?.('reconnecting');
    });
    return () => {
      if (!active) return;
      active = false;
      ipc.removeListener('turnstone:notice', receive);
      void ipc.invoke('turnstone:unsubscribe', id).catch(() => {});
    };
  },
};

electron.contextBridge.exposeInMainWorld('turnstone', Object.freeze(bridge));
