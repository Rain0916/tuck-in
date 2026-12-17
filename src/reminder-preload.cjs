'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('reminderApi', {
  onShow: cb => {
    const handler = (_ev, data) => cb(data);
    ipcRenderer.on('reminder:data', handler);
    return () => ipcRenderer.removeListener('reminder:data', handler);
  },
  done: payload => ipcRenderer.send('reminder:done', payload),
  snooze: payload => ipcRenderer.send('reminder:snooze', payload),
  openCalendar: payload => ipcRenderer.send('reminder:open-calendar', payload),
  dismiss: () => ipcRenderer.send('reminder:dismiss'),
});
