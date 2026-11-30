// electron/preload.js — 把桌面端自动更新事件桥接到 MailHub 网页界面
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mailhubDesktop', {
  // 订阅更新状态: { type: 'checking'|'available'|'not-available'|'downloaded'|'error', version?, message? }
  onUpdateStatus: function (callback) {
    ipcRenderer.on('update-status', function (_e, payload) { callback(payload); });
  },
  // 立即安装已下载的更新（退出并安装）
  installUpdate: function () { ipcRenderer.invoke('install-update'); },
  desktop: true,
});
