const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('rw', {
  do: (name, arg) => ipcRenderer.invoke('do', name, arg),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s))
});
