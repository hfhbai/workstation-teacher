#!/usr/bin/env node
/*
  发版脚本（一条命令做完，避免三处版本号脱节）

  做的事：
    1. 读 package.json 的 version，检查 CHANGELOG 里有这一版
    2. vite 构建 + electron-builder 打包成便携版 exe
    3. 校验 exe 的 PE 头（必须是 x64 + Windows GUI，防止打错架构）
    4. 算 SHA-256 和字节数，写仓库根的 version.json（备源读取的就是它）
    5. 提交、打标签、推送到 GitHub
    6. 建 Release、上传 exe

  用法：
    node tools/release.js                 完整发版（会真的推送和发布）
    node tools/release.js --dry-run       只构建、写 version.json，不动 git 和 GitHub
    node tools/release.js --skip-build    复用 release/ 里已有的 exe
    node tools/release.js --no-push       构建+提交+打标签，但不推送、不建 Release

  需要：GH_TOKEN（Contents 写权限）或已登录的 gh。
*/
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const TAG = 'v' + VERSION;
const EXE = path.join(ROOT, 'release', 'WorkstationTeacher-v' + VERSION + '-portable.exe');
const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const SKIP_BUILD = args.includes('--skip-build');
const NO_PUSH = args.includes('--no-push');

function log(s) { console.log('\n▶ ' + s); }
function die(s) { console.error('\n✘ ' + s); process.exit(1); }
function run(cmd, argv, opts) {
  const r = spawnSync(cmd, argv, Object.assign({ cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' }, opts || {}));
  if (r.status !== 0) die(cmd + ' ' + argv.join(' ') + ' 失败（退出码 ' + r.status + '）');
}
function capture(cmd, argv) {
  return execFileSync(cmd, argv, { cwd: ROOT, encoding: 'utf8' }).trim();
}
/*
  沙箱/CI 里没有 git 凭据缓存，push 会卡在要用户名。
  有 GH_TOKEN 时把它作为一次性 http header 传给 git，不写进 .git/config。
*/
function gitAuthArgs() {
  const t = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!t) return [];
  const b64 = Buffer.from('x-access-token:' + t).toString('base64');
  return ['-c', 'http.extraHeader=AUTHORIZATION: basic ' + b64];
}

/* ---------- 1. 一致性检查 ---------- */
log('检查版本一致性 ' + VERSION);
const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
if (changelog.indexOf('## ' + TAG) < 0) die('CHANGELOG.md 里没有 "## ' + TAG + '" 的段落，先补更新日志');
const coreVer = /var VERSION = '([^']+)'/.exec(fs.readFileSync(path.join(ROOT, 'src', 'core.js'), 'utf8'));
if (!coreVer || coreVer[1] !== VERSION) die('src/core.js 的 VERSION（' + (coreVer && coreVer[1]) + '）与 package.json（' + VERSION + '）不一致');
console.log('  package.json / src/core.js / CHANGELOG 三处一致');

/* ---------- 2. 构建与打包 ---------- */
if (SKIP_BUILD) {
  log('跳过构建，复用 ' + path.relative(ROOT, EXE));
} else {
  log('构建界面（vite build）');
  run('npx', ['vite', 'build']);
  log('打包便携版 exe（electron-builder）');
  run('npx', ['electron-builder', '--win', 'portable']);
}
if (!fs.existsSync(EXE)) die('找不到打包产物：' + path.relative(ROOT, EXE));

/*
  PE 头校验。
  注意：portable 产物外层是 NSIS 的 32 位自解压启动器（0x14c 属正常），
  真正的 x64 应用在 release/win-unpacked/<productName>.exe 里，两个都要看。
*/
function readPE(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(0x40);
    fs.readSync(fd, head, 0, 0x40, 0);
    if (head.toString('ascii', 0, 2) !== 'MZ') return { ok: false, error: '不是 PE 文件' };
    const peOff = head.readUInt32LE(0x3c);
    const pe = Buffer.alloc(24);
    fs.readSync(fd, pe, 0, 24, peOff);
    const machine = pe.readUInt16LE(4);
    const opt = Buffer.alloc(70);
    fs.readSync(fd, opt, 0, 70, peOff + 24);
    return {
      ok: true,
      machine: machine,
      magic: opt.readUInt16LE(0),      // 0x20b = PE32+（64 位），0x10b = PE32
      subsystem: opt.readUInt16LE(68), // 2 = Windows GUI
    };
  } finally {
    fs.closeSync(fd);
  }
}

log('校验 exe 架构');
const outer = readPE(EXE);
if (!outer.ok) die('外层 exe 不是有效的 PE 文件');
console.log('  外层启动器 machine=0x' + outer.machine.toString(16) + ' magic=0x' + outer.magic.toString(16) + ' subsystem=' + outer.subsystem);
if (outer.subsystem !== 2) die('外层 exe 不是 Windows GUI 程序（subsystem=' + outer.subsystem + '）');

