/** The only things the selection overlay and the review card can do. */
import { contextBridge, ipcRenderer } from 'electron';
import type { CaptureBridge, CardView } from '@synqroy/app/capture';

/** Values come from our own main process. */
const on = (channel: string, cb: (value: unknown) => void): void => {
  ipcRenderer.on(channel, (_e, value: unknown) => {
    cb(value);
  });
};

const bridge: CaptureBridge = {
  init: () => ipcRenderer.invoke('capture-ui:init'),
  ready: () => ipcRenderer.invoke('capture-ui:ready'),
  done: (result) => ipcRenderer.invoke('capture-ui:done', result),
  hear: (audio) => ipcRenderer.invoke('capture-ui:hear', audio),
  command: (command) => ipcRenderer.invoke('capture-ui:command', command),
  resize: (height) => ipcRenderer.invoke('capture-ui:resize', height),
  onView: (cb) => {
    on('capture-ui:view', (view) => {
      cb(view as CardView);
    });
  },
  onConfirm: (cb) => {
    on('capture-ui:confirm', (waiting) => {
      cb(waiting as number);
    });
  },
};

contextBridge.exposeInMainWorld('synqroyCapture', bridge);
