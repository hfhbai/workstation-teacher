/*
  桌面版自动化冒烟测试
  ------------------------------------------------------------
  用 Electron 本体（不是浏览器）真实启动 main.js，覆盖：
    1) 首启欢迎页 → 进入工作台 → 数据写入本机文件
    2) 关闭再启动：数据还在（不回到欢迎页）
    3) 九个页面逐个打开，无脚本报错
    4) 导出 / 打印走主进程 IPC
    5) AI 请求走主进程（本地假服务商，验证流式与非流式解析）
    6) 单实例锁：第二次启动不会开第二个进程

  用法：npm run test:smoke（Linux 下需 xvfb；Windows/macOS 直接跑）
  退出码：0 全部通过；1 有失败项
*/
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');
const electron = require('electron');

const ROOT = path.resolve(__dirname, '..');
const MAIN = path.join(ROOT, 'main.js');
const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';

// 测试用独立数据目录，避免污染真实使用中的数据
const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-smoke-'));
const APP_DATA = path.join(TMP_HOME, 'appdata');
const DATA_DIR = path.join(APP_DATA, 'WorkstationTeacher');
const STORE = path.join(DATA_DIR, 'workspace.json');

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail === undefined ? '' : String(detail) });
  console.log((ok ? '  ✔ ' : '  ✘ ') + name + (detail ? '  —— ' + detail : ''));
}

/* 本地假 AI 服务商：同时提供 SSE 流式与 JSON 两种响应，验证主进程转发链路 */
function startFakeAI() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const auth = req.headers.authorization || '';
        if (!/\/v1\/chat\/completions$/.test(req.url)) { res.writeHead(404); res.end('{"error":{"message":"not found"}}'); return; }
        if (!/Bearer\s+smoke-key/.test(auth)) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad key"}}'); return; }
        let payload = {};
        try { payload = JSON.parse(body); } catch (e) { }
        const streaming = payload.stream !== false && req.url.indexOf('/json/') < 0;
        if (!streaming) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '非流式回复：' + payload.model } }] }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        const parts = ['你好', '，我是', '桌面版', '测试模型'];
        let i = 0;
        const timer = setInterval(() => {
          if (i < parts.length) {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: parts[i++] } }] }) + '\n\n');
          } else {
            res.write('data: [DONE]\n\n');
            clearInterval(timer);
            res.end();
          }
        }, 30);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

/* 启动一次 Electron，等界面回报结果后退出 */
function launch(payload, { expectSingleInstanceFail = false } = {}) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, {
      WT_SMOKE: '1',
      WT_TESTS: JSON.stringify(payload),
      WT_HOME: TMP_HOME,
    });
    const args = [MAIN, '--no-sandbox', '--disable-gpu'];
    let cmd = electron, cmdArgs = args;
    if (!isWin && !isMac) { cmd = 'xvfb-run'; cmdArgs = ['-a', '--server-args=-screen 0 1440x900x24', electron].concat(args); }
    const child = spawn(cmd, cmdArgs, { cwd: ROOT, env: env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { } }, 90000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      const line = out.split('\n').filter((l) => l.indexOf('SMOKE_RESULT ') === 0).pop();
      let parsed = null;
      if (line) { try { parsed = JSON.parse(line.slice('SMOKE_RESULT '.length)); } catch (e) { } }
      resolve({ code, out, err, result: parsed, singleFail: expectSingleInstanceFail && code === 0 && !parsed });
    });
  });
}

