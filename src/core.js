import { ART } from './art.js';


/* =========================================================
   CORE · 工具函数、存储、数据模型（多班级）、示例数据、查询与统计
   ========================================================= */
var VERSION = '2.2.1';
var STORE_KEY = 'bzr-workbench-v2';
/* 旧版本的数据：v1.1 班主任工作台（单个班）、任课教师工作台。第一次打开 v2.0 时自动接过来，旧数据原样保留 */
var LEGACY_KEYS = ['bzr-workbench-v1', 'rk-workbench-v1'];
/* ---------- 工具 ---------- */
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function uid(p) { return (p || 'id') + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function $(sel, root) { return (root || document).querySelector(sel); }
function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function round1(v) { return Math.round(v * 10) / 10; }
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function todayStr(d) { d = d || new Date(); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function parseDate(s) { if (!s) return null; var p = String(s).split(/[-\/.]/); if (p.length < 3) return null; return new Date(+p[0], +p[1] - 1, +p[2]); }
function daysBetween(a, b) { return Math.round((b - a) / 86400000); }
var WEEK = ['日', '一', '二', '三', '四', '五', '六'];
function fmtMD(s) { var d = parseDate(s); return d ? (d.getMonth() + 1) + '月' + d.getDate() + '日' : ''; }
function fmtShort(s) { var d = parseDate(s); return d ? pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) : ''; }
function fmtTime(ts) { var d = new Date(ts); return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
function sum(a) { var s = 0; for (var i = 0; i < a.length; i++) s += a[i]; return s; }
function avg(a) { return a.length ? sum(a) / a.length : 0; }
function fmtNum(v, d) { if (v === null || v === undefined || isNaN(v)) return '—'; d = d === undefined ? 1 : d; var m = Math.pow(10, d); var r = Math.round(v * m) / m; return String(r); }
function pct(v) { if (v === null || v === undefined || isNaN(v)) return '—'; return Math.round(v * 1000) / 10 + '%'; }
function deepClone(o) { return JSON.parse(JSON.stringify(o)); }

/* ---------- 存储：桌面版写文件（主进程），网页版 IndexedDB（大容量）优先，localStorage 兜底，都不可用降级为内存 ---------- */
/* 桌面版（Electron）通过 preload 暴露的 window.desktop 读写本机文件，不依赖浏览器存储位置，也不受 5MB 限制 */
var DT_STORE = (typeof window !== 'undefined' && window.desktop && window.desktop.storage) || null;
/* 桌面版导入时的兼容读取：先在桌面数据里找，再回头读浏览器里可能残留的旧版数据 */
function legacyLoad() {
  return Promise.all(LEGACY_KEYS.map(function (k) { return Store.get(k); })).then(function (vals) {
    var got = [];
    vals.forEach(function (r0) { if (r0) { try { var o = JSON.parse(r0); if (o && o.settings && o.settings.onboarded) got.push(o); } catch (e) { } } });
    return got;
  });
}
var Store = (function () {
  var mem = {}, lsOk = true;
  try { localStorage.setItem('__bzr_t', '1'); localStorage.removeItem('__bzr_t'); } catch (e) { lsOk = false; }

  /* IndexedDB 封装：容量远大于 localStorage 的 5MB，用于存完整的全量数据 */
  var DB_NAME = 'bzr-workbench-db', DB_VER = 1, OBJ = 'kv';
  var _db = null, _opening = null;
  function openDB() {
    if (_db) return Promise.resolve(_db);
    if (_opening) return _opening;
    _opening = new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('no-indexeddb')); return; }
      var req;
      try { req = indexedDB.open(DB_NAME, DB_VER); } catch (e) { reject(e); return; }
      req.onupgradeneeded = function (e) { var db = e.target.result; if (!db.objectStoreNames.contains(OBJ)) db.createObjectStore(OBJ); };
      req.onsuccess = function (e) { _db = e.target.result; resolve(_db); };
      req.onerror = function (e) { _db = null; _opening = null; reject(e.target.error || new Error('idb-open-error')); };
      req.onblocked = function () { _db = null; _opening = null; reject(new Error('idb-blocked')); };
    });
    return _opening;
  }
  function idbGet(k) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = db.transaction(OBJ, 'readonly');
          var rq = tx.objectStore(OBJ).get(k);
          rq.onsuccess = function () { resolve(rq.result == null ? null : rq.result); };
          rq.onerror = function () { reject(rq.error || new Error('idb-get-error')); };
        } catch (e) { reject(e); }
      });
    });
  }
  function idbSet(k, v) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = db.transaction(OBJ, 'readwrite');
          tx.objectStore(OBJ).put(v, k);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { reject(tx.error || new Error('idb-set-error')); };
          tx.onabort = function () { reject(tx.error || new Error('idb-set-abort')); };
        } catch (e) { reject(e); }
      });
    });
  }
  function idbDel(k) {
    return openDB().then(function (db) {
      return new Promise(function (resolve, reject) {
        try {
          var tx = db.transaction(OBJ, 'readwrite');
          tx.objectStore(OBJ).delete(k);
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { reject(tx.error || new Error('idb-del-error')); };
        } catch (e) { reject(e); }
      });
    });
  }

  function lsGet(k) { try { return lsOk ? localStorage.getItem(k) : null; } catch (e) { return null; } }
  function lsSet(k, v) { try { if (!lsOk) return false; localStorage.setItem(k, v); return true; } catch (e) { return false; } }
  function lsDel(k) { try { if (lsOk) localStorage.removeItem(k); } catch (e) { } }

  return {
    /* 是否有持久化能力（localStorage 或 IndexedDB 任一可用） */
    ok: function () { return !!DT_STORE || lsOk || !!window.indexedDB; },
    /* 是否桌面版（菜单、备份路径、打印等地方据此显示不同文案） */
    desktop: function () { return !!DT_STORE; },
    /* 同步读：仅 localStorage + 内存，用于需要同步值的少量场景 */
    getSync: function (k) { var v = lsGet(k); return v != null ? v : (mem[k] || null); },
    /* 异步读：优先 IndexedDB（最新完整），其次 localStorage，最后内存 */
    get: function (k) {
      if (DT_STORE && k === STORE_KEY) return DT_STORE.load();
      return idbGet(k).then(function (v) {
        if (v != null) return v;
        var l = lsGet(k); if (l != null) return l;
        return mem[k] || null;
      }).catch(function () {
        var l = lsGet(k); if (l != null) return l;
        return mem[k] || null;
      });
    },
    /* 异步写：双写 localStorage + IndexedDB；IndexedDB 失败则清其旧值，避免读到过期数据；都失败才用内存并返回 false */
    set: function (k, v) {
      if (DT_STORE && k === STORE_KEY) {
        /* 桌面版：只写本机文件；每天第一份自动留档 */
        return DT_STORE.save(v).then(function () {
          return DT_STORE.backup().catch(function () { return ''; }).then(function () { return true; });
        }).catch(function () { return false; });
      }
      var lsDone = lsSet(k, v);
      return idbSet(k, v).then(function () {
        return true;
      }).catch(function () {
        return idbDel(k).catch(function () { }).then(function () {
          if (!lsDone) mem[k] = v;
          return lsDone;
        });
      });
    },
    del: function (k) { lsDel(k); delete mem[k]; return idbDel(k).catch(function () { }); }
  };
})();


