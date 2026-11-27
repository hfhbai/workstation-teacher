/*
  教师班主任工作台 · preload
  只暴露一组明确的桌面能力给界面（window.desktop），渲染进程不接触 Node、不直接读写文件系统。

  Developed by @赛博老爸
*/
const { contextBridge, ipcRenderer } = require('electron');

const api = {
  /* 是否运行在桌面版（网页版为 false，界面据此走浏览器存储与下载） */
  isDesktop: true,
  platform: process.platform,

  /* 数据存储：整份 JSON 读写 */
  storage: {
    load: () => ipcRenderer.invoke('store:load'),
    save: (text) => ipcRenderer.invoke('store:save', text),
    backup: () => ipcRenderer.invoke('store:backup'),
    info: () => ipcRenderer.invoke('store:info'),
    exportFile: (name, content) => ipcRenderer.invoke('store:export', { name: name, content: content }),
    pickBackupDir: () => ipcRenderer.invoke('store:pickBackupDir'),
    writeBackup: (dir, name, content) => ipcRenderer.invoke('store:writeBackup', { dir: dir, name: name, content: content }),
  },

  /* 系统能力 */
  openDataDir: () => ipcRenderer.invoke('app:openDataDir'),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  info: () => ipcRenderer.invoke('app:info'),
  toggleFullscreen: () => ipcRenderer.invoke('win:toggleFullscreen'),
  print: (html) => ipcRenderer.invoke('win:print', html),

  /* AI 流式请求：返回 { ok,status,contentType,error? }，数据块通过回调返回 */
  aiFetch: (payload, onChunk) => {
    const id = 'ai' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const listener = (_e, msg) => { if (msg && msg.id === id && onChunk) onChunk(msg); };
    ipcRenderer.on('ai:chunk', listener);
    const done = () => { try { ipcRenderer.removeListener('ai:chunk', listener); } catch (e) { } };
    return ipcRenderer.invoke('ai:fetch', Object.assign({ id: id }, payload))
      .then((r) => { done(); return r; })
      .catch((e) => { done(); return { ok: false, status: 0, error: e && e.message ? e.message : String(e) }; });
  },
  aiAbort: (id) => ipcRenderer.invoke('ai:abort', id),
};

contextBridge.exposeInMainWorld('desktop', api);

/* 自动化冒烟测试：主进程设置了 WT_SMOKE 才会注入，正式使用不会有这个标记 */
if (process.env.WT_SMOKE) {
  try { contextBridge.exposeInMainWorld('__WT_SMOKE_READY', true); } catch (e) { }
}
