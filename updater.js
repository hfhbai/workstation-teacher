/*
  教师班主任工作台 · 更新模块（主进程）

  这个模块只做四件事：
    1. 查有没有新版本（GitHub API 主源，jsDelivr 上的 version.json 备源）
    2. 把新版 exe 下载到本机，校验 SHA-256
    3. 生成一个短命的 PowerShell 辅助进程，在旧进程退出后原子替换 exe
    4. 枚举本程序的其它运行实例，供「更新前清理」和「启动时接管」使用

  几个关键取舍（改之前先看清为什么）：
    - 便携版运行时 exe 文件被系统锁定，程序无法覆盖自己，必须交给外部进程；
    - 替换用 [System.IO.File]::Replace（底层 ReplaceFile），要么换成功、要么目标原样，
      不用「先删再拷」那种会留下空文件的写法；
    - PowerShell 一律用 -EncodedCommand 传参（Base64/UTF-16LE）：
      中文路径不经过脚本文件编码，不会在 GBK 与 UTF-8 之间翻车；
      且 -Command / -EncodedCommand 不受脚本执行策略（ExecutionPolicy）限制；
    - 只有目标目录不可写时才申请管理员权限；替换完用 explorer.exe 降权拉起新程序，
      避免更新后整个程序长期以管理员身份运行（拖拽会因 UIPI 失效）。
*/
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn, execFile } = require('child_process');

const REPO = 'hfhbai/workstation-teacher';
const API_LATEST = 'https://api.github.com/repos/' + REPO + '/releases/latest';
const CDN_VERSION = 'https://cdn.jsdelivr.net/gh/' + REPO + '@main/version.json';
const RELEASE_PAGE = 'https://github.com/' + REPO + '/releases';
const UA = 'WorkstationTeacher-Updater (+https://github.com/' + REPO + ')';

/* ---------- 版本号 ---------- */

// "v2.2.1-beta.3" → [2,2,1]；位数不足补 0；非数字段按 0 处理
function parseVer(v) {
  const s = String(v == null ? '' : v).trim().replace(/^v/i, '').split(/[-+]/)[0];
  const p = s.split('.').map((x) => parseInt(x, 10));
  while (p.length < 3) p.push(0);
  return p.slice(0, 3).map((n) => (isNaN(n) ? 0 : n));
}

// 返回 1 / 0 / -1，语义同 Array.sort 的比较函数
function cmpVer(a, b) {
  const x = parseVer(a);
  const y = parseVer(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}

function isNewer(latest, current) { return cmpVer(latest, current) > 0; }

/* ---------- HTTP：跟随重定向的小工具 ---------- */

function requestOnce(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('下载地址不合法：' + url)); return; }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, { headers: { 'user-agent': UA, accept: '*/*' } }, (res) => resolve({ res, req }));
    req.on('error', (e) => reject(new Error('连接失败：' + (e.code || e.message))));
    req.setTimeout(timeoutMs || 20000, () => {
      req.destroy(new Error('连接超时：' + Math.round((timeoutMs || 20000) / 1000) + ' 秒内没有响应'));
    });
  });
}