var S = null; // 全局状态
var saveTimer = null;
var IDX = null, CACHE = {};
var SAVE_SIZE = 0; // 最近一次保存的数据大小（字符数），用于「设置 → 数据」显示占用空间
function reindex() { IDX = null; CACHE = {}; }
function save(now) {
  if (!S) return;
  reindex();
  clearTimeout(saveTimer);
  var run = function () {
    var json = JSON.stringify(S);
    SAVE_SIZE = json.length;
    Store.set(STORE_KEY, json).then(function (ok) {
      if (!ok && window.UI) UI.toast('存储空间不足，请到设置里导出备份');
    });
  };
  if (now) run(); else saveTimer = setTimeout(run, 250);
}
function load() {
  return Store.get(STORE_KEY).then(function (raw) {
    if (raw) {
      SAVE_SIZE = raw.length;
      try { return migrate(JSON.parse(raw)); } catch (e) { return null; }
    }
    // 第一次打开 v2.0：把旧版班主任工作台（v1.1）和任课教师工作台的数据接过来；两个都用过就合并
    return legacyLoad().then(function (got) {
      if (!got.length) return null;
      try {
        var vs = got.filter(looksV11)[0], rk = got.filter(function (o) { return !looksV11(o); })[0];
        if (vs && rk) return mergeLegacy(migrate(rk), migrate(vs));
        var d = migrate(got[0]); d.from = d.from || 'rk'; return d;
      } catch (e2) { return null; }
    });
  });
}

