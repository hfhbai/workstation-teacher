#!/usr/bin/env node
/*
  更新模块单元测试（不需要 Electron，纯 Node 跑）
    node tools/test-updater.js

  覆盖：
    - 版本号比较（含 v 前缀、位数不足、预发布后缀）
    - 资产挑选、哈希归一化
    - 双源查询：API 成功 / API 失败回退 CDN / 双失败给出中文原因
    - 下载：重定向跟随、进度回调、落盘内容一致
    - SHA-256 校验
    - 替换脚本内容（中文路径、进程名去 .exe、原子替换与备份恢复语句）
    - PowerShell -EncodedCommand 编码可还原
    - 目录可写探测、同目录旧版本枚举
    - 失败路径不抛异常、给出可读错误
*/
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const u = require('../updater.js');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-upd-test-'));
const results = [];
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { results.push({ name, ok: true }); console.log('  ✔ ' + name); })
    .catch((e) => { results.push({ name, ok: false, detail: e && e.message }); console.log('  ✘ ' + name + '  —— ' + (e && e.message)); });
}


/* ---------- PowerShell 脚本静态体检：引号与括号必须配对 ----------
   没有 Windows 也能抓出「少一个引号」「括号没闭」这类致命错误。 */
function psLint(script) {
  const problems = [];
  let brace = 0, paren = 0;
  script.split(/\r?\n/).forEach((raw, idx) => {
    let single = false, dbl = false;
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (single) { if (c === "'") { if (raw[i + 1] === "'") i++; else single = false; } continue; }
      if (dbl) { if (c === '`') i++; else if (c === '"') dbl = false; continue; }
      if (c === '#') break;
      if (c === "'") { single = true; continue; }
      if (c === '"') { dbl = true; continue; }
      if (c === '{') brace++;
      else if (c === '}') brace--;
      else if (c === '(') paren++;
      else if (c === ')') paren--;
    }
    if (single) problems.push('第 ' + (idx + 1) + ' 行单引号未闭合');
    if (dbl) problems.push('第 ' + (idx + 1) + ' 行双引号未闭合');
  });
  if (brace !== 0) problems.push('花括号不配对（差 ' + brace + '）');
  if (paren !== 0) problems.push('圆括号不配对（差 ' + paren + '）');
  return problems;
}

/* ---------- 本地假 GitHub ---------- */
const FILE_BODY = Buffer.from('MZ fake exe payload for updater test ' + Date.now());
const FILE_HASH = crypto.createHash('sha256').update(FILE_BODY).digest('hex');
let srv, PORT;

function startServer() {
  return new Promise((resolve) => {
    srv = http.createServer((req, res) => {
      const base = 'http://127.0.0.1:' + PORT;
      if (req.url.startsWith('/api/ok')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: 'v9.9.9',
          body: '## 更新内容\n- 修好了 A\n- 加了 B',
          html_url: 'https://example.com/release',
          published_at: '2026-11-28T00:00:00Z',
          assets: [
            { name: 'readme.txt', size: 10, browser_download_url: base + '/file', digest: 'sha256:' + FILE_HASH },
            { name: 'WorkstationTeacher-v9.9.9-portable.exe', size: FILE_BODY.length, browser_download_url: base + '/file', digest: 'sha256:' + FILE_HASH },
          ],
        }));
        return;
      }
      if (req.url.startsWith('/cdn/ok')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '9.9.9', notes: '来自加速源', asset: 'WorkstationTeacher-v9.9.9-portable.exe',
          url: base + '/file', sha256: FILE_HASH, size: FILE_BODY.length,
          page: 'https://example.com/tag', mirrors: [],
        }));
        return;
      }
      if (req.url.startsWith('/file')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': FILE_BODY.length });
        res.end(FILE_BODY);
        return;
      }
      if (req.url.startsWith('/redir')) {
        res.writeHead(302, { location: base + '/file' });
        res.end();
        return;
      }
      res.writeHead(500);
      res.end('boom');
    });
    srv.listen(0, '127.0.0.1', () => { PORT = srv.address().port; resolve(); });
  });
}