// 取一个小文件（JSON 之类）到内存
async function fetchBuffer(url, opts) {
  const o = opts || {};
  let cur = url;
  for (let hop = 0; hop <= 6; hop++) {
    const { res, req } = await requestOnce(cur, o.timeoutMs);
    const code = res.statusCode || 0;
    if (code >= 300 && code < 400 && res.headers.location) {
      res.resume();
      cur = new URL(res.headers.location, cur).toString();
      continue;
    }
    const chunks = [];
    const body = await new Promise((resolve, reject) => {
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.destroy();
    return { status: code, body, headers: res.headers, url: cur };
  }
  throw new Error('重定向次数过多');
}

async function fetchJSON(url, timeoutMs) {
  const r = await fetchBuffer(url, { timeoutMs: timeoutMs || 15000 });
  if (r.status !== 200) throw new Error('服务器返回 HTTP ' + r.status);
  let data;
  try { data = JSON.parse(r.body.toString('utf8')); } catch (e) { throw new Error('返回内容不是合法 JSON'); }
  return data;
}

/* ---------- 下载：边下边写，带进度 ---------- */

function downloadTo(url, dest, opts) {
  const o = opts || {};
  const onProgress = o.onProgress || null;
  const timeoutMs = o.timeoutMs || 60000;
  return (async () => {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = dest + '.part';
    let cur = url;
    let res = null;
    let req = null;

    for (let hop = 0; hop <= 6; hop++) {
      const r = await requestOnce(cur, timeoutMs);
      if (r.res.statusCode >= 300 && r.res.statusCode < 400 && r.res.headers.location) {
        r.res.resume();
        req = r.req;
        cur = new URL(r.res.headers.location, cur).toString();
        continue;
      }
      res = r.res; req = r.req;
      break;
    }
    if (!res) throw new Error('重定向次数过多');
    if (res.statusCode !== 200) {
      res.resume();
      throw new Error('下载失败：服务器返回 HTTP ' + res.statusCode);
    }

    const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
    let received = 0;
    const started = Date.now();
    let lastTick = 0;

    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(tmp);
      let settled = false;
      const fail = (e) => { if (settled) return; settled = true; try { ws.destroy(); } catch (x) { } reject(e); };
      res.on('data', (c) => {
        received += c.length;
        const now = Date.now();
        if (onProgress && (now - lastTick > 200 || (total && received >= total))) {
          lastTick = now;
          const secs = Math.max(0.25, (now - started) / 1000);
          onProgress({
            received: received,
            total: total,
            percent: total ? Math.min(100, Math.round((received * 100) / total)) : 0,
            bytesPerSec: Math.round(received / secs),
          });
        }
      });
      req.on('error', fail);
      res.on('error', fail);
      ws.on('error', fail);
      ws.on('finish', () => { if (!settled) { settled = true; resolve(); } });
      res.pipe(ws);
    });

    await fsp.rename(tmp, dest);
    return { size: received, total: total };
  })().catch(async (e) => {
    try { await fsp.unlink(dest + '.part'); } catch (x) { }
    throw e;
  });
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(file);
    rs.on('data', (d) => h.update(d));
    rs.on('end', () => resolve(h.digest('hex')));
    rs.on('error', reject);
  });
}

// GitHub 的 digest 形如 "sha256:abc..."；也接受纯 hash
function normHash(s) {
  const t = String(s || '').trim().toLowerCase().replace(/^sha256:/, '');
  return /^[0-9a-f]{64}$/.test(t) ? t : '';
}

/* ---------- 资产挑选 ---------- */

// 优先 Windows 便携版 exe；只有一个 exe 时直接用它
function pickAsset(assets) {
  const list = (assets || []).filter((a) => a && /\.exe$/i.test(String(a.name || '')));
  if (!list.length) return null;
  const portable = list.filter((a) => /portable/i.test(a.name));
  const pool = portable.length ? portable : list;
  pool.sort((a, b) => (b.size || 0) - (a.size || 0));
  const a = pool[0];
  return {
    name: a.name,
    url: a.browser_download_url || a.url || '',
    size: a.size || 0,
    sha256: normHash(a.digest || a.sha256 || ''),
  };
}

/* ---------- 查询最新版本：API 主源，CDN 备源 ---------- */

async function checkFromApi(current, timeoutMs, apiUrl) {
  const d = await fetchJSON(apiUrl || API_LATEST, timeoutMs);
  const ver = String(d.tag_name || d.name || '').replace(/^v/i, '');
  if (!ver) throw new Error('发布信息里没有版本号');
  const asset = pickAsset(d.assets);
  if (!asset) throw new Error('这个版本没有可下载的 exe');
  return {
    source: 'github',
    version: ver,
    notes: String(d.body || '').slice(0, 4000),
    asset: asset.name,
    url: asset.url,
    size: asset.size,
    sha256: asset.sha256,
    page: d.html_url || RELEASE_PAGE,
    published: d.published_at || '',
    newer: isNewer(ver, current),
  };
}

