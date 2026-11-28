/*
  教师班主任工作台 · 桌面版主进程（Electron）

  运行形态说明（不是把网页套一层壳）：
  - 界面由 Vite 构建进自定义协议 app://，渲染进程只能走协议加载，不会退化成浏览器打开 HTML；
  - 数据目录由主进程通过 IPC 交给界面，渲染层不再依赖浏览器 localStorage 的存储位置；
  - AI 请求由主进程发起（net），绕开浏览器跨域限制，不需要再手动开 ai-proxy.js；
  - 导出文件由主进程统一落盘并弹出「另存为」，不受浏览器下载目录限制；
  - 打印、全屏、版本信息、打开数据目录都走 IPC，只有主进程拿得到 Node/Electron 能力。

  Developed by @赛博老爸
*/
const { app, BrowserWindow, Menu, protocol, net, ipcMain, dialog, shell, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { pathToFileURL } = require('url');
const updater = require('./updater.js');

/* ---------- 路径与数据目录：固定英文目录，避免中文 productName 带来的兼容问题 ---------- */
const DIST = path.join(__dirname, 'dist');
const INDEX = path.join(DIST, 'index.html');
// 自动化冒烟测试用独立的数据目录；平时不设 WT_HOME，行为和正式使用完全一致
if (process.env.WT_HOME) app.setPath('appData', path.join(process.env.WT_HOME, 'appdata'));
const DATA_DIR = path.join(app.getPath('appData'), 'WorkstationTeacher');
const STORE_FILE = path.join(DATA_DIR, 'workspace.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
// 更新相关的文件：日志给用户反馈时直接发，下载缓存放本地应用数据，不混进工作台数据目录
const LOG_DIR = path.join(DATA_DIR, 'logs');
const UPDATE_DIR = path.join(process.env.LOCALAPPDATA || app.getPath('temp'), 'WorkstationTeacher', 'updates');
const LOCK_FILE = path.join(DATA_DIR, 'instance.lock');
const APP_SCHEME = 'app';
const aborters = new Map();
/*
  版本号直接读 package.json。
  不用 app.getVersion()：在 `electron main.js` 这种开发/测试启动方式下，它返回的是
  Electron 自己的版本（例如 45.4.1），会让「有没有新版本」的判断全错。
*/
const APP_VERSION = (() => {
  try {
    const v = String(require('./package.json').version || '').trim();
    if (/^\d+\.\d+\.\d+/.test(v)) return v;
  } catch (e) { }
  return app.getVersion();
})();

/*
  真正的程序文件在哪：
  - 便携版由 electron-builder 的 portable 启动器设置了 PORTABLE_EXECUTABLE_FILE，
    指向用户双击的那个 exe（此时 process.execPath 是解压到临时目录里的副本，不能覆盖）；
  - 其它形态（解压版 / 安装版）用自己的 execPath；
  - 开发模式（electron .）下 execPath 是 electron.exe，覆盖它就是毁环境，必须禁止。
*/
function resolveExe() {
  const p = process.env.PORTABLE_EXECUTABLE_FILE;
  if (p && fs.existsSync(p)) return { file: path.resolve(p), portable: true, updatable: true };
  return { file: process.execPath, portable: false, updatable: !!app.isPackaged };
}
const EXE = resolveExe();

/* ---------- 单实例：第二次打开时把已有窗口拉到前台 ---------- */
const gotLock = app.requestSingleInstanceLock();
if (gotLock) {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  });
  boot();
} else {
  // 抢不到锁：可能是同一个程序的旧版本在跑（更新完启动新版时最常见）。
  // 新版本应当接管：提示后关掉旧进程，自己起来。
  app.whenReady().then(takeoverFromOldVersion).catch(() => app.quit());
}

// 协议必须在 ready 之前声明，接管路径也要用，所以放在顶层
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);
app.setAppUserModelId('cn.cyberdad.workstation-teacher');