/* ---------- 常量 ---------- */
var SLOT_KINDS = ['正课', '早读', '辅导', '晚自习', '课后服务', '教研', '值班', '其他'];
var CLASS_KINDS = ['正课', '早读', '辅导', '晚自习', '课后服务'];
var HW_KINDS = ['书面作业', '练习册', '试卷', '背诵 / 口头', '预习', '订正', '实践'];
var HW_ST = { ok: { t: '已交', s: '已交', tone: 'green' }, good: { t: '优秀', s: '优秀', tone: 'blue' }, redo: { t: '需订正', s: '订正', tone: 'amber' }, miss: { t: '未交', s: '未交', tone: 'red' } };
var HW_ORDER = [null, 'ok', 'good', 'redo', 'miss'];
var HW_SHELF = ['作业', '练习', '试卷', '订正', '错题', '预习'];
var STU_TAGS = ['课代表', '小组长', '尖子生', '学困生', '重点关注', '进步明显', '需要鼓励', '偏科'];
var EXAM_TYPES = ['月考', '期中', '期末', '周测', '单元测', '模拟考', '其他'];
var PART_PRESETS = [
  { t: '选择 / 填空 / 解答', parts: [['选择题', 0.25], ['填空题', 0.15], ['解答题', 0.6]] },
  { t: '积累 / 阅读 / 作文', parts: [['积累运用', 0.2], ['阅读', 0.4], ['作文', 0.4]] },
  { t: '听力 / 笔试 / 写作', parts: [['听力', 0.2], ['笔试', 0.6], ['书面表达', 0.2]] },
  { t: '选择 / 非选择', parts: [['选择题', 0.4], ['非选择题', 0.6]] }
];
var DEFAULT_REASONS = [
  { t: '积极发言', d: 1 }, { t: '回答精彩', d: 1 }, { t: '板演正确', d: 1 }, { t: '笔记认真', d: 1 }, { t: '小组合作好', d: 1 }, { t: '进步明显', d: 2 },
  { t: '上课走神', d: -1 }, { t: '没带学具', d: -1 }, { t: '讲话影响课堂', d: -1 }, { t: '作业未交', d: -1 }
];
var PERIOD_PRESETS = {
  '小学': [['早读', '07:50', '08:10'], ['第1节', '08:20', '09:00'], ['第2节', '09:10', '09:50'], ['第3节', '10:20', '11:00'], ['第4节', '11:10', '11:50'], ['第5节', '14:10', '14:50'], ['第6节', '15:00', '15:40'], ['课后服务', '16:00', '17:30']],
  '初中': [['早读', '07:20', '07:50'], ['第1节', '08:00', '08:45'], ['第2节', '08:55', '09:40'], ['第3节', '10:05', '10:50'], ['第4节', '11:00', '11:45'], ['第5节', '14:00', '14:45'], ['第6节', '14:55', '15:40'], ['第7节', '15:55', '16:40'], ['课后服务', '16:50', '18:00']],
  '高中': [['早读', '07:00', '07:40'], ['第1节', '07:50', '08:35'], ['第2节', '08:45', '09:30'], ['第3节', '09:55', '10:40'], ['第4节', '10:50', '11:35'], ['第5节', '14:00', '14:45'], ['第6节', '14:55', '15:40'], ['第7节', '15:55', '16:40'], ['第8节', '16:50', '17:35'], ['晚自习1', '19:00', '19:45'], ['晚自习2', '19:55', '20:40']]
};
function periodsPreset(stage) { return (PERIOD_PRESETS[stage] || PERIOD_PRESETS['初中']).map(function (p, i) { return { id: 'p' + i, name: p[0], start: p[1], end: p[2] }; }); }
function defaultFull(stage, subject) {
  if (/语文|数学|英语/.test(subject || '')) return stage === '高中' ? 150 : stage === '初中' ? 120 : 100;
  return 100;
}
var CLASS_COLORS = ['#2f7ff0', '#e5483b', '#14b0a6', '#f2a71b', '#7a5af5', '#3ea35c', '#e2569a', '#8a6d3b'];
function clsColor(c) { return CLASS_COLORS[(((c && c.color) || 0) % CLASS_COLORS.length + CLASS_COLORS.length) % CLASS_COLORS.length]; }
function stuColor(st) { return ART.groupColor(ART.hash(st.id) % 6); }

