import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('thumbBridge', {
  onCapture: (handler: (payload: { mediaUrl: string; replyChannel: string }) => void) => {
    ipcRenderer.on('thumb:capture', (_evt, payload) => handler(payload));
  },
  sendReply: (replyChannel: string, payload: { ok: boolean; dataUrl?: string }) => {
    ipcRenderer.send(replyChannel, payload);
  },
});
