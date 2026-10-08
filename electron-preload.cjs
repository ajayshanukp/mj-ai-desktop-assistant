const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mjDesktop', {
  openExternal: (url) => ipcRenderer.invoke('mj:open-external', url),
  captureScreen: () => ipcRenderer.invoke('mj:capture-screen'),
  listScreens: () => ipcRenderer.invoke('mj:screen-list'),
  startScreenShare: (id) => ipcRenderer.invoke('mj:screen-start', id),
  getScreenFrame: (token) => ipcRenderer.invoke('mj:screen-frame', token),
  stopScreenShare: (token) => ipcRenderer.invoke('mj:screen-stop', token),
  pauseScreenShare: (token, paused) => ipcRenderer.invoke('mj:screen-pause', token, paused === true),
  control: (action, args) => ipcRenderer.invoke('mj:computer-action', action, args || {}),
  setControlEnabled: (enabled) => ipcRenderer.invoke('mj:set-control-enabled', enabled === true),
  setAssistantName: (name) => ipcRenderer.invoke('mj:set-assistant-name', name),
  onEmergencyStop: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('mj:emergency-stop', listener);
    return () => ipcRenderer.removeListener('mj:emergency-stop', listener);
  },
  getSystemTelemetry: () => ipcRenderer.invoke('mj:system-telemetry'),
  readClipboard: () => ipcRenderer.invoke('mj:read-clipboard'),
  showNotification: (options) => ipcRenderer.invoke('mj:show-notification', options || {}),
  getAutoStart: () => ipcRenderer.invoke('mj:get-auto-start'),
  setAutoStart: (enabled) => ipcRenderer.invoke('mj:set-auto-start', enabled),
  getSecret: (name) => ipcRenderer.invoke('mj:get-secret', name),
  setSecret: (name, value) => ipcRenderer.invoke('mj:set-secret', name, value),
});