/* ---------- 桌椅排列（每个班单独设置） ---------- */
var DESK_PER = [[1, '单人单列'], [2, '双人同桌'], [3, '三人一排']];
var MAX_GROUPS = { 1: 12, 2: 6, 3: 4 };
function normLayout(lo) {
  lo = lo && typeof lo === 'object' ? lo : {};
  var per = [1, 2, 3].indexOf(+lo.per) >= 0 ? +lo.per : 2;
  var sd = lo.side && typeof lo.side === 'object' ? lo.side : {};
  return { per: per, auto: lo.auto !== false, groups: clamp(+lo.groups || (per === 1 ? 8 : per === 3 ? 3 : 4), 1, MAX_GROUPS[per]), rows: clamp(+lo.rows || 6, 1, 12), order: lo.order === 'col' ? 'col' : 'row', side: { l: clamp(+sd.l || 0, 0, 2), r: clamp(+sd.r || 0, 0, 2) } };
}

function byNo(a, b) { return String(a.no || '').localeCompare(String(b.no || ''), 'zh', { numeric: true }) || a.name.localeCompare(b.name, 'zh'); }

/* ---------- 从 v1.1（单个班主任班）迁移 ---------- */
function looksV11(d) { return d && d.settings && Array.isArray(d.students) && !Array.isArray(d.classes); }
function fromV11(o) {
  var s = defaultState(), os = o.settings || {}, t = os.teacher || {};
  var st = s.settings;
  ['school', 'stage', 'grade', 'term', 'termStart', 'anim', 'lastBackup', 'maskSeq'].forEach(function (k) { if (os[k] !== undefined) st[k] = os[k]; });
  st.teacher = { name: t.name || '老师', gender: t.gender === 'M' ? 'M' : 'F', subject: t.subject || '' };
  if (os.countdown) st.countdown = { label: os.countdown.label || '期末考试', date: os.countdown.date || '' };
  if (os.ai) st.ai = os.ai;
  if (Array.isArray(os.reasons) && os.reasons.length) st.reasons = os.reasons;
  if (Array.isArray(os.subjects) && os.subjects.length) st.subjects = os.subjects.filter(function (x) { return x && x.name; }).map(function (x) { return { name: x.name, full: +x.full > 0 ? +x.full : 100 }; });
  else st.subjects = subjectsPreset(st.stage);
  st.periods = periodsPreset(st.stage);
  st.boardLeft = os.boardLeft || '';
  st.hrNote = String(os.boardRight || '').split('\n').filter(function (l) { return l.trim() && !/^值日/.test(l.trim()); }).join('\n');
  st.onboarded = true;
  var cid = 'c' + Date.now().toString(36);
  var lo = { per: [1, 2, 3].indexOf(+os.desk) >= 0 ? +os.desk : 2, auto: false, groups: +os.cols || +os.pairs || 4, rows: +os.rows || 6, order: os.seatOrder === 'col' ? 'col' : 'row', side: { l: +os.podL || 0, r: +os.podR || 0 } };
  var seats = {}, stus = (o.students || []).filter(function (x) { return x && x.id && x.name; });
  stus.forEach(function (x) {
    var k = x.seat; if (!k) return;
    var m = /^pod([LR])(\d)$/.exec(k);
    seats[x.id] = m ? m[1] + (+m[2] - 1) : k;
    delete x.seat; delete x.group;
  });
  stus.forEach(function (x) { if (!Array.isArray(x.tags)) x.tags = []; if (!Array.isArray(x.comments)) x.comments = []; if (!Array.isArray(x.parents)) x.parents = []; if (x.note === undefined) x.note = ''; });
  s.classes = [{ id: cid, name: os.className || '我的班级', room: os.room || '', color: 1, students: stus, seats: seats, layout: normLayout(lo) }];
  st.hr = cid; st.cur = cid;
  var own = st.teacher.subject;
  s.exams = (o.exams || []).filter(function (e) { return e && e.id; }).map(function (e) {
    var subs = (e.subjects || []).filter(function (x) { return x && x.name; });
    var mine = own ? subs.filter(function (x) { return x.name === own; })[0] : null;
    var nx = { id: e.id, name: e.name || '考试', date: e.date || todayStr(), type: e.type || '其他', cids: [cid], own: !!mine, parts: [{ name: '成绩', full: mine ? (+mine.full || 100) : 100 }], scores: {}, subs: subs.filter(function (x) { return x !== mine; }).map(function (x) { return { name: x.name, full: +x.full > 0 ? +x.full : 100 }; }), ss: {} };
    Object.keys(e.scores || {}).forEach(function (sid) {
      var row = e.scores[sid] || {};
      if (mine && row[mine.name] !== undefined) nx.scores[sid] = { '成绩': row[mine.name] };
      nx.subs.forEach(function (sb) { if (row[sb.name] !== undefined) { if (!nx.ss[sid]) nx.ss[sid] = {}; nx.ss[sid][sb.name] = row[sb.name]; } });
    });
    return nx;
  });
  s.attendance = o.attendance && typeof o.attendance === 'object' ? o.attendance : {};
  s.points = (o.points || []).filter(function (p) { return p && p.sid; }).map(function (p) { p.cid = cid; return p; });
  s.records = Array.isArray(o.records) ? o.records : [];
  s.todos = Array.isArray(o.todos) ? o.todos : [];
  s.chats = Array.isArray(o.chats) ? o.chats : [];
  s.demo = !!o.demo;
  s.from = 'v1.1';
  return s;
}