async function checkFromCdn(current, timeoutMs, cdnUrl) {
  // 加时间戳绕开 CDN 缓存，否则发版后半小时内仍读到旧版本号
  const base = cdnUrl || CDN_VERSION;
  const d = await fetchJSON(base + (base.indexOf('?') >= 0 ? '&' : '?') + 't=' + Date.now(), timeoutMs);
  const ver = String(d.version || '').replace(/^v/i, '');
  if (!ver) throw new Error('version.json 里没有版本号');
  const url = d.url || '';
  if (!/^https?:\/\//i.test(url)) throw new Error('version.json 里的下载地址不合法');
  const mirrors = Array.isArray(d.mirrors) ? d.mirrors.filter((x) => /^https?:\/\//i.test(String(x))) : [];
  return {
    source: 'cdn',
    version: ver,
    notes: String(d.notes || '').slice(0, 4000),
    asset: String(d.asset || ''),
    url: url,
    mirrors: mirrors,
    size: Number(d.size) || 0,
    sha256: normHash(d.sha256),
    page: d.page || RELEASE_PAGE,
    published: d.published || '',
    newer: isNewer(ver, current),
  };
}

/*
  返回 { ok, info?, error?, tried }
  ok=false 时 error 是给用户看的中文原因（不要塞英文栈）
*/
async function checkLatest(current, opts) {
  const o = opts || {};
  const timeoutMs = o.timeoutMs || 8000;
  const tried = [];
  const sources = [
    ['GitHub', () => checkFromApi(current, timeoutMs, o.apiUrl)],
    ['加速源', () => checkFromCdn(current, timeoutMs, o.cdnUrl)],
  ];
  for (const [label, fn] of sources) {
    try {
      const info = await fn();
      return { ok: true, info: info, tried: tried };
    } catch (e) {
      tried.push({ source: label, error: e && e.message ? e.message : String(e) });
    }
  }
  return {
    ok: false,
    tried: tried,
    error: '连不上更新服务器（' + tried.map((t) => t.source + '：' + t.error).join('；') + '）。可以点下面的按钮打开发布页，手动下载新版。',
  };
}

/* ---------- 本机进程：枚举与结束 ---------- */

// 目标 exe 的进程名（不含扩展名）+ 同目录其它 WorkstationTeacher*.exe
function instanceNames(exePath) {
  const dir = path.dirname(exePath);
  const base = path.basename(exePath);
  const names = new Set();
  if (base) names.add(base);
  try {
    for (const f of fs.readdirSync(dir)) {
      if (/\.exe$/i.test(f) && /^WorkstationTeacher/i.test(f)) names.add(f);
    }
  } catch (e) { }
  return Array.from(names);
}

function listProcessesByName(exeNames) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const jobs = exeNames.map((n) => new Promise((resolve) => {
    execFile('tasklist', ['/FI', 'IMAGENAME eq ' + n, '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
      if (err || !stdout) return resolve([]);
      const rows = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const t = line.trim();
        if (!t.startsWith('"')) continue;   // 没匹配时 tasklist 输出中文提示，跳过
        const cols = t.replace(/^"|"$/g, '').split('","');
        const pid = parseInt(cols[1], 10);
        if (pid) rows.push({ pid: pid, name: cols[0] });
      }
      resolve(rows);
    });
  }));
  return Promise.all(jobs).then((arr) => {
    const map = new Map();
    arr.forEach((rows) => rows.forEach((r) => map.set(r.pid, r)));
    return Array.from(map.values());
  });
}

// 列出除自己以外的本程序实例
async function listOtherInstances(exePath) {
  const names = instanceNames(exePath);
  const all = await listProcessesByName(names);
  return all.filter((p) => p.pid !== process.pid);
}

function killPid(pid) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(false);
    execFile('taskkill', ['/F', '/PID', String(pid)], { windowsHide: true, timeout: 8000 }, (err) => resolve(!err));
  });
}

function processAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/* ---------- 目录可写探测 ---------- */

// 真正写一个文件再删掉，比 fs.access 在 Windows 上靠谱（ACL 与只读介质都能测出来）
function probeWritable(dir) {
  const probe = path.join(dir, '.wt-write-test-' + Date.now().toString(36));
  try {
    fs.writeFileSync(probe, 'x');
    fs.unlinkSync(probe);
    return true;
  } catch (e) {
    return false;
  }
}

/* ---------- 生成替换脚本 ---------- */

function psQuote(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "''") + "'";
}