(async () => {
  await startServer();
  const base = 'http://127.0.0.1:' + PORT;
  console.log('更新模块单元测试 · 临时目录 ' + TMP);

  /* ---------- 版本号 ---------- */
  await check('版本比较：2.3.0 > 2.2.1', () => assert.strictEqual(u.cmpVer('2.3.0', '2.2.1'), 1));
  await check('版本比较：v2.2.1 与 2.2.1 相等', () => assert.strictEqual(u.cmpVer('v2.2.1', '2.2.1'), 0));
  await check('版本比较：2.2.10 > 2.2.9（按数字而非字符串）', () => assert.strictEqual(u.cmpVer('2.2.10', '2.2.9'), 1));
  await check('版本比较：位数不足补 0（2.3 等于 2.3.0）', () => assert.strictEqual(u.cmpVer('2.3', '2.3.0'), 0));
  await check('版本比较：忽略预发布后缀（2.3.0-beta 等于 2.3.0）', () => assert.strictEqual(u.cmpVer('2.3.0-beta.2', '2.3.0'), 0));
  await check('isNewer：9.9.9 比 2.3.0 新', () => assert.strictEqual(u.isNewer('9.9.9', '2.3.0'), true));
  await check('isNewer：2.2.1 不比 2.3.0 新', () => assert.strictEqual(u.isNewer('2.2.1', '2.3.0'), false));

  /* ---------- 资产挑选 ---------- */
  await check('挑资产：优先 portable，跳过非 exe', () => {
    const a = u.pickAsset([
      { name: 'a.txt', size: 1 },
      { name: 'setup.exe', size: 999 },
      { name: 'WorkstationTeacher-v9-portable.exe', size: 100, browser_download_url: 'http://x/p', digest: 'sha256:' + FILE_HASH },
    ]);
    assert.ok(a);
    assert.ok(/portable/.test(a.name));
    assert.strictEqual(a.sha256, FILE_HASH);
  });
  await check('挑资产：只有非 exe 时返回 null', () => assert.strictEqual(u.pickAsset([{ name: 'x.zip' }]), null));
  await check('哈希归一化：接受 sha256: 前缀', () => assert.strictEqual(u.normHash('sha256:' + FILE_HASH.toUpperCase()), FILE_HASH));
  await check('哈希归一化：非法值返回空串', () => assert.strictEqual(u.normHash('md5:abc'), ''));

  /* ---------- 双源查询 ---------- */
  let apiOk;
  await check('查询：GitHub 主源返回新版本信息', async () => {
    apiOk = await u.checkLatest('2.3.0', { apiUrl: base + '/api/ok', cdnUrl: base + '/cdn/ok', timeoutMs: 3000 });
    assert.strictEqual(apiOk.ok, true);
    assert.strictEqual(apiOk.info.source, 'github');
    assert.strictEqual(apiOk.info.version, '9.9.9');
    assert.strictEqual(apiOk.info.newer, true);
    assert.strictEqual(apiOk.info.sha256, FILE_HASH);
    assert.ok(apiOk.info.size > 0);
  });
  await check('查询：主源挂了自动回退加速源', async () => {
    const r = await u.checkLatest('2.3.0', { apiUrl: base + '/api/dead', cdnUrl: base + '/cdn/ok', timeoutMs: 3000 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.info.source, 'cdn');
    assert.strictEqual(r.tried.length, 1);
  });
  await check('查询：两个源都失败时给出中文原因且不抛异常', async () => {
    const r = await u.checkLatest('2.3.0', { apiUrl: base + '/api/dead', cdnUrl: base + '/cdn/dead', timeoutMs: 3000 });
    assert.strictEqual(r.ok, false);
    assert.ok(/连不上更新服务器/.test(r.error), r.error);
    assert.strictEqual(r.tried.length, 2);
  });
  await check('查询：同版本时不提示更新', async () => {
    const r = await u.checkLatest('9.9.9', { apiUrl: base + '/api/ok', cdnUrl: base + '/cdn/ok', timeoutMs: 3000 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.info.newer, false);
  });

  /* ---------- 下载 ---------- */
  await check('下载：跟随 302 重定向，内容与进度正确', async () => {
    const dest = path.join(TMP, 'dl', 'a.exe');
    let lastPct = -1, ticks = 0;
    const r = await u.downloadTo(base + '/redir', dest, {
      timeoutMs: 5000,
      onProgress: (p) => { ticks++; lastPct = p.percent; assert.ok(p.received >= 0); },
    });
    assert.strictEqual(r.size, FILE_BODY.length);
    assert.ok(fs.existsSync(dest));
    assert.ok(fs.readFileSync(dest).equals(FILE_BODY));
    assert.ok(ticks >= 1);
    assert.ok(lastPct === 100);
  });
  await check('下载：服务器 500 时报错且不留半截文件', async () => {
    const dest = path.join(TMP, 'dl', 'bad.exe');
    let err = null;
    try { await u.downloadTo(base + '/api/dead', dest, { timeoutMs: 5000 }); } catch (e) { err = e; }
    assert.ok(err && /HTTP 500/.test(err.message), err && err.message);
    assert.ok(!fs.existsSync(dest));
    assert.ok(!fs.existsSync(dest + '.part'));
  });
  await check('SHA-256：与服务器给的值一致', async () => {
    const h = await u.sha256File(path.join(TMP, 'dl', 'a.exe'));
    assert.strictEqual(h, FILE_HASH);
  });

  /* ---------- 替换脚本 ---------- */
  const target = 'C:\\Users\\张三\\Desktop\\WorkstationTeacher-v2.3.0-portable.exe';
  const script = u.buildReplaceScript({
    targetExe: target,
    newFile: 'C:\\Users\\张三\\AppData\\Local\\WorkstationTeacher\\updates\\n.exe',
    size: 123456,
    waitPid: 4242,
    names: ['WorkstationTeacher-v2.3.0-portable.exe', 'WorkstationTeacher-v2.2.1-portable.exe'],
    logFile: 'C:\\Users\\张三\\AppData\\Roaming\\WorkstationTeacher\\logs\\u.log',
  });

  await check('脚本：等旧进程退出（防止自己覆盖自己）', () => {
    assert.ok(script.indexOf('Get-Process -Id $oldPid') > 0);
    assert.ok(script.indexOf('$oldPid = 4242') > 0);
  });
  await check('脚本：结束同目录旧版本进程，且跳过自己', () => {
    assert.ok(script.indexOf('Stop-Process -Id $p.Id -Force') > 0);
    assert.ok(script.indexOf('if ($p.Id -eq $PID) { continue }') > 0);
  });
  await check('脚本：进程名去掉了 .exe 后缀', () => {
    assert.ok(script.indexOf("$names = @('WorkstationTeacher-v2.3.0-portable', 'WorkstationTeacher-v2.2.1-portable')") > 0, script.match(/\$names = @\([^\)]*\)/)[0]);
  });
  await check('脚本：用 File.Replace 原子替换并保留 .bak', () => {
    assert.ok(script.indexOf('[System.IO.File]::Replace($stage, $target, $bak)') > 0);
    assert.ok(script.indexOf('$bak = $target + ".bak"') > 0);
  });
  await check('脚本：替换前校验复制后大小', () => assert.ok(script.indexOf('复制后大小不符') > 0));
  await check('脚本：失败时用备份恢复', () => {
    assert.ok(script.indexOf('已用备份恢复旧版本') > 0);
    assert.ok(script.indexOf('if (-not $ok)') > 0);
  });
  await check('脚本：用 explorer 降权拉起新程序（不继承管理员权限）', () => {
    assert.ok(/explorer\.exe/.test(script));
    assert.ok(script.indexOf("Join-Path $env:SystemRoot 'explorer.exe'") > 0);
  });
  await check('脚本：中文路径原样保留（不做编码转换）', () => {
    assert.ok(script.indexOf("'C:\\Users\\张三\\Desktop\\WorkstationTeacher-v2.3.0-portable.exe'") > 0);
  });
  await check('脚本：单引号路径会转义（防注入）', () => {
    const s2 = u.buildReplaceScript({ targetExe: "C:\\a'b.exe", newFile: 'C:\\n.exe', size: 1, waitPid: 1, names: ['a'], logFile: 'C:\\l.log' });
    assert.ok(s2.indexOf("'C:\\a''b.exe'") > 0, s2.split('\r\n')[1]);
  });
  await check('脚本：引号与括号全部配对（静态体检）', () => {
    const probs = psLint(script);
    assert.strictEqual(probs.length, 0, probs.join('；'));
  });
  await check('脚本：中文路径的版本也通过配对检查', () => {
    const s2 = u.buildReplaceScript({ targetExe: "C:\\用户\\李四\\桌面\\更新.exe", newFile: 'C:\\n.exe', size: 5, waitPid: 7, names: ['更新'], logFile: 'C:\\l.log' });
    assert.deepStrictEqual(psLint(s2), []);
  });
  await check('PowerShell -EncodedCommand：Base64 能还原成 UTF-16LE 原文', () => {
    const b64 = u.encodeCommand(script);
    const back = Buffer.from(b64, 'base64').toString('utf16le');
    assert.strictEqual(back, script);
    assert.ok(b64.length > 1000);
  });

  /* ---------- 本机环境 ---------- */
  await check('目录可写探测：可写目录返回 true', () => assert.strictEqual(u.probeWritable(TMP), true));
  await check('目录可写探测：不存在的目录返回 false', () => assert.strictEqual(u.probeWritable(path.join(TMP, 'no-such-dir-xyz')), false));
  await check('同目录旧版本枚举：带出 WorkstationTeacher*.exe', () => {
    const dir = path.join(TMP, 'apps');
    fs.mkdirSync(dir, { recursive: true });
    ['WorkstationTeacher-v2.3.0-portable.exe', 'WorkstationTeacher-v2.2.1-portable.exe', 'readme.txt'].forEach((f) => fs.writeFileSync(path.join(dir, f), 'x'));
    const names = u.instanceNames(path.join(dir, 'WorkstationTeacher-v2.3.0-portable.exe'));
    assert.strictEqual(names.length, 2, JSON.stringify(names));
    assert.ok(names.indexOf('WorkstationTeacher-v2.2.1-portable.exe') >= 0);
    assert.ok(names.indexOf('readme.txt') < 0);
  });
  await check('进程枚举在非 Windows 上返回空数组而不是报错', async () => {
    const list = await u.listProcessesByName(['whatever.exe']);
    assert.ok(Array.isArray(list));
  });
  await check('applyUpdate：新文件不存在时给出可读错误', async () => {
    const r = await u.applyUpdate({ targetExe: path.join(TMP, 'apps', 'x.exe'), newFile: path.join(TMP, 'nope.exe'), size: 1, logDir: path.join(TMP, 'logs') });
    assert.strictEqual(r.ok, false);
    assert.ok(/不见了|重新下载/.test(r.error), r.error);
  });
  await check('applyUpdate：无 PowerShell 的环境下不抛异常，返回中文错误', async () => {
    const newFile = path.join(TMP, 'apps', 'incoming.exe');
    fs.writeFileSync(newFile, 'x');
    const r = await u.applyUpdate({
      targetExe: path.join(TMP, 'apps', 'WorkstationTeacher-v2.3.0-portable.exe'),
      newFile: newFile, size: 1, logDir: path.join(TMP, 'logs'), waitPid: 999999, names: ['WorkstationTeacher-v2.3.0-portable'],
    });
    // Linux 上 spawn 不到 powershell.exe，应当返回 ok:false 且带中文说明
    assert.strictEqual(r.ok, false);
    assert.ok(/启动更新进程失败|无法启动管理员更新进程/.test(r.error || ''), r.error);
  });

  srv.close();
  const bad = results.filter((r) => !r.ok);
  console.log('\n结果：' + (results.length - bad.length) + '/' + results.length + ' 通过');
  if (bad.length) console.log('失败项：\n' + bad.map((b) => '  - ' + b.name + '：' + b.detail).join('\n'));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { }
  process.exit(bad.length ? 1 : 0);
})().catch((e) => {
  console.error('测试脚本自身出错：', e);
  try { if (srv) srv.close(); } catch (x) { }
  process.exit(1);
});