/* ---------- 两个旧版都用过：任课教师工作台的数据为底，把 v1.1 的班合并进来设为班主任班 ---------- */
function mergeLegacy(base, v) {
  if (v.demo && !base.demo) { base.from = 'rk'; return base; }
  if (base.demo && !v.demo) return v;
  if (base.demo && v.demo) { base.from = 'demo'; return base; }   // 两边都是示例数据：示例之间没有用户数据，取 base 即可
  var vc = v.classes[0], st = base.settings, vs = v.settings, idm = {};
  function nn(x) { return String(x || '').replace(/[\s（）()班]/g, ''); }
  function re(sid) { return idm[sid] || sid; }
  function remap(o) { var n = {}; Object.keys(o || {}).forEach(function (k) { n[re(k)] = o[k]; }); return n; }
  var target = base.classes.filter(function (c) { return nn(c.name) === nn(vc.name); })[0];
  if (target) {   // 同名的班，名单大半对得上才算同一个班
    var names = {}; target.students.forEach(function (x) { names[x.name] = 1; });
    var hit = vc.students.filter(function (x) { return names[x.name]; }).length;
    if (!vc.students.length || hit / vc.students.length < 0.5) { vc.name = vc.name + '（班主任）'; target = null; }
  }
  if (target) {
    // 每个学生只能对上一次：先按姓名 + 学号对，再按姓名；同名的按学号顺序一一配对，不会把两个人并成一个
    var pool = target.students.slice().sort(byNo);
    function take(x) {
      var c1 = pool.filter(function (m) { return m.name === x.name && x.no && String(m.no) === String(x.no); });
      var c = c1.length ? c1 : pool.filter(function (m) { return m.name === x.name; });
      if (!c.length) return null;
      pool.splice(pool.indexOf(c[0]), 1); return c[0];
    }
    vc.students.slice().sort(byNo).forEach(function (x) {
      var m = take(x);
      if (!m) { idm[x.id] = uid('stu'); x.id = idm[x.id]; target.students.push(x); return; }
      idm[x.id] = m.id;
      ['birthday', 'role', 'family', 'familyNote', 'study', 'personality', 'health', 'boarding', 'no', 'note'].forEach(function (k) { if (x[k] !== undefined && x[k] !== '' && (m[k] === undefined || m[k] === '')) m[k] = x[k]; });
      if ((!m.parents || !m.parents.length) && (x.parents || []).length) m.parents = x.parents;
      (x.tags || []).forEach(function (t) { if ((m.tags || (m.tags = [])).indexOf(t) < 0) m.tags.push(t); });
      m.comments = (m.comments || []).concat(x.comments || []);
    });
  } else {
    target = vc;
    vc.students.forEach(function (x) { idm[x.id] = uid('stu'); x.id = idm[x.id]; });
    vc.seats = remap(vc.seats);
    var used = {}; base.classes.forEach(function (c) { used[(c.color || 0) % CLASS_COLORS.length] = 1; });
    for (var ci = 0; ci < CLASS_COLORS.length; ci++) if (!used[ci]) { vc.color = ci; break; }
    base.classes.unshift(vc);
  }
  var tid = target.id;
  st.hr = tid; st.cur = tid;
  st.subjects = vs.subjects; st.hrNote = vs.hrNote; st.boardLeft = vs.boardLeft;
  Object.keys(v.attendance).forEach(function (d) { var day = base.attendance[d] || (base.attendance[d] = {}); Object.keys(v.attendance[d]).forEach(function (sid) { day[re(sid)] = v.attendance[d][sid]; }); });
  v.records.forEach(function (r) { r.sid = re(r.sid); base.records.push(r); });
  v.points.forEach(function (p) { p.sid = re(p.sid); p.cid = tid; base.points.push(p); });
  base.todos = base.todos.concat(v.todos); base.chats = base.chats.concat(v.chats);
  v.exams.forEach(function (e) {
    var be = base.exams.filter(function (x) { return x.name === e.name && (x.cids.indexOf(tid) >= 0 || (x.date === e.date && x.parts.length === 1)); })[0];
    if (!be) { e.id = uid('ex'); e.cids = [tid]; e.scores = remap(e.scores); e.ss = remap(e.ss); base.exams.push(e); return; }
    if (be.cids.indexOf(tid) < 0) be.cids.push(tid);
    be.subs = be.subs || []; be.ss = be.ss || {};
    e.subs.forEach(function (sb) { if (!be.subs.some(function (q) { return q.name === sb.name; })) be.subs.push(sb); });
    var ss = remap(e.ss); Object.keys(ss).forEach(function (sid) { var r = be.ss[sid] || (be.ss[sid] = {}); Object.keys(ss[sid]).forEach(function (k) { r[k] = ss[sid][k]; }); });
    if (e.own && be.own !== false && be.parts.length === 1) { var sc = remap(e.scores); Object.keys(sc).forEach(function (sid) { if (!be.scores[sid]) { be.scores[sid] = {}; be.scores[sid][be.parts[0].name] = sc[sid]['成绩']; } }); }
  });
  base.from = 'merge';
  return base;
}


