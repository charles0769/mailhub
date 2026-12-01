// electron/main.js — MailHub 桌面壳：启动内置 Express 服务器 + 窗口加载页面 + 自动更新
const { app, BrowserWindow, shell, Menu, ipcMain } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const fs = require('fs');
const net = require('net');

// 数据目录 → 用户数据目录（打包后 asar 只读，数据必须放外面）
process.env.MAILHUB_DATA_DIR = path.join(app.getPath('userData'), 'data');
fs.mkdirSync(process.env.MAILHUB_DATA_DIR, { recursive: true });

const serverPath = path.join(__dirname, '..', 'server.js');

let mainWindow = null;
let actualPort = 0;

// ---------- 自动更新 ----------
// GitHub Releases 为更新源（package.json build.publish.provider=github）
// autoInstallOnAppQuit: 下载后默认在退出时安装；用户也可在界面点「立即重启安装」
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('update-status', payload);
  }
}
function setupUpdater() {
  autoUpdater.on('checking-for-update', function () { sendUpdateStatus({ type: 'checking' }); });
  autoUpdater.on('update-available', function (info) {
    sendUpdateStatus({ type: 'available', version: info.version });
  });
  autoUpdater.on('update-not-available', function () { sendUpdateStatus({ type: 'not-available' }); });
  autoUpdater.on('download-progress', function (p) {
    sendUpdateStatus({ type: 'progress', percent: Math.round(p.percent) });
  });
  autoUpdater.on('update-downloaded', function (info) {
    sendUpdateStatus({ type: 'downloaded', version: info.version });
  });
  autoUpdater.on('error', function (e) {
    // 静默失败（离线/网络受限），只在控制台留痕
    console.log('[updater] ' + String(e && e.message || e).slice(0, 120));
    sendUpdateStatus({ type: 'error', message: String(e && e.message || e).slice(0, 120) });
  });
  ipcMain.handle('install-update', function () {
    autoUpdater.quitAndInstall(false, true);
  });
  // 启动 3 秒后检查（避免抢首屏），每 4 小时再查一次
  setTimeout(function () { autoUpdater.checkForUpdates().catch(function () {}); }, 3000);
  setInterval(function () { autoUpdater.checkForUpdates().catch(function () {}); }, 4 * 60 * 60 * 1000);
}

function findFreePort(start) {
  return new Promise(function (resolve) {
    var port = start;
    function tryNext() {
      var srv = net.createServer();
      srv.listen(port, '127.0.0.1', function () {
        srv.close(function () { resolve(port); });
      });
      srv.on('error', function () { port += 1; if (port > start + 50) { resolve(start); } tryNext(); });
    }
    tryNext();
  });
}

async function startServer() {
  actualPort = await findFreePort(18490);
  process.env.PORT = String(actualPort);
  require(serverPath);
  // 等端口就绪
  await new Promise(function (resolve) {
    var tries = 0;
    var t = setInterval(function () {
      var s = net.connect({ host: '127.0.0.1', port: actualPort }, function () { s.destroy(); clearInterval(t); resolve(); });
      s.on('error', function () { s.destroy(); });
      if (++tries > 50) { clearInterval(t); resolve(); }
    }, 200);
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'MailHub',
    backgroundColor: '#1a1a2e',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  // 外部链接（邮件正文里的链接）用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(function (details) {
    shell.openExternal(details.url);
    return { action: 'deny' };
  });
  mainWindow.loadURL('http://127.0.0.1:' + actualPort);
}

app.whenReady().then(async function () {
  // Windows 系统通知（右下角 toast）需要 AppUserModelID
  if (process.platform === 'win32') app.setAppUserModelId('com.charles0769.mailhub');
  Menu.setApplicationMenu(null);
  setupUpdater();
  await startServer();
  createWindow();
  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  app.quit();
});