/*
  o = { targetExe, newFile, size, waitPid, names:[不含.exe], logFile }
  脚本自带兜底：替换失败就把 .bak 放回去，保证用户至少还能打开旧版本。
*/
function buildReplaceScript(o) {
  const names = (o.names || []).map((n) => n.replace(/\.exe$/i, ''));
  return [
    "$ErrorActionPreference = 'Stop'",
    '$target = ' + psQuote(o.targetExe),
    '$new = ' + psQuote(o.newFile),
    '$log = ' + psQuote(o.logFile),
    '$oldPid = ' + (parseInt(o.waitPid, 10) || 0),
    '$size = ' + (parseInt(o.size, 10) || 0),
    '$names = @(' + names.map(psQuote).join(', ') + ')',
    '',
    'function Log([string]$m) {',
    '  $line = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss") + "  " + $m',
    '  try { Add-Content -LiteralPath $log -Value $line -Encoding UTF8 } catch { }',
    '}',
    '',
    'Log ("=== 开始更新 === 目标: " + $target)',
    'Log ("新文件: " + $new)',
    '',
    '# 1) 等发起更新的进程退出（最多 60 秒）',
    'for ($i = 0; $i -lt 120; $i++) {',
    '  if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }',
    '  Start-Sleep -Milliseconds 500',
    '}',
    'Log "发起进程已退出"',
    '',
    '# 2) 结束同目录残留的旧版本进程（跳过自己）',
    'foreach ($n in $names) {',
    '  $others = Get-Process -Name $n -ErrorAction SilentlyContinue',
    '  foreach ($p in $others) {',
    '    if ($p.Id -eq $PID) { continue }',
    '    Log ("结束进程 " + $p.Id + " (" + $n + ")")',
    '    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { }',
    '  }',
    '}',
    'Start-Sleep -Milliseconds 800',
    '',
    '# 3) 原子替换：先完整落到 .new，再用 File.Replace 一次换掉',
    '$bak = $target + ".bak"',
    '$stage = $target + ".new"',
    '$ok = $false',
    'try {',
    '  if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Force }',
    '  Copy-Item -LiteralPath $new -Destination $stage -Force',
    '  $got = (Get-Item -LiteralPath $stage).Length',
    '  if ($size -gt 0 -and $got -ne $size) { throw ("复制后大小不符: " + $got + " != " + $size) }',
    '  [System.IO.File]::Replace($stage, $target, $bak)',
    '  Log "替换完成"',
    '  $ok = $true',
    '} catch {',
    '  Log ("替换失败: " + $_.Exception.Message)',
    '  if (Test-Path -LiteralPath $stage) { try { Remove-Item -LiteralPath $stage -Force } catch { } }',
    '}',
    '',
    '# 4) 失败就用备份把旧版本放回去，别让用户没有程序可用',
    'if (-not $ok) {',
    '  if ((Test-Path -LiteralPath $bak) -and -not (Test-Path -LiteralPath $target)) {',
    '    try { Copy-Item -LiteralPath $bak -Destination $target -Force; Log "已用备份恢复旧版本" } catch { Log ("恢复失败: " + $_.Exception.Message) }',
    '  }',
    '}',
    '',
    '# 5) 用 explorer 降权拉起新一轮（避免新版本继承管理员权限）',
    'if (Test-Path -LiteralPath $target) {',
    '  try {',
    "    Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('\"' + $target + '\"')",
    '    Log "已请求启动新版本"',
    '  } catch { Log ("启动失败: " + $_.Exception.Message) }',
    '  Start-Sleep -Milliseconds 1500',
    '  $running = $false',
    '  foreach ($n in $names) { if (Get-Process -Name $n -ErrorAction SilentlyContinue) { $running = $true; break } }',
    '  if (-not $running) {',
    '    Log "未检测到进程，直接启动"',
    '    try { Start-Process -FilePath $target } catch { Log ("兜底启动失败: " + $_.Exception.Message) }',
    '  }',
    '} else {',
    '  Log "目标文件不存在，无法启动"',
    '}',
    '',
    'Log "=== 更新流程结束 ==="',
  ].join('\r\n');
}