/* ---------- 默认设置 ---------- */
function defaultState() {
  return {
    v: 1,
    demo: false,
    settings: {
      school: '', stage: '初中', grade: '', term: '', termStart: '2026-09-01', termEnd: '2027-01-22',
      countdown: { label: '期末考试', date: '2027-01-15' },
      teacher: { name: '老师', gender: 'F', subject: '数学' },
      periods: periodsPreset('初中'), days: 5,
      thr: { pass: 60, good: 85, low: 40 },
      reasons: deepClone(DEFAULT_REASONS),
      anim: true,
      ai: { provider: 'deepseek', base: 'https://api.deepseek.com', key: '', model: 'deepseek-flash', mask: true, temp: 0.7 },
      lastBackup: 0, onboarded: false, maskSeq: 0, cur: '',
      hr: '', subjects: subjectsPreset('初中'), hrNote: '', boardLeft: ''
    },
    classes: [], tt: {}, changes: [], units: [], prog: {}, hw: [], exams: [], points: [], todos: [], chats: [],
    attendance: {}, records: [], ctt: {}, duty: {}
  };
}
function migrate(s) {
  if (looksV11(s)) s = fromV11(s);
  var d = defaultState();
  s.settings = Object.assign({}, d.settings, s.settings || {});
  ['ai', 'teacher', 'countdown', 'thr'].forEach(function (k) { s.settings[k] = Object.assign({}, d.settings[k], s.settings[k] || {}); });
  if (!Array.isArray(s.settings.periods) || !s.settings.periods.length) s.settings.periods = periodsPreset(s.settings.stage);
  s.settings.periods = s.settings.periods.filter(function (p) { return p && p.id; });
  if (!Array.isArray(s.settings.reasons)) s.settings.reasons = deepClone(DEFAULT_REASONS);
  s.settings.days = clamp(+s.settings.days || 5, 5, 7);
  ['classes', 'changes', 'units', 'hw', 'exams', 'points', 'todos', 'chats'].forEach(function (k) { if (!Array.isArray(s[k])) s[k] = []; });
  ['tt', 'prog', 'attendance', 'ctt', 'duty'].forEach(function (k) { if (!s[k] || typeof s[k] !== 'object' || Array.isArray(s[k])) s[k] = {}; });
  if (!Array.isArray(s.records)) s.records = [];
  s.records = s.records.filter(function (r) { return r && r.sid; });
  Object.keys(s.attendance).forEach(function (k) { if (!s.attendance[k] || typeof s.attendance[k] !== 'object') s.attendance[k] = {}; });
  if (!Array.isArray(s.settings.subjects) || !s.settings.subjects.length) s.settings.subjects = subjectsPreset(s.settings.stage);
  s.settings.subjects = s.settings.subjects.filter(function (x) { return x && x.name; }).map(function (x) { return { name: x.name, full: +x.full > 0 ? +x.full : 100 }; });
  if (typeof s.settings.hrNote !== 'string') s.settings.hrNote = '';
  s.classes = s.classes.filter(function (c) { return c && c.id && c.name; });
  s.classes.forEach(function (c, i) {
    if (!Array.isArray(c.students)) c.students = [];
    if (c.color === undefined) c.color = i;
    c.layout = normLayout(c.layout);
    if (!c.seats || typeof c.seats !== 'object' || Array.isArray(c.seats)) c.seats = {};
    c.students = c.students.filter(function (st) { return st && st.id && st.name; });
    c.students.forEach(function (st) { if (!Array.isArray(st.tags)) st.tags = []; if (!Array.isArray(st.comments)) st.comments = []; if (st.note === undefined) st.note = ''; });
  });
  s.exams = s.exams.filter(function (e) { return e && e.id; }).map(function (e) {
    if (!Array.isArray(e.parts) || !e.parts.length) e.parts = [{ name: '成绩', full: +e.full > 0 ? +e.full : 100 }];
    e.parts = e.parts.filter(function (x) { return x && x.name; }).map(function (x) { return { name: x.name, full: +x.full > 0 ? +x.full : 100 }; });
    if (!e.parts.length) e.parts = [{ name: '成绩', full: 100 }];
    if (!Array.isArray(e.cids)) e.cids = [];
    if (!e.scores || typeof e.scores !== 'object') e.scores = {};
    if (!e.name) e.name = '未命名考试';
    if (!e.date) e.date = todayStr();
    if (e.own === false) e.own = false; else delete e.own;
    if (!Array.isArray(e.subs)) e.subs = [];
    e.subs = e.subs.filter(function (x) { return x && x.name; }).map(function (x) { return { name: x.name, full: +x.full > 0 ? +x.full : 100 }; });
    if (!e.ss || typeof e.ss !== 'object') e.ss = {};
    return e;
  });
  if (s.settings.hr && !s.classes.some(function (c) { return c.id === s.settings.hr; })) s.settings.hr = '';
  s.hw = s.hw.filter(function (h) { return h && h.id && h.cid; });
  s.hw.forEach(function (h) { if (!h.st || typeof h.st !== 'object') h.st = {}; if (!h.title) h.title = '作业'; if (!h.date) h.date = todayStr(); });
  s.points = s.points.filter(function (p) { return p && p.sid && typeof p.d === 'number'; });
  s.changes = s.changes.filter(function (c) { return c && c.date && c.pid; });
  s.units = s.units.filter(function (u) { return u && u.id && u.name; });
  // 上次关闭页面时正在生成的回复：标记为中断，允许重试
  s.chats.forEach(function (c) {
    if (!Array.isArray(c.msgs)) c.msgs = [];
    c.msgs.forEach(function (m) {
      if (m.streaming) { m.streaming = false; if (!m.content) m.err = '上次生成被中断了（页面关闭或刷新），可以点「重试」。'; else m.content += '\n\n（上次生成被中断，可以点「重新生成」）'; }
      if (m.batch) m.batch.items.forEach(function (it) { if (it.st === 'run') it.st = 'wait'; });
    });
  });
  return s;
}



