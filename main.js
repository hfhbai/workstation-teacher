const { app, BrowserWindow, shell, Menu } = require('electron');
const path = require('path');

// 数据目录固定用英文路径，避免中文 productName 带来的路径兼容问题
app.setPath('userData', path.join(app.getPath('appData'), 'WorkstationTeacher'));

// 单实例：避免重复打开多个工作台实例
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  function createWindow() {
    const win = new BrowserWindow({
      width: 1366,
      height: 860,
      minWidth: 1024,
      minHeight: 640,
      title: '教师班主任工作台',
      backgroundColor: '#f5f5f4',
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    // 去掉系统菜单栏，界面更像一个独立应用
    Menu.setApplicationMenu(null);

    win.loadFile(path.join(__dirname, 'dist', 'index.html'));

    // 外部链接（如 AI 服务商官网）交给系统默认浏览器打开
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
  }

  app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