function boot() {
  app.whenReady().then(startUI).catch((e) => {
    dialog.showErrorBox('启动失败', '程序启动时出错：\n' + (e && e.message ? e.message : e));
    app.quit();
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}

function startUI() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(INDEX)) {
    dialog.showErrorBox('界面文件缺失', '程序目录下找不到 dist/index.html：\n' + INDEX + '\n\n请重新解压或重新下载完整的程序。');
    app.quit();
    return;
  }
  writeInstanceLock();
  registerProtocol();
  registerIpc();
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}

/* ---------- 实例信息：给「新版接管旧版」用 ---------- */
function writeInstanceLock() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LOCK_FILE, JSON.stringify({
      pid: process.pid, version: APP_VERSION, exe: EXE.file, at: Date.now(),
    }), 'utf8');
  } catch (e) { }
}

function readInstanceLock() {
  try {
    const d = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    return d && typeof d === 'object' ? d : null;
  } catch (e) { return null; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/*
  新版启动时发现旧版本占着锁：问一句，确认后结束旧进程并把界面正常打开。
  结束不了就退出，绝不留下两个实例同时写数据。
*/
async function takeoverFromOldVersion() {
  const info = readInstanceLock();
  const oldPid = info ? Number(info.pid) : 0;
  const alive = oldPid && oldPid !== process.pid && updater.processAlive(oldPid);
  const older = info && updater.isNewer(APP_VERSION, info.version || '0');

  if (!alive || !older) { app.quit(); return; }

  const choice = dialog.showMessageBoxSync({
    type: 'question',
    buttons: ['关闭旧版本并继续', '退出'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
    title: '检测到旧版本正在运行',
    message: '旧版本 v' + (info.version || '?') + ' 还开着',
    detail: '要用 v' + APP_VERSION + ' 打开，需要先关闭旧版本。\n你的数据已经保存在本机，不会丢失。',
  });
  if (choice !== 0) { app.quit(); return; }

  await updater.killPid(oldPid);
  for (let i = 0; i < 24; i++) {
    if (!updater.processAlive(oldPid)) break;
    await sleep(150);
  }
  if (updater.processAlive(oldPid)) {
    dialog.showErrorBox('旧版本没有退出', '旧版本窗口还在运行，可能是被系统保护或你没有权限。\n请手动关闭旧版本窗口，再重新打开本程序。');
    app.quit();
    return;
  }
  startUI();
}

/* ---------- app:// 协议：只把 dist 目录暴露给渲染进程 ---------- */
function registerProtocol() {
  protocol.handle(APP_SCHEME, (req) => {
    const url = new URL(req.url);
    // app://local/index.html → dist/index.html；其余路径一律相对 dist 解析，并限制在 dist 内
    let rel = decodeURIComponent(url.pathname || '/');
    if (!rel || rel === '/') rel = '/index.html';
    const file = path.normalize(path.join(DIST, rel));
    if (!file.startsWith(DIST)) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

/* ---------- 窗口 ---------- */
let mainWin = null;
function createWindow() {
  const { width: sw, height: sh } = screen.getPrimaryDisplay().workAreaSize;
  const width = Math.min(1400, Math.max(1024, Math.round(sw * 0.88)));
  const height = Math.min(900, Math.max(640, Math.round(sh * 0.88)));
  mainWin = new BrowserWindow({
    width: width,
    height: height,
    minWidth: 1024,
    minHeight: 640,
    title: '教师班主任工作台',
    backgroundColor: '#f5f5f4',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  Menu.setApplicationMenu(null);
  mainWin.removeMenu();   // Windows 上彻底去掉菜单栏（autoHideMenuBar 只是默认隐藏）

  mainWin.loadURL(APP_SCHEME + '://local/index.html');
  mainWin.once('ready-to-show', () => {
    mainWin.show();
    if (process.env.WT_SMOKE) console.log('SMOKE_READY window shown');
    // 启动后静默查一次更新：查到只在「设置 → 关于」显示一行，不弹窗、不打断
    if (!process.env.WT_SMOKE) setTimeout(() => { runCheck().catch(() => { }); }, 8000);
  });

  // 只允许自己的页面留在窗口内；外链（AI 服务商官网等）交给系统浏览器
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWin.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_SCHEME + '://local/')) { e.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });

  // 界面进程异常时给出可操作的提示，而不是白屏
  mainWin.webContents.on('render-process-gone', (_e, details) => {
    dialog.showMessageBox({ type: 'error', title: '界面进程退出', message: '工作台的界面进程异常退出（' + details.reason + '）。\n你的数据已经保存在本机，重新打开程序即可继续使用。', buttons: ['知道了'] });
  });
  mainWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    if (code === -3) return;   // 用户主动中断
    dialog.showMessageBox({ type: 'error', title: '界面加载失败', message: '加载界面失败：' + desc + '\n' + url + '\n\n请确认程序目录下的 dist/index.html 存在，或重新解压程序。', buttons: ['知道了'] });
  });
}

/* ---------- IPC ---------- */
function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function registerIpc() {
  /* 存储：整份 JSON 读写，先写临时文件再改名，避免写一半断电留下坏文件 */
  ipcMain.handle('store:load', async () => {
    try {
      return await fsp.readFile(STORE_FILE, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw new Error('读取数据失败：' + e.message);
    }
  });

  ipcMain.handle('store:save', async (_e, text) => {
    if (typeof text !== 'string') throw new Error('数据格式不对');
    await fsp.mkdir(DATA_DIR, { recursive: true });
    try { atomicWrite(STORE_FILE, text); }
    catch (e) { throw new Error('保存失败（' + (e.code || e.message) + '），可能是磁盘已满或被占用'); }
    return text.length;
  });

  // 每天第一次保存时留一份自动备份，最多保留 10 份；误清空时还有得救
  ipcMain.handle('store:backup', async () => {
    await fsp.mkdir(BACKUP_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const target = path.join(BACKUP_DIR, 'auto-' + day + '.json');
    if (!fs.existsSync(target)) {
      try { fs.copyFileSync(STORE_FILE, target); } catch (e) { return ''; }
      const olds = (await fsp.readdir(BACKUP_DIR)).filter((f) => /^auto-.*\.json$/.test(f)).sort();
      while (olds.length > 10) { try { fs.unlinkSync(path.join(BACKUP_DIR, olds.shift())); } catch (e) { } }
    }
    return target;
  });

  ipcMain.handle('store:info', () => ({ dataDir: DATA_DIR, storeFile: STORE_FILE, backupDir: BACKUP_DIR }));

  // 导出备份 / CSV：走系统「另存为」，取消时随手存到数据目录的 backups 下，不会丢
  ipcMain.handle('store:export', async (_e, payload) => {
    const name = String((payload && payload.name) || 'export.json').replace(/[\\/:*?"<>|]/g, '_');
    const content = payload && payload.content != null ? String(payload.content) : '';
    let file = '';
    try {
      const r = await dialog.showSaveDialog(mainWin, {
        title: '导出备份',
        defaultPath: path.join(app.getPath('documents'), name),
        filters: [{ name: name.toLowerCase().endsWith('.csv') ? 'CSV 表格' : 'JSON 文件', extensions: [name.split('.').pop()] }],
      });
      if (!r.canceled && r.filePath) file = r.filePath;
    } catch (e) { file = ''; }
    if (!file) {
      await fsp.mkdir(BACKUP_DIR, { recursive: true });
      file = path.join(BACKUP_DIR, name);
    }
    await fsp.writeFile(file, content, 'utf8');
    return { path: file, same: file.startsWith(BACKUP_DIR) };
  });

  ipcMain.handle('store:pickBackupDir', async () => {
    const r = await dialog.showOpenDialog(mainWin, { title: '选择自动备份的位置', properties: ['openDirectory', 'createDirectory'] });
    return !r.canceled && r.filePaths[0] ? r.filePaths[0] : '';
  });

  ipcMain.handle('store:writeBackup', async (_e, payload) => {
    const dir = String((payload && payload.dir) || '');
    if (!dir) return '';
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, String((payload && payload.name) || 'backup.json').replace(/[\\/:*?"<>|]/g, '_'));
    await fsp.writeFile(file, String((payload && payload.content) || ''), 'utf8');
    return file;
  });

  /* 系统能力 */
  ipcMain.handle('app:openDataDir', async () => { await shell.openPath(DATA_DIR); return DATA_DIR; });
  ipcMain.handle('app:openExternal', async (_e, url) => { if (/^https?:\/\//i.test(String(url))) await shell.openExternal(String(url)); return true; });
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(), dataDir: DATA_DIR, storeFile: STORE_FILE,
    electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node,
  }));

  ipcMain.handle('win:toggleFullscreen', () => {
    if (!mainWin) return false;
    const next = !mainWin.isFullScreen();
    mainWin.setFullScreen(next);
    return next;
  });

  // 打印：界面把整页 HTML 交过来，主进程在隐藏窗口里渲染后直接调起系统打印对话框
  ipcMain.handle('win:print', async (_e, html) => {
    const w = new BrowserWindow({ show: false, webPreferences: { sandbox: false } });
    try {
      await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(String(html || '')));
      await new Promise((r) => setTimeout(r, 350));
      const ok = await new Promise((resolve) => {
        w.webContents.print({ silent: false, printBackground: true }, (success) => resolve(success));
      });
      return { ok: ok };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      if (!w.isDestroyed()) w.destroy();
    }
  });

  /* AI：主进程发请求，不受跨域限制；流式数据通过 ai:chunk 事件回推给界面 */
  ipcMain.handle('ai:fetch', async (event, req) => {
    const url = String((req && req.url) || '');
    if (!/^https?:\/\//i.test(url)) throw new Error('接口地址必须以 http:// 或 https:// 开头');
    const ctrl = new AbortController();
    const onAbort = () => { try { ctrl.abort(); } catch (e) { } };
    const senderWc = event.sender;
    const reqId = String((req && req.id) || '');
    aborters.set(reqId, onAbort);
    senderWc.once('destroyed', onAbort);
    try {
      const resp = await net.fetch(url, { method: 'POST', headers: req.headers || {}, body: req.body || undefined, signal: ctrl.signal });
      const ct = resp.headers.get('content-type') || '';
      if (!resp.body) return { ok: resp.ok, status: resp.status, contentType: ct, text: await resp.text() };
      const reader = resp.body.getReader();
      const dec = new TextDecoder('utf-8');
      let first = true;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const msg = { id: reqId, chunk: dec.decode(value, { stream: true }) };
        if (first) { msg.status = resp.status; msg.ok = resp.ok; msg.contentType = ct; first = false; }
        if (!senderWc.isDestroyed()) senderWc.send('ai:chunk', msg);
      }
      return { ok: resp.ok, status: resp.status, contentType: ct };
    } catch (e) {
      const aborted = ctrl.signal.aborted;
      return { ok: false, status: 0, aborted: aborted, error: aborted ? 'aborted' : (e && e.message ? e.message : String(e)) };
    } finally {
      aborters.delete(reqId);
      try { senderWc.removeListener('destroyed', onAbort); } catch (e) { }
    }
  });
  ipcMain.handle('ai:abort', (_e, id) => { const f = aborters.get(String(id)); if (f) f(); return true; });

  /* ---------- 检查更新 / 下载 / 覆盖旧版本 ---------- */
  ipcMain.handle('update:state', () => updateState());
  ipcMain.handle('update:check', async () => runCheck());
  ipcMain.handle('update:download', (event) => downloadUpdate(event.sender));
  ipcMain.handle('update:apply', () => applyUpdate());
  ipcMain.handle('update:openRelease', async (_e, page) => {
    const url = /^https?:\/\//i.test(String(page || '')) ? String(page) : updater.RELEASE_PAGE;
    await shell.openExternal(url);
    return true;
  });
}

/* ---------- 更新状态机 ---------- */
const UPD = {
  info: null,          // 服务端给的最新版本信息
  error: '',           // 给用户看的错误
  checked: false,
  checking: false,
  lastCheck: 0,
  file: '',            // 已下载并校验通过的新 exe
  fileSize: 0,
  fileVersion: '',
  downloading: false,
  progress: null,
  applied: false,
};

let UPD_WRITABLE = null;
function updWritable() {
  if (UPD_WRITABLE === null) {
    try { UPD_WRITABLE = updater.probeWritable(path.dirname(EXE.file)); } catch (e) { UPD_WRITABLE = false; }
  }
  return UPD_WRITABLE;
}

const DEV_MSG = '当前是用源码方式运行的开发模式，不能自动替换程序文件。打包成 exe 后才能用这个功能。';
// 冒烟测试里放开到「可下载」，但真正的替换在 applyUpdate 里被拦死
function canSelfUpdate() { return EXE.updatable || !!process.env.WT_SMOKE; }

function updateState() {
  return {
    current: APP_VERSION,
    exe: EXE.file,
    portable: EXE.portable,
    updatable: canSelfUpdate(),
    writable: updWritable(),
    checked: UPD.checked,
    checking: UPD.checking,
    lastCheck: UPD.lastCheck,
    error: UPD.error,
    info: UPD.info,
    ready: UPD.file ? { file: UPD.file, size: UPD.fileSize, version: UPD.fileVersion } : null,
    downloading: UPD.downloading,
    progress: UPD.progress,
    applied: UPD.applied,
    logDir: LOG_DIR,
    releasePage: updater.RELEASE_PAGE,
  };
}

async function runCheck() {
  if (UPD.checking) return updateState();
  UPD.checking = true;
  UPD.error = '';
  try {
    const r = await updater.checkLatest(APP_VERSION, {
      timeoutMs: 8000,
      apiUrl: process.env.WT_UPDATE_API || '',
      cdnUrl: process.env.WT_UPDATE_CDN || '',
    });
    UPD.checked = true;
    UPD.lastCheck = Date.now();
    if (r.ok) {
      UPD.info = {
        version: r.info.version,
        notes: r.info.notes,
        size: r.info.size,
        page: r.info.page,
        source: r.info.source,
        newer: r.info.newer,
        asset: r.info.asset,
        url: r.info.url,
        sha256: r.info.sha256,
        mirrors: r.info.mirrors || [],
        published: r.info.published,
      };
      UPD.error = '';
      if (r.info.newer && mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('update:available', UPD.info);
      }
    } else {
      UPD.info = null;
      UPD.error = r.error;
    }
  } catch (e) {
    UPD.checked = true;
    UPD.lastCheck = Date.now();
    UPD.error = '检查更新失败：' + (e && e.message ? e.message : e);
  } finally {
    UPD.checking = false;
  }
  return updateState();
}

async function downloadUpdate(wc) {
  if (!canSelfUpdate()) return { ok: false, error: DEV_MSG };
  if (UPD.downloading) return { ok: false, error: '正在下载，请等它下完' };
  const info = UPD.info;
  if (!info) return { ok: false, error: '还没查到新版本，先点「检查更新」' };
  if (!info.newer) return { ok: false, error: '当前已经是最新版本' };

  const send = (m) => { try { if (wc && !wc.isDestroyed()) wc.send('update:progress', m); } catch (e) { } };
  UPD.downloading = true;
  UPD.error = '';
  UPD.progress = { phase: 'download', received: 0, total: info.size || 0, percent: 0 };

  const fileName = /\.exe$/i.test(String(info.asset || '')) ? info.asset : ('WorkstationTeacher-v' + info.version + '-portable.exe');
  const dest = path.join(UPDATE_DIR, fileName);
  const urls = [info.url].concat(info.mirrors || []).filter((u) => /^https?:\/\//i.test(String(u)));
  let lastErr = null;

  try {
    for (let i = 0; i < urls.length; i++) {
      try {
        send({ phase: 'download', percent: 0, received: 0, total: info.size || 0, mirror: i });
        await updater.downloadTo(urls[i], dest, {
          timeoutMs: 30000,
          onProgress: (p) => { UPD.progress = Object.assign({ phase: 'download' }, p); send(UPD.progress); },
        });
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        if (i < urls.length - 1) send({ phase: 'download', percent: 0, received: 0, total: info.size || 0, mirror: i + 1 });
      }
    }
    if (lastErr) throw lastErr;

    send({ phase: 'verify', percent: 100 });
    const st = await fsp.stat(dest);
    if (info.size && st.size !== info.size) {
      throw new Error('下载的文件不完整（' + st.size + ' 字节，应为 ' + info.size + ' 字节）');
    }
    if (info.sha256) {
      const got = await updater.sha256File(dest);
      if (got !== info.sha256) {
        throw new Error('文件校验没通过（SHA-256 不一致），已丢弃这次下载，你的程序没有被改动');
      }
    }
    UPD.file = dest;
    UPD.fileSize = st.size;
    UPD.fileVersion = info.version;
    UPD.progress = { phase: 'done', percent: 100, received: st.size, total: st.size };
    send(UPD.progress);
    return { ok: true, file: dest, size: st.size, version: info.version, verified: !!info.sha256 };
  } catch (e) {
    UPD.file = '';
    UPD.fileSize = 0;
    UPD.fileVersion = '';
    try { await fsp.unlink(dest); } catch (x) { }
    const msg = '下载失败：' + ((e && e.message) || e) + '。可以打开发布页手动下载新版。';
    UPD.error = msg;
    UPD.progress = { phase: 'error', percent: 0 };
    send(UPD.progress);
    return { ok: false, error: msg };
  } finally {
    UPD.downloading = false;
  }
}

/*
  覆盖旧版本：
  - 先列出同目录其它旧版本实例（调用前界面已提示过会关闭它们）；
  - 交给 updater 生成替换进程；目标目录不可写时自动走 UAC 提权；
  - 替换进程被系统接受后自己退出，剩下的交给它做完。
*/
async function applyUpdate() {
  // 冒烟测试绝不允许真的替换文件：万一在 Windows 上跑，会覆盖掉 electron.exe
  if (process.env.WT_SMOKE) return { ok: false, error: '冒烟测试环境不执行真实替换', smoke: true };
  if (!canSelfUpdate()) return { ok: false, error: DEV_MSG };
  if (!UPD.file || !fs.existsSync(UPD.file)) return { ok: false, error: '新版本还没下载好，先点「下载并安装」' };
  let others = [];
  try { others = await updater.listOtherInstances(EXE.file); } catch (e) { others = []; }
  const r = await updater.applyUpdate({
    targetExe: EXE.file,
    newFile: UPD.file,
    size: UPD.fileSize,
    logDir: LOG_DIR,
    waitPid: process.pid,
    names: updater.instanceNames(EXE.file),
  });
  if (r.ok) {
    UPD.applied = true;
    setTimeout(() => { try { app.exit(0); } catch (e) { } }, 600);
  }
  return {
    ok: r.ok,
    elevated: r.elevated,
    logFile: r.logFile,
    error: r.error,
    closedPids: others.map((o) => o.pid),
  };
}

/* ---------- 自动化冒烟测试：只在设置了 WT_SMOKE 时生效，正式使用不加载 ---------- */
if (process.env.WT_SMOKE) {
  app.on('web-contents-created', (_e, wc) => {
    if (wc.getType() !== 'window') return;
    wc.on('did-finish-load', async () => {
      const url = wc.getURL();
      if (url.indexOf('app://local/') !== 0) return;
      let tests = [];
      try { tests = JSON.parse(process.env.WT_TESTS || '{}').steps || []; } catch (e) { tests = []; }

      // 截图模式：只给开发期看界面用（WT_SHOT=/path.png，WT_SHOT_JS 是截图前要执行的脚本）
      if (process.env.WT_SHOT) {
        try {
          for (let k = 0; k < 80; k++) {
            const ready = await wc.executeJavaScript("!!document.querySelector('#welcome') || !!document.querySelector('.nav a[data-page]')", true);
            if (ready) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (process.env.WT_SHOT_JS) {
            try { await wc.executeJavaScript(process.env.WT_SHOT_JS, true); } catch (e) { console.log('SHOT_JS_ERR ' + e.message); }
          }
          await new Promise((r) => setTimeout(r, parseInt(process.env.WT_SHOT_WAIT || '1500', 10)));
          const img = await wc.capturePage();
          fs.writeFileSync(process.env.WT_SHOT, img.toPNG());
          console.log('SHOT_SAVED ' + process.env.WT_SHOT);
        } catch (e) {
          console.log('SHOT_FAILED ' + (e && e.message));
        }
        setTimeout(() => { app.exit(0); }, 300);
        return;
      }

      if (!tests.length) return;
      try {
        // 先等界面脚本（ES module）执行完：boot() 会把 UI 外壳或欢迎页挂上来
        for (let k = 0; k < 80; k++) {
          const ready = await wc.executeJavaScript("!!document.querySelector('#welcome') || !!document.querySelector('.nav a[data-page]')", true);
          if (ready) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        await new Promise((r) => setTimeout(r, 400));
        const out = await wc.executeJavaScript('(' + smokeRun.toString() + ')(' + JSON.stringify(tests) + ')', true);
        console.log('SMOKE_RESULT ' + JSON.stringify(out));
      } catch (e) {
        console.log('SMOKE_RESULT ' + JSON.stringify({ steps: {}, errors: ['smoke-crash: ' + (e && e.message)] }));
      }
      setTimeout(() => { app.exit(0); }, 600);
    });
  });
}

async function smokeRun(tests) {
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var out = { steps: {}, errors: [] };
  window.__wtSmoke = { exports: [], prints: [] };
  window.addEventListener('error', function (e) { out.errors.push(String(e.message)); });
  window.addEventListener('unhandledrejection', function (e) { out.errors.push('promise: ' + String(e.reason && e.reason.message ? e.reason.message : e.reason)); });
  function q(s) { return document.querySelector(s); }
  function cnt(s) { return document.querySelectorAll(s).length; }
  async function aiCall(url, key, stream) {
    var api = window.__WT, st = api.getS();
    st.settings.ai = Object.assign({}, st.settings.ai, { provider: 'custom', base: url.replace(/\/chat\/completions$/, ''), model: 'smoke-model', key: key });
    try {
      var text = await api.AIC.stream([{ role: 'user', content: 'hi' }], function () { }, null, 32);
      return { text: text, stream: stream };
    } catch (e) { return { error: e && e.message }; }
  }
  for (var i = 0; i < tests.length; i++) {
    var t = tests[i];
    try {
      if (t.act === 'enter-demo') {
        var welcome = !!document.getElementById('welcome');
        if (q('[data-act="w-go"]')) q('[data-act="w-go"]').click();
        await sleep(1600);
        out.steps['enter-demo'] = { welcome: welcome };
      } else if (t.act === 'expect-workbench') {
        out.steps['expect-workbench'] = { welcome: !!document.getElementById('welcome'), nav: cnt('.nav a[data-page]'), classes: cnt('.cls-seg button') - 1, seats: cnt('.seat') };
      } else if (t.act === 'export-backup') {
        window.__WT.UI.act['backup']();
        await sleep(700);
        out.steps['export-backup'] = { exports: window.__wtSmoke.exports.slice() };
      } else if (t.act === 'print-duty') {
        if (window.__WT.hrCls()) { window.__WT.setDuty(window.__WT.hrCls().id); window.__WT.renderDutyModal(true); await sleep(600); }
        if (q('[data-act="duty-print"]')) q('[data-act="duty-print"]').click(); else window.__WT.UI.act['duty-print']();
        await sleep(500);
        window.__WT.UI.closeModal();
        window.__WT.UI.act['tt-print']();
        await sleep(500);
        out.steps['print-duty'] = { prints: window.__wtSmoke.prints.slice() };
      } else if (t.act === 'ai-stream') {
        out.steps['ai-stream'] = await aiCall(t.url, 'smoke-key', true);
      } else if (t.act === 'ai-json') {
        out.steps['ai-json'] = await aiCall(t.url, 'smoke-key', false);
      } else if (t.act === 'ai-bad-key') {
        out.steps['ai-bad-key'] = await aiCall(t.url, 'wrong', true);
      } else if (t.act === 'pages') {
        var report = [];
        var links = Array.prototype.slice.call(document.querySelectorAll('.nav a[data-page]'));
        for (var k = 0; k < links.length; k++) {
          var pg = links[k].getAttribute('data-page');
          links[k].click();
          await sleep(450);
          var main = document.getElementById('main');
          report.push({ page: pg, chars: main ? main.innerText.trim().length : 0 });
        }
        q('.nav a[data-page="class"]').click();
        await sleep(400);
        out.steps['pages'] = { report: report, ok: report.every(function (r) { return r.chars > 60; }) };
      } else if (t.act === 'wait-save') {
        await sleep(1200);
      } else if (t.act === 'check-persist') {
        out.steps['check-persist'] = { students: +((q('.nav a[data-page="students"] .cnt') || {}).textContent), cls: Array.prototype.map.call(document.querySelectorAll('.cls-seg button'), function (b) { return b.textContent.trim(); }) };
      } else if (t.act === 'ai-template') {
        q('.nav a[data-page="ai"]').click();
        await sleep(700);
        var total = cnt('[data-act="ai-tpl"]');
        var tabs = Array.prototype.map.call(document.querySelectorAll('[data-act="ai-cat"], .ai-cats button'), function (b) { return b.textContent.trim(); });
        if (q('[data-act="ai-tpl"][data-tpl="lesson"]')) q('[data-act="ai-tpl"][data-tpl="lesson"]').click();
        await sleep(500);
        out.steps['ai-template'] = { tpls: total, modal: !!q('.modal'), cats: tabs, fields: cnt('.modal input, .modal select, .modal textarea') };
      } else if (t.act === 'ai-key-env') {
        var env = window.__WT.getS();
        env.settings.ai = Object.assign({}, env.settings.ai, { provider: 'custom', base: t.url.replace(/\/chat\/completions$/, ''), model: 'smoke-model', key: 'env-real-key-123456' });
        out.steps['ai-key-env'] = { base: env.settings.ai.base };
        await sleep(800);
      } else if (t.act === 'type-key') {
        var k = document.getElementById('aiKey');
        var inp = window.__WT.UI.inp['set'];
        k.value = 'sk-typed-by-teacher-999';
        if (inp) inp(k);
        await sleep(900);
        out.steps['type-key'] = { typed: k.value };
      } else if (t.act === 'settings-ai') {
        window.__WT.UI.go('settings', { sec: 'ai' });
        await sleep(600);
        var ki = document.getElementById('aiKey');
        out.steps['settings-ai'] = { keyInForm: ki ? ki.value : null, baseInForm: (document.querySelector('[data-path="ai.base"]') || {}).value };
      } else if (t.act === 'ai-test') {
        document.querySelector('[data-act="ai-test"]').click();
        await sleep(1500);
        out.steps['ai-test'] = { result: (document.getElementById('aiTestRes') || {}).textContent };
      } else if (t.act === 'settings-data') {
        window.__WT.UI.go('settings', { sec: 'data' });
        await sleep(500);
        out.steps['settings-data'] = { hasOpenDir: !!q('[data-act="open-data-dir"]'), text: (q('#setBody') ? q('#setBody').innerText.slice(0, 260) : '') };
      } else if (t.act === 'update-panel') {
        window.__WT.UI.go('settings', { sec: 'about' });
        await sleep(900);
        out.steps['update-panel'] = { hasPanel: window.__WT.upd.hasPanel(), text: window.__WT.upd.boxText().slice(0, 300) };
      } else if (t.act === 'update-check') {
        var ub = q('[data-act="upd-check"]');
        if (ub) ub.click(); else window.__WT.UI.act['upd-check']();
        await sleep(2000);
        out.steps['update-check'] = { text: window.__WT.upd.boxText(), st: window.__WT.upd.state() };
      } else if (t.act === 'update-download') {
        var db = q('[data-act="upd-download"]');
        if (db) db.click(); else window.__WT.UI.act['upd-download']();
        await sleep(3000);
        out.steps['update-download'] = { text: window.__WT.upd.boxText(), st: window.__WT.upd.state() };
      } else if (t.act === 'update-apply-blocked') {
        var ar = await window.desktop.updates.apply();
        out.steps['update-apply-blocked'] = { ok: ar.ok, error: ar.error };
      }
    } catch (e) {
      out.errors.push(t.act + ': ' + (e && e.message));
    }
  }
  return out;
}