var SUBJECT_PRESETS = {
  '小学': [['语文', 100], ['数学', 100], ['英语', 100], ['科学', 100], ['道法', 100]],
  '初中': [['语文', 120], ['数学', 120], ['英语', 120], ['物理', 100], ['化学', 100], ['道法', 100], ['历史', 100], ['地理', 100], ['生物', 100]],
  '高中': [['语文', 150], ['数学', 150], ['英语', 150], ['物理', 100], ['化学', 100], ['生物', 100], ['政治', 100], ['历史', 100], ['地理', 100]]
};
function subjectsPreset(stage) { return (SUBJECT_PRESETS[stage] || SUBJECT_PRESETS['初中']).map(function (x) { return { name: x[0], full: x[1] }; }); }
function setS(v) { S = v; }
function setIdx(v) { IDX = v; }

export { $, $$, CACHE, CLASS_COLORS, CLASS_KINDS, DEFAULT_REASONS, DESK_PER, EXAM_TYPES, HW_KINDS, HW_ORDER, HW_SHELF, HW_ST, IDX, LEGACY_KEYS, MAX_GROUPS, PART_PRESETS, PERIOD_PRESETS, S, SAVE_SIZE, SLOT_KINDS, STORE_KEY, STU_TAGS, SUBJECT_PRESETS, Store, VERSION, WEEK, avg, byNo, clamp, clsColor, daysBetween, deepClone, defaultFull, defaultState, esc, fmtMD, fmtNum, fmtShort, fmtTime, fromV11, load, looksV11, mergeLegacy, migrate, normLayout, pad2, parseDate, pct, periodsPreset, reindex, round1, save, saveTimer, setIdx, setS, stuColor, subjectsPreset, sum, todayStr, uid };