const innerExe = path.join(ROOT, 'release', 'win-unpacked', (pkg.build && pkg.build.productName ? pkg.build.productName : pkg.name) + '.exe');
if (fs.existsSync(innerExe)) {
  const inner = readPE(innerExe);
  console.log('  内部主程序 machine=0x' + inner.machine.toString(16) + ' magic=0x' + inner.magic.toString(16) + ' subsystem=' + inner.subsystem);
  if (inner.machine !== 0x8664) die('内部主程序不是 x64（machine=0x' + inner.machine.toString(16) + '）');
  if (inner.magic !== 0x20b) die('内部主程序不是 64 位 PE（magic=0x' + inner.magic.toString(16) + '）');
  if (inner.subsystem !== 2) die('内部主程序不是 GUI 程序');
} else {
  console.warn('  ⚠ 找不到 ' + path.relative(ROOT, innerExe) + '，只校验了外层启动器。');
}

/* ---------- 4. 算哈希、写 version.json ---------- */
const buf = fs.readFileSync(EXE);
const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
const size = buf.length;
log('哈希与体积');
console.log('  sha256=' + sha256);
console.log('  size=' + size + ' 字节（' + (size / 1048576).toFixed(1) + ' MB）');

const m = new RegExp('## ' + TAG + '[^\\n]*\\n([\\s\\S]*?)(?=\\n## )').exec(changelog);
const notes = (m ? m[1] : '').trim().slice(0, 3500);
const url = 'https://github.com/hfhbai/workstation-teacher/releases/download/' + TAG + '/' + path.basename(EXE);
const prev = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'version.json'), 'utf8')); } catch (e) { return {}; } })();
const vjson = {
  version: VERSION,
  published: new Date().toISOString().slice(0, 10),
  notes: notes,
  asset: path.basename(EXE),
  url: url,
  // 以后把 exe 传到对象存储，把地址填进来，程序会按顺序尝试（国内下载慢时用得上）
  mirrors: Array.isArray(prev.mirrors) ? prev.mirrors : [],
  sha256: sha256,
  size: size,
  page: 'https://github.com/hfhbai/workstation-teacher/releases/tag/' + TAG,
};
fs.writeFileSync(path.join(ROOT, 'version.json'), JSON.stringify(vjson, null, 2) + '\n', 'utf8');
log('已写 version.json');
console.log('  ' + path.join('version.json'));

if (DRY) {
  console.log('\n（--dry-run）到此为止，没有提交、没有推送、没有建 Release。');
  process.exit(0);
}

/* ---------- 5. 提交与标签 ---------- */
const dirty = capture('git', ['status', '--porcelain']);
if (dirty) {
  log('提交改动');
  run('git', ['add', '-A']);
  run('git', ['commit', '-m', TAG + ': 发布 ' + VERSION]);
} else {
  log('工作区干净，跳过提交');
}
const tags = capture('git', ['tag', '-l', TAG]);
if (tags.trim()) {
  log('标签 ' + TAG + ' 已存在，跳过创建');
} else {
  run('git', ['tag', '-a', TAG, '-m', TAG + ' 发布 ' + VERSION]);
}

if (NO_PUSH) {
  console.log('\n（--no-push）已提交并打标签，但没有推送。手动推送：git push origin main && git push origin ' + TAG);
  process.exit(0);
}

/* ---------- 6. 推送 + 建 Release ---------- */
log('推送到 GitHub');
run('git', gitAuthArgs().concat(['push', 'origin', 'main']));
run('git', gitAuthArgs().concat(['push', 'origin', TAG]));

if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
  console.warn('\n⚠ 没有 GH_TOKEN 环境变量，无法自动建 Release。');
  console.warn('  手动执行：gh release create ' + TAG + ' "' + path.relative(ROOT, EXE) + '" --title "' + TAG + '" --notes-file <(echo)');
  process.exit(0);
}

log('创建 Release 并上传 exe（' + (size / 1048576).toFixed(1) + ' MB，可能要一两分钟）');
const notesFile = path.join(ROOT, '.release-notes.md');
fs.writeFileSync(notesFile, notes + '\n\n---\n\n**文件校验（SHA-256）**\n\n```\n' + sha256 + '  ' + path.basename(EXE) + '\n```\n', 'utf8');
try {
  run('gh', ['release', 'create', TAG, EXE, '--title', TAG + ' · Windows 免安装版', '--notes-file', notesFile, '--verify-tag']);
} finally {
  try { fs.unlinkSync(notesFile); } catch (e) { }
}

console.log('\n✔ 发版完成：' + vjson.page);
console.log('  version.json 已指向 v' + VERSION + '，下次启动所有旧版本都会看到更新提示。');
