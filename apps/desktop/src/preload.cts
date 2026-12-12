import electron = require('electron');
import type { BootstrapBridge } from '@turnstone/shared';

const bridge: BootstrapBridge = {
  getInfo: () => electron.ipcRenderer.invoke('turnstone:info'),
};

electron.contextBridge.exposeInMainWorld('turnstone', bridge);