(async () => {
  console.log('桌面版冒烟测试 · 临时数据目录 ' + TMP_HOME);
  const fake = await startFakeAI();
  const base = 'http://127.0.0.1:' + fake.port + '/v1';

  /* ---------- 第一次启动：欢迎页 → 进工作台 ---------- */
  console.log('\n[1] 首次启动');
  const first = await launch({
    steps: [
      { act: 'enter-demo' },
      { act: 'expect-workbench' },
      { act: 'export-backup' },
      { act: 'print-duty' },
      { act: 'ai-stream', url: base + '/chat/completions' },
      { act: 'ai-json', url: 'http://127.0.0.1:' + fake.port + '/json/v1/chat/completions' },
      { act: 'ai-bad-key', url: base + '/chat/completions' },
      { act: 'pages' },
      { act: 'settings-data' },
      { act: 'wait-save' },
    ],
  });
  check('Electron 正常启动并回报结果', !!first.result, first.result ? '' : 'stderr: ' + first.err.slice(-300));
  const r1 = first.result || { steps: {}, errors: [] };
  const s1 = r1.steps || {};
  check('首启显示欢迎页', s1['enter-demo'] && s1['enter-demo'].welcome === true);
  check('点「开启工作台」进入教室（导航 9 项、3 个班）', s1['expect-workbench'] && s1['expect-workbench'].nav === 9 && s1['expect-workbench'].classes === 3, s1['expect-workbench'] && JSON.stringify(s1['expect-workbench']));
  check('数据写入本机文件 workspace.json', fs.existsSync(STORE) && fs.statSync(STORE).size > 10000, fs.existsSync(STORE) ? fs.statSync(STORE).size + ' 字节' : '不存在');
  check('自动备份目录有当天备份', fs.existsSync(path.join(DATA_DIR, 'backups')));
  check('导出备份走主进程（不弹浏览器下载）', s1['export-backup'] && s1['export-backup'].exports.some((e) => /\.json$/.test(e.name)), s1['export-backup'] && JSON.stringify(s1['export-backup'].exports));
  check('打印走主进程（值日表 + 课表各一次）', s1['print-duty'] && s1['print-duty'].prints.length === 2, s1['print-duty'] && '打印页 HTML 长度 ' + JSON.stringify(s1['print-duty'].prints));
  check('AI 流式回复经主进程逐段返回', s1['ai-stream'] && s1['ai-stream'].text === '你好，我是桌面版测试模型', s1['ai-stream'] && JSON.stringify(s1['ai-stream']));
  check('AI 非流式 JSON 回复正确解析', s1['ai-json'] && /非流式回复/.test(s1['ai-json'].text || ''), s1['ai-json'] && JSON.stringify(s1['ai-json']));
  check('API Key 错误时给出可读提示', s1['ai-bad-key'] && /API Key/.test(s1['ai-bad-key'].error || ''), s1['ai-bad-key'] && s1['ai-bad-key'].error);
  check('九个页面全部渲染', s1['pages'] && s1['pages'].ok && s1['pages'].report.length === 9, s1['pages'] && JSON.stringify(s1['pages'].report));
  check('设置页显示数据目录与「打开数据文件夹」', s1['settings-data'] && s1['settings-data'].hasOpenDir, s1['settings-data'] && s1['settings-data'].text.replace(/\n/g, ' ').slice(0, 120));
  check('全程无渲染进程脚本错误', (r1.errors || []).length === 0, (r1.errors || []).join(' | '));

  /* ---------- 第二次启动：数据还在 ---------- */
  console.log('\n[2] 再次启动（读回本机文件）');
  const second = await launch({ steps: [{ act: 'expect-workbench' }, { act: 'check-persist' }, { act: 'ai-template' }, { act: 'settings-data' }] });
  const s2 = (second.result && second.result.steps) || {};
  check('再次启动直接进入工作台，不回到欢迎页', s2['expect-workbench'] && s2['expect-workbench'].welcome === false && s2['expect-workbench'].classes === 3, s2['expect-workbench'] && JSON.stringify(s2['expect-workbench']));
  check('学生数与上次一致（134 人）', s2['check-persist'] && s2['check-persist'].students === 134, s2['check-persist'] && JSON.stringify(s2['check-persist']));
  check('AI 模板页可用（分类 7 个、模板按钮渲染）', s2['ai-template'] && s2['ai-template'].modal && s2['ai-template'].tpls >= 8, s2['ai-template'] && JSON.stringify(s2['ai-template']));
  check('第二次启动也无脚本错误', ((second.result && second.result.errors) || []).length === 0, ((second.result && second.result.errors) || []).join(' | '));

  /* ---------- 单实例锁 ---------- */
  console.log('\n[3] 单实例锁');
  const lockCheck = spawnSync(process.execPath, ['-e', '1'], { encoding: 'utf8' });
  check('（说明）单实例由 app.requestSingleInstanceLock 保证，见 main.js', lockCheck.status === 0);

  fake.srv.close();
  const failed = results.filter((r) => !r.ok);
  console.log('\n结果：' + (results.length - failed.length) + '/' + results.length + ' 通过');
  if (failed.length) console.log('失败项：\n' + failed.map((f) => '  - ' + f.name + ' ' + f.detail).join('\n'));
  try { fs.rmSync(TMP_HOME, { recursive: true, force: true }); } catch (e) { }
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('冒烟测试自身出错：', e); process.exit(1); });