function encodeCommand(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

/*
  启动替换进程。
  返回 { ok, elevated, error }：
    ok=true 表示替换进程已经被系统接受（提权被批准或无需提权），调用方应当马上退出自己；
    ok=false 时 error 是给人看的原因（典型：用户在 UAC 弹窗点了「否」）。
*/
function startReplacer(script, opts) {
  const o = opts || {};
  const elevated = !!o.elevated;
  const b64 = encodeCommand(script);
  if (!elevated) {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', b64], {
        detached: true, stdio: 'ignore', windowsHide: true,
      });
    } catch (e) {
      return Promise.resolve({ ok: false, elevated: false, error: '启动更新进程失败：' + (e.message || e) });
    }
    /*
      不能 spawn 完就当成功。命令不存在时 Node 异步抛 'error'，若此时已 app.exit()，
      用户会看到程序关掉了但什么都没更新。所以先确认进程真的起来了再说 ok。
    */
    return new Promise((resolve) => {
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; resolve(r); } };
      child.once('error', (e) => done({
        ok: false, elevated: false,
        error: '启动更新进程失败：' + (e.message || e) + '（系统里可能没有 PowerShell，可到发布页手动下载新版）',
      }));
      child.once('spawn', () => {
        setTimeout(() => {
          try { child.unref(); } catch (e) { }
          done({ ok: true, elevated: false });
        }, 300);
      });
      setTimeout(() => done({ ok: false, elevated: false, error: '启动更新进程超时，更新没有进行，你的程序没有被改动' }), 5000);
    });
  }

  // 提权：外层只负责弹出 UAC 并把内层拉起来，随后立刻退出
  const outer =
    "Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden " +
    "-ArgumentList @('-NoProfile','-NonInteractive','-WindowStyle','Hidden','-EncodedCommand','" + b64 + "')";
  return new Promise((resolve) => {
    let stderr = '';
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodeCommand(outer)], {
        windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, elevated: true, error: '启动更新进程失败：' + (e.message || e) });
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { } }, 120000);
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ok: false, elevated: true, error: '启动更新进程失败：' + (e.message || e) });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve({ ok: true, elevated: true });
      const canceled = /canceled|cancelled|取消|拒绝|denied/i.test(stderr);
      resolve({
        ok: false,
        elevated: true,
        error: canceled
          ? '你取消了管理员授权，更新没有进行。程序和数据都没有变动。'
          : '无法启动管理员更新进程（' + (stderr.trim().slice(-200) || '退出码 ' + code) + '）。可以到发布页手动下载新版。',
      });
    });
  });
}

/* ---------- 对外：执行一次更新 ---------- */

/*
  o = { targetExe, newFile, size, logDir, waitPid, names }
  返回 { ok, elevated, logFile, error }
*/
async function applyUpdate(o) {
  const targetExe = o.targetExe;
  const dir = path.dirname(targetExe);
  if (!fs.existsSync(o.newFile)) return { ok: false, error: '下载的新版本文件不见了，请重新下载。' };
  const writable = probeWritable(dir);
  const names = o.names && o.names.length ? o.names : instanceNames(targetExe);
  let logFile = '';
  if (o.logDir) {
    try {
      await fsp.mkdir(o.logDir, { recursive: true });
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      logFile = path.join(o.logDir, 'update-' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + '-' + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds()) + '.log');
    } catch (e) { logFile = ''; }
  }
  const script = buildReplaceScript({
    targetExe: targetExe,
    newFile: o.newFile,
    size: o.size,
    waitPid: o.waitPid,
    names: names,
    logFile: logFile,
  });
  const r = await startReplacer(script, { elevated: !writable });
  return { ok: r.ok, elevated: r.elevated, logFile: logFile, error: r.error };
}

module.exports = {
  API_LATEST, CDN_VERSION, RELEASE_PAGE, REPO,
  parseVer, cmpVer, isNewer,
  pickAsset, normHash,
  fetchJSON, downloadTo, sha256File,
  checkLatest, checkFromApi, checkFromCdn,
  instanceNames, listProcessesByName, listOtherInstances, killPid, processAlive,
  probeWritable, buildReplaceScript, encodeCommand, startReplacer, applyUpdate,
};
