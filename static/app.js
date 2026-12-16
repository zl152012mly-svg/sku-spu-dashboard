/* SKU&SPU 清洗看板 —— 前端逻辑 */
'use strict';

let HEADER = [], ROWS = [], STATS = null, MISSING_ROWS = [];
let FILTER_OPTIONS = {}, ANOM_COUNTS = { all: 0, pending: 0 };
let ANNOTS = {};              // id_key -> {status,note,version}，来自 /api/state.annotations
let REF = null, RAW = null, REF_STALE = false, HAS_RAW = false, SHARED_STORAGE = false;   // 数据源状态
let LX = null, WM = null, TEMU = null, OPS = null;     // 可选数据源：领星清单 / walmart 报表 / Temu 报表 / 产品运营表
let ADMIN = null;                                     // 可选数据源：管理员检查表（品类）
let LX_STALE = false, WM_STALE = false, ADMIN_STALE = false;  // 数据源是否比当前看板新
let TEMU_STALE = false, OPS_STALE = false;                    // Temu 报表 / 产品运营表是否比当前看板新
let COL = {};                 // 列名 -> 索引
let TABLE = null, MISSING_TABLE = null;
let PKG_CHART = null, FAHUO_CHART = null;
const F = { stores: new Set(), pkgs: new Set(), spus: new Set(), skus: new Set(), ops: new Set(), opgroups: new Set(), tag: '', fahuo: '', anom: '' };
let noteTimer = null;

const $$ = (s, r = document) => r.querySelector(s);
const $$a = (s, r = document) => Array.from(r.querySelectorAll(s));

/** 安全解析 JSON：若后端返回 HTML 错误页，给出友好提示 */
async function safeJson(r) {
  const text = await r.text();
  try { return { ok: r.ok && (r.status >= 200 && r.status < 300), d: JSON.parse(text), text: '' }; }
  catch (e) {
    const head = text.slice(0, 4000);
    // Cloudflare 人机验证/拦截页（Render 唤醒期常见）：给可操作提示，不倾倒页面原文
    if (/Just a moment|challenge-platform|cdn-cgi\/challenge|Attention Required|cf-browser-verification/i.test(head)) {
      return { ok: false, d: { msg: '云端正在唤醒或人机验证中（Cloudflare 拦截），本次操作未生效；请等 10~30 秒后重试，若反复出现请刷新页面。' }, text: 'cloudflare-challenge' };
    }
    const snippet = text
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ').trim().slice(0, 160);
    return { ok: false, d: { msg: snippet || `服务器返回非 JSON（HTTP ${r.status}）` }, text: snippet };
  }
}

function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function escAttr(s) {
  return String(s == null ? '' : s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* ---------- 访问口令（轻级鉴权） ---------- */
const AUTH_KEY = 'sku_spu_auth_token';

/* 2026-11-09 阶段0补修：原生 fetch 没有超时，后端繁忙 / 云端唤醒时请求会永久挂起，
   进度遮罩停在 60% 且 .catch() 永远不触发（用户反馈「有时一直转不出来」）。
   统一用 AbortController 设上限；单个大接口可用 opts.timeoutMs 覆盖。 */
function fetchWithTimeout(url, opts, ms) {
  const ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  const reqOpts = ctrl ? Object.assign({}, opts, { signal: ctrl.signal }) : opts;
  let timer = null;
  if (ctrl) timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, ms);
  const done = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const p = fetch(url, reqOpts);
  return p.then(v => { done(); return v; }, e => { done(); throw e; });
}

async function apiCall(url, opts = {}) {
  const ms = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30000;
  const clean = Object.assign({}, opts);
  delete clean.timeoutMs;                       // 不把自定义字段透传给 fetch
  clean.headers = Object.assign({}, clean.headers || {});
  const tok = localStorage.getItem(AUTH_KEY);
  if (tok) clean.headers['X-Auth-Token'] = tok;
  let r;
  try {
    r = await fetchWithTimeout(url, clean, ms);
  } catch (e) {
    if (e && (e.name === 'AbortError' || /abort/i.test(e.message || ''))) {
      throw new Error('请求超时（' + Math.round(ms / 1000) + ' 秒），服务器暂未响应；请点「重新载入」再试');
    }
    throw e;
  }
  if (r.status === 401) { showLogin(); }
  return r;
}

function showLogin() {
  const box = $$('#login-modal');
  if (box) box.classList.remove('hide');
  const inp = $$('#login-pwd');
  if (inp) { inp.focus(); }
}

/* ---------- 明细导出 ---------- */
/** 把行数组导出为 CSV（前端生成，带 BOM 防 Excel 中文乱码；含全部 25 列） */
function exportCsv(rows, name) {
  if (!rows || !rows.length) { alert('没有可导出的数据'); return; }
  const q = v => {
    const s = String(v == null ? '' : v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [HEADER.map(q).join(',')];
  for (const r of rows) lines.push(r.map(q).join(','));
  // \ufeff = BOM，Excel 打开 CSV 中文不乱码
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name + '_' + new Date().toISOString().slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(a.href);
}

function pageFilterBody(useFilters, searchText) {
  const body = { search: searchText || '', filters: {} };
  if (useFilters) {
    body.filters = {
      stores: Array.from(F.stores), pkgs: Array.from(F.pkgs),
      spus: Array.from(F.spus), skus: Array.from(F.skus),
      ops: Array.from(F.ops), opgroups: Array.from(F.opgroups),
      tag: F.tag, fahuo: F.fahuo, anom: F.anom
    };
  }
  return body;
}
/** 服务端导出：全部 / 当前筛选结果，浏览器不再持有 6.8 万行
 *  2026-12-16：改浏览器原生下载（隐藏 form POST + iframe）。
 *  旧实现 fetch + r.blob()：超时只保护到响应头，读 11MB 响应体时若网络/企业微信内置浏览器卡住，
 *  提示会永远停在「正在服务端生成 CSV…」且不报错（用户反馈等半小时无下载）。
 *  原生下载的响应体由浏览器下载管理器接管，可显示进度、可取消，不再经过 JS blob。 */
function exportStateCsv(useFilters) {
  const search = useFilters && TABLE ? ($('#tbl_filter', TABLE.table().container())?.value || '') : '';
  const body = pageFilterBody(useFilters, search);
  const tip = $$('#dl-tip');
  try {
    let form = document.getElementById('__stateExportForm');
    if (!form) {
      const frame = document.createElement('iframe');
      frame.name = '__stateExportFrame';
      frame.style.display = 'none';
      document.body.appendChild(frame);
      form = document.createElement('form');
      form.id = '__stateExportForm';
      form.method = 'POST';
      form.action = '/api/state-export';
      form.target = frame.name;               // 响应落在隐藏 iframe，不跳走当前页
      form.style.display = 'none';
      const payload = document.createElement('input');
      payload.type = 'hidden'; payload.name = 'payload';
      const scope = document.createElement('input');
      scope.type = 'hidden'; scope.name = 'scope';
      form.appendChild(payload); form.appendChild(scope);
      document.body.appendChild(form);
    }
    form.elements.payload.value = JSON.stringify(body);
    form.elements.scope.value = useFilters ? 'filtered' : 'all';
    // 鉴权：主站取数每次都带 X-Auth-Token，auth.py 会写回 session；form 同域提交自动带 cookie。
    if (tip) tip.textContent = '已开始下载，请查看浏览器下载栏（数据量大时请稍候）';
    form.submit();
    if (tip) setTimeout(() => {
      if (tip.textContent.indexOf('已开始下载') === 0) tip.textContent = '';
    }, 12000);
  } catch (e) {
    if (tip) { tip.textContent = '导出失败：' + (e && e.message || e); setTimeout(() => { tip.textContent = ''; }, 6000); }
  }
}
function exportFiltered() { return exportStateCsv(true); }

/* ---------- 计算进度遮罩 ---------- */
let PG_TIMER = null;

function showProgress(title, poll) {
  // poll === false：纯前端载入（/api/state 下载）不轮询后端计算进度，
  // 否则会显示后端 PROGRESS 里上次重算残留的「100% 完成」，看起来像卡死。
  const m = $$('#prog-mask');
  if (!m) return;
  $$('#pg-title').textContent = title || '正在计算…';
  $$('#pg-fill').style.width = '0%';
  $$('#pg-stage').textContent = '准备中…';
  $$('#pg-meta').textContent = '';
  m.classList.remove('hide');
  if (PG_TIMER) clearInterval(PG_TIMER);
  PG_TIMER = (poll === false) ? null : setInterval(pollProgress, 500);  // 每 0.5s 轮询后端真实进度
  clearProgressFailure();
}

function hideProgress() {
  const m = $$('#prog-mask');
  if (m) m.classList.add('hide');
  if (PG_TIMER) { clearInterval(PG_TIMER); PG_TIMER = null; }
}

/* 载入失败 / 超时：不直接 hideProgress（遮罩消失后用户没有任何出口），
   改成把遮罩切成失败态，给「重新载入 / 关闭遮罩」两个明确动作。 */
function clearProgressFailure() {
  const box = $$('#pg-actions');
  if (box) box.classList.add('hide');
}
function showProgressFailure(reason) {
  if (PG_TIMER) { clearInterval(PG_TIMER); PG_TIMER = null; }
  const m = $$('#prog-mask');
  if (m) m.classList.remove('hide');
  const t = $$('#pg-title'); if (t) t.textContent = '明细数据没能载入';
  const s = $$('#pg-stage'); if (s) s.textContent = reason || '服务器暂未响应';
  const mt = $$('#pg-meta'); if (mt) mt.textContent = '可点「重新载入」重试，或关闭遮罩查看当前页面';
  const box = $$('#pg-actions'); if (box) box.classList.remove('hide');
}
function retryLoadState() { clearProgressFailure(); loadState(null, ''); }
function closeProgress() { clearProgressFailure(); hideProgress(); }

function setProgress(pct, stage, elapsed) {
  const fill = $$('#pg-fill'), st = $$('#pg-stage'), mt = $$('#pg-meta');
  if (fill) fill.style.width = (pct || 0) + '%';
  if (st) st.textContent = stage || '';
  if (mt) {
    const parts = [];
    if (pct != null) parts.push((pct || 0) + '%');
    if (elapsed != null) parts.push('已用时 ' + elapsed + ' 秒');
    mt.textContent = parts.join('　·　');
  }
}

async function pollProgress() {
  try {
    const { ok, d } = await apiCall('/api/progress').then(safeJson);
    if (!ok || !d || !d.progress) return;
    const p = d.progress;
    setProgress(p.pct, p.stage, p.elapsed);
    if (!p.running && PG_TIMER) { clearInterval(PG_TIMER); PG_TIMER = null; }
  } catch (e) { /* 轮询失败不打断流程 */ }
}

/* 带 token 的下载：fetch 拿 blob → URL.createObjectURL 触发下载。
   浏览器原生导航(window.location.href)不会携带 X-Auth-Token，会被鉴权拦截 401。 */
async function authedDownload(url) {
  const button = url === '/api/download' ? $$('#btn-download') : null;
  const status = $$('#download-status');
  const started = Date.now();
  let timer = null;
  if (button && button.disabled) return;
  if (button) { button.disabled = true; button.textContent = '正在准备下载…'; }
  if (status) status.textContent = '请求已发送，等待服务器生成文件…';
  timer = setInterval(() => {
    if (status) status.textContent = `服务器处理中，已等待 ${Math.floor((Date.now() - started) / 1000)} 秒…`;
  }, 1000);
  try {
    const tok = localStorage.getItem(AUTH_KEY);
    const r = await fetch(url, { headers: { 'X-Auth-Token': tok || '' } });
    if (r.status === 401) { showLogin(); throw new Error('登录状态已失效，请重新输入访问口令'); }
    if (!r.ok) {
      let message = `HTTP ${r.status}`;
      try { const d = await r.json(); if (d.msg) message = d.msg; } catch (_) {}
      throw new Error(message);
    }
    // 内容类型护栏：云端返回网页（唤醒/人机验证）而非文件时，明确报错而不是把 HTML 存成文件
    if (/text\/html/i.test(r.headers.get('Content-Type') || '')) {
      throw new Error('云端返回了网页而非文件（可能正在唤醒或人机验证），请等 10~30 秒后重试下载');
    }
    clearInterval(timer); timer = null;
    const total = Number(r.headers.get('Content-Length')) || 0;
    if (status) status.textContent = total ? '服务器已生成文件，正在接收 0%…' : '服务器已生成文件，正在接收…';
    const reader = r.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); received += value.byteLength;
      if (status) status.textContent = total
        ? `正在接收文件 ${Math.min(100, Math.floor(received * 100 / total))}%…`
        : `正在接收文件（${(received / 1048576).toFixed(1)} MB）…`;
    }
    const blob = new Blob(chunks, { type: r.headers.get('Content-Type') || 'text/csv;charset=utf-8' });
    const cd = r.headers.get('Content-Disposition') || '';
    const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
    let name = 'download';
    if (m) { try { name = decodeURIComponent(m[1]); } catch (e) { name = m[1]; } }
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
    if (status) status.textContent = '文件已生成，浏览器已开始下载。';
  } catch (e) {
    if (status) status.textContent = '下载失败：' + (e.message || e);
    else alert('下载失败：' + (e.message || e));
  } finally {
    if (timer) clearInterval(timer);
    if (button) { button.disabled = false; button.textContent = '下载清洗结果 CSV'; }
  }
}

async function doLogin() {
  const pwd = ($$('#login-pwd') || {}).value || '';
  const msg = $$('#login-msg');
  if (msg) msg.textContent = '';
  try {
    const r = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pwd })
    });
    const d = await r.json();
    if (d && d.ok && d.token) {
      localStorage.setItem(AUTH_KEY, d.token);
      const box = $$('#login-modal');
      if (box) box.classList.add('hide');
      location.reload();
    } else {
      if (msg) msg.textContent = (d && d.msg) || '口令错误';
    }
  } catch (e) {
    if (msg) msg.textContent = '登录失败：' + e;
  }
}

/* ---------- 启动（用 DOMContentLoaded，避免与 jQuery 的 $ 冲突） ---------- */
document.addEventListener('DOMContentLoaded', () => {
  bindUploadUI();
  bindMissingPanel();
  $$('#btn-download').onclick = () => { authedDownload('/api/download'); };
  // 2026-10-29 入口统一: 数据源全部改到【系统设置 → 数据源管理】上传
  $$('#btn-new').onclick = () => { goConsoleUpload(); };
  $$('#btn-reset').onclick = resetFilters;
  $$('#btn-ref-change').onclick = () => { goConsoleUpload(); };
  $$('#btn-rebuild').onclick = () => rebuild($$('#refbar-text'));
  // 引导卡: 去系统设置上传 / 按当前数据源重算
  const gu = $$('#btn-guide-upload');
  if (gu) gu.onclick = () => { goConsoleUpload(); };
  const gr = $$('#btn-guide-rebuild');
  if (gr) gr.onclick = () => { rebuild($$('#guide-msg')); };
  // 明细导出：全部 / 按当前筛选结果
  $$('#btn-dl-all').onclick = () => exportStateCsv(false);
  $$('#btn-dl-filtered').onclick = exportFiltered;
  // 登录框回车提交
  const lp = $$('#login-pwd');
  if (lp) lp.addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  // 筛选控件
  $$('#f-tag').onchange = e => { F.tag = e.target.value; if (TABLE) TABLE.draw(); };
  $$('#f-fahuo').onchange = e => { F.fahuo = e.target.value; if (TABLE) TABLE.draw(); };
  $$('#f-anom').onchange = e => { F.anom = e.target.value; if (TABLE) TABLE.draw(); };
  // 明细表改 serverSide：筛选/搜索/分页全部由 /api/state-page 在服务端按同一口径执行，
  // 浏览器不再持有全量行（旧 ext.search 已移除，避免双份过滤）。

  // 缺失平台信息异常面板过滤（SKU / SPU / 来源）
  $.fn.dataTable.ext.search.push(function (settings, data, dataIndex) {
    if (settings.nTable.id !== 'tbl-missing') return true;
    const r = settings.aoData[dataIndex]._aData;
    if (MISSING_FILTERS.sku && !(r.sku || '').toLowerCase().includes(MISSING_FILTERS.sku)) return false;
    if (MISSING_FILTERS.spu && !(r.spu || '').toLowerCase().includes(MISSING_FILTERS.spu)) return false;
    if (MISSING_FILTERS.source && r.source !== MISSING_FILTERS.source) return false;
    return true;
  });

  // 启动：先探测口令状态；通过后再加载看板/上传页
  checkAuth().then(auth => {
    if (!auth) { showLogin(); return; }
    refreshStatus().then(st => {
      if (st && st.ready) loadState();
      else showUploadPanel();
    });
  });
});

async function checkAuth() {
  try {
    const tok = localStorage.getItem(AUTH_KEY);
    const headers = {};
    if (tok) headers['X-Auth-Token'] = tok;
    const r = await fetch('/api/ping', { headers });
    const d = await r.json();
    return !!(d && d.auth);
  } catch (e) {
    return false;
  }
}

function refreshStatus() {
  return apiCall('/api/status')
    .then(safeJson)
    .then(({ ok, d }) => {
      if (!ok || !d) return {};
      REF = d.reference; RAW = d.raw || null; REF_STALE = !!d.ref_stale; HAS_RAW = !!d.has_raw;
      SHARED_STORAGE = !!d.shared_storage;
      LX = d.lingxing || null; WM = d.walmart || null; ADMIN = d.admin || null; TEMU = d.temu || null;
      OPS = d.ops || null;
      LX_STALE = !!d.lx_stale; WM_STALE = !!d.wm_stale; ADMIN_STALE = !!d.admin_stale; TEMU_STALE = !!d.temu_stale;
      OPS_STALE = !!d.ops_stale;
      renderRefInfo(); renderLxInfo(); renderWmInfo(); renderAdminInfo(); renderTemuInfo();
      renderOpsInfo(); renderRawInfo();
      return d;
    }).catch(() => ({}));
}

/* ---------- 转单表（参考表，可更新） ---------- */
function renderRefInfo() {
  const box = $$('#ref-info');
  if (!box) return;
  if (!REF) {
    box.innerHTML = '<span class="warn">尚未上传转单表</span>　—— 请先上传，之后每次只需上传原始报表即可。';
    const lnk = $$('#lnk-ref-dl');
    if (lnk) lnk.classList.add('hide');
    return;
  }
  const lnk = $$('#lnk-ref-dl');
  if (lnk) lnk.classList.remove('hide');
  const s = REF.summary || {};
  const sheets = (s.sheets || []).map(x => `${escHtml(x.name)}(${x.rows}行)`).join('、');
  box.innerHTML =
    `<span class="ok">当前生效</span>：<b>${escHtml(REF.filename)}</b>　上传于 ${escHtml(REF.uploaded_at)}<br>` +
    `Sheet：${sheets || '—'}　｜　转单行 ${s.total_rows || 0}　｜　涉及 SKU ${s.sku_count || 0}　｜　转单组 ${s.group_count || 0}`;
}

/* ---------- 领星清单 / walmart 报表（可选数据源） ---------- */
function renderLxInfo() {
  const box = $$('#lx-info');
  if (!box) return;
  if (!LX) {
    box.innerHTML = '<span class="warn">未上传领星清单</span>　—— Amazon 店（HLLdeco / Home Nest / Urban / JYT / XYT）的 ASIN 与 listing 后台状态留空。';
    return;
  }
  const s = LX.summary || {};
  box.innerHTML =
    `<span class="ok">当前生效</span>：<b>${escHtml(LX.filename)}</b>　上传于 ${escHtml(LX.uploaded_at)}<br>` +
    `有效记录 ${s.rows || 0} 行　｜　可匹配 (店铺,MSKU) ${s.matched || 0} 组`;
}

function renderWmInfo() {
  const box = $$('#wm-info');
  if (!box) return;
  if (!WM) {
    box.innerHTML = '<span class="warn">未上传 walmart 报表</span>　—— US-Walmart 店的 ASIN 与 listing 后台状态留空。';
    return;
  }
  const s = WM.summary || {};
  box.innerHTML =
    `<span class="ok">当前生效</span>：<b>${escHtml(WM.filename)}</b>　上传于 ${escHtml(WM.uploaded_at)}<br>` +
    `有效记录 ${s.rows || 0} 行　｜　可匹配 SKU ${s.matched || 0} 个`;
}

function renderAdminInfo() {
  const box = $$('#admin-info');
  if (!box) return;
  if (!ADMIN) {
    box.innerHTML = '<span class="warn">未上传管理员检查表</span>　—— 「品类」列将为空（不影响其他功能）。';
    return;
  }
  const s = ADMIN.summary || {};
  box.innerHTML =
    `<span class="ok">当前生效</span>：<b>${escHtml(ADMIN.filename)}</b>　上传于 ${escHtml(ADMIN.uploaded_at)}<br>` +
    `有效记录 ${s.rows || 0} 行　｜　可匹配 SKU ${s.matched || 0} 个`;
}

function renderTemuInfo() {
  const box = $$('#temu-info');
  if (!box) return;
  const a = TEMU && TEMU.a, b = TEMU && TEMU.b;
  if (!a && !b) {
    box.innerHTML = '<span class="warn">未上传 Temu 报表</span>　—— Temu 店铺的「运营 / 运营组 / SPU / listing后台状态」留空（不影响其他功能）。';
    return;
  }
  const line = (tag, e) => e
    ? `<b>${tag}</b>　<span class="ok">已留档</span>　${escHtml(e.filename)}　上传于 ${escHtml(e.uploaded_at)}　｜　解析 ${(e.summary && e.summary.rows) || 0} 行<br>`
    : `<b>${tag}</b>　<span class="warn">未上传</span><br>`;
  box.innerHTML = line('A 类（含店铺列）', a) + line('B 类（COZY）', b);
}

function renderOpsInfo() {
  const box = $$('#ops-info');
  if (!box) return;
if (!OPS) {
box.innerHTML = '<span class="warn">未上传产品运营表</span>　—— 将<b>自动沿用新品/新色上传的款式表</b>（要求款式表含「AMZ组」「综合组-AMZ」sheet）；若款式表也没有，Amazon 店铺的运营/运营组会填「未查询到」（Walmart·Temu 不受影响）。';
return;
}
  const s = OPS.summary || {};
  const sheets = (s.sheets || []).map(escHtml).join('、') || '—';
  box.innerHTML =
    `<span class="ok">当前生效</span>：<b>${escHtml(OPS.filename)}</b>　上传于 ${escHtml(OPS.uploaded_at)}<br>` +
    `可查询 sheet：${sheets}　｜　SPU 别名键 ${s.rows || 0} 条<br>` +
`<button class="btn ghost" style="margin-top:8px;font-size:12px;" onclick="removeOps()">移除（改用款式表）</button>`;
}

function renderRawInfo() {
  const box = $$('#raw-info');
  const rebuildBtn = $$('#btn-rebuild-raw');
  const guideRebuild = $$('#btn-guide-rebuild');
  if (!box) {
    // 旧上传面板已移除(2026-12-10)，仅同步引导卡重算按钮状态
    if (guideRebuild) guideRebuild.disabled = !RAW;
    return;
  }
  if (!RAW) {
    box.innerHTML = '<span class="warn">未上传原始报表</span>　—— 请到【系统设置 → 数据源管理】上传「套件成员货品」（即原始表）。';
    if (rebuildBtn) rebuildBtn.disabled = true;
    if (guideRebuild) guideRebuild.disabled = true;
    return;
  }
  const s = RAW.summary || {};
  box.innerHTML =
    `<span class="ok">当前生效</span>：<b>${escHtml(RAW.filename || 'latest_raw.csv')}</b>　上传于 ${escHtml(RAW.uploaded_at || '—')}<br>` +
    `原始记录 ${s.rows || 0} 行　｜　字段 ${s.columns || '—'} 列`;
  if (rebuildBtn) rebuildBtn.disabled = false;
  if (guideRebuild) guideRebuild.disabled = false;
}

function bindUploadUI() {
  // 2026-12-10 上传入口收敛: 旧上传面板 DOM 已移除, 上传接口已封(410)。
  // 此处不再绑定任何上传控件; 所有数据源统一在【系统设置 → 数据源管理】上传。
}

/* 2026-12-10 上传入口收敛: uploadRef/uploadLx/uploadWm/uploadAdmin/uploadTemu/uploadOps/upload 已移除 */

/* 2026-12-10 修复: 上传入口收敛时误删了 rebuild() 定义, 但 btn-rebuild / btn-guide-rebuild
   仍在调用它 → 点「按当前数据源重算」报 ReferenceError、无反应。此处补回。
   依赖 showProgress/hideProgress/refreshStatus/loadState/safeJson/apiCall 均在本文件。 */
function rebuild(msgEl) {
  const msg = msgEl || $$('#ref-msg') || $$('#guide-msg');
  if (msg) { if (msg.className !== undefined) msg.className = 'msg'; if (msg.style) msg.style.color = ''; msg.textContent = ''; }
  showProgress('正在按当前数据源重算…');
  apiCall('/api/rebuild', { method: 'POST' })
    .then(safeJson)
    .then(({ ok, d }) => {
      if (!ok || !d.ok) {
        hideProgress();
        if (msg) { msg.className = 'msg err'; msg.textContent = '✗ ' + (d.msg || '重算失败'); }
        return;
      }
      // 重算不算上传新表格 → 数据更新时间保持不变。先 refreshStatus 清 *_stale，再载入明细渲染。
      refreshStatus().then(() => loadState(msg, '重算完成，数据更新时间保持不变'));
    })
    .catch(err => {
      hideProgress();
      if (msg) { msg.className = 'msg err'; msg.textContent = '✗ 重算失败：' + ((err && err.message) || err); }
    });
}

/* ---------- 首屏快照快通道（2026-12-10）----------
   /api/state 明细约 19MB，服务端 gzip/ETag/结果缓存都已做，剩下的耗时在浏览器：
   下载 → JSON.parse → 6.8 万行 DataTables 初始化。
   现在把上次完整响应连同 ETag 存 IndexedDB（不受 localStorage 5MB 限制）：
   下次进入先用快照瞬间渲染，再用 If-None-Match 条件请求校验；
   304 = 数据没变直接完成，200 = 换新版并重渲染。任何一步失败都回退原链路。 */
const SNAP_DB = 'sku_spu_page_snapshot';
const SNAP_STORE = 'snap';
function snapDb() {
  return new Promise(function (resolve, reject) {
    if (typeof indexedDB === 'undefined' || !indexedDB) { reject(new Error('no indexedDB')); return; }
    let req;
    try { req = indexedDB.open(SNAP_DB, 1); } catch (e) { reject(e); return; }
    req.onupgradeneeded = function () {
      const db = req.result;
      if (!db.objectStoreNames.contains(SNAP_STORE)) db.createObjectStore(SNAP_STORE);
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error || new Error('idb open failed')); };
  });
}
async function snapGet(key) {
  try {
    const db = await snapDb();
    return await new Promise(function (resolve) {
      try {
        const rq = db.transaction(SNAP_STORE, 'readonly').objectStore(SNAP_STORE).get(key);
        rq.onsuccess = function () { resolve(rq.result || null); };
        rq.onerror = function () { resolve(null); };
      } catch (e) { resolve(null); }
    });
  } catch (e) { return null; }
}
async function snapPut(key, rec) {
  try {
    const db = await snapDb();
    await new Promise(function (resolve) {
      try {
        const tx = db.transaction(SNAP_STORE, 'readwrite');
        tx.objectStore(SNAP_STORE).put(rec, key);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { resolve(); };
      } catch (e) { resolve(); }
    });
  } catch (e) { /* IndexedDB 不可用只是失去秒开，不影响正确性 */ }
}

/** 把 /api/state 的 payload 装进全局变量并渲染（快照与全量共用同一出口） */
function applyStatePayload(d, msgEl, doneNote, fromSnap) {
  HEADER = d.header || []; ROWS = d.rows || []; STATS = d.stats || {};
  ANNOTS = d.annotations || {};
  FILTER_OPTIONS = d.filter_options || {};
  ANOM_COUNTS = d.anom_counts || { all: 0, pending: 0 };
  MISSING_ROWS = (d.stats && d.stats.missing_platform_rows) || [];
  REF_STALE = !!d.ref_stale;
  COL = {}; HEADER.forEach((h, i) => COL[h] = i);
  renderDashboard(d);
  if (msgEl) {
    msgEl.className = 'msg';
    if (fromSnap) {
      msgEl.style.color = '#b45309';
      msgEl.innerHTML = '✓ 已从本机快照秒开（' + escHtml(d.uploaded_at || '—') +
        '），正在校验最新数据…';
    } else {
      msgEl.style.color = '#16a34a';
      msgEl.innerHTML = '✓ 计算完成，共 ' + ((d.stats && d.stats.total) || 0) + ' 行' +
        (doneNote ? '（' + escHtml(doneNote) + '）' : '');
    }
  }
}

/** 载入看板数据（17MB JSON，较慢，用进度遮罩给出反馈）
 *  msgEl: 可选，用于显示完成/失败提示的元素
 *  doneNote: 可选，完成时追加的说明文字 */
async function loadState(msgEl, doneNote) {
  if (loadState._inFlight) return;
  loadState._inFlight = true;
  let guard = null;
  const clearGuard = () => { if (guard) { clearTimeout(guard); guard = null; } };
  showProgress('正在载入看板…', false);   // 不轮询后端进度（见 showProgress 注释）
  setProgress(60, '正在下载明细数据…');
  // 整链看门狗：fetch 有超时了，但 r.text() 解析 / 大 JSON 反序列化仍可能挂住，
  // 70 秒还没结束就强制把遮罩切成失败态，保证「永远转不出来」不会发生。
  guard = setTimeout(() => {
    showProgressFailure('加载超过 70 秒仍未完成，可能是明细数据过大或服务器繁忙');
    if (msgEl) {
      msgEl.className = 'msg err';
      msgEl.textContent = '✗ 明细数据加载超时，请点遮罩里的「重新载入」重试';
    }
  }, 70000);
  try {
    // ① 快照快通道：先渲染本机上次结果，再条件校验（304 零传输直接完成）
    const snap = await snapGet('state');
    if (snap && snap.etag && snap.payload && snap.payload.ready) {
      setProgress(70, '快照已恢复，正在校验最新…');
      applyStatePayload(snap.payload, msgEl, doneNote, true);
      try {
        const vr = await apiCall('/api/state', {
          headers: { 'If-None-Match': snap.etag }, timeoutMs: 15000
        });
        if (vr.status === 304) {
          clearGuard(); setProgress(100, '完成'); setTimeout(hideProgress, 200);
          if (msgEl) {
            msgEl.className = 'msg'; msgEl.style.color = '#16a34a';
            msgEl.innerHTML = '✓ 已载入最新数据，共 ' +
              (((snap.payload.stats || {}).total) || 0) + ' 行';
          }
          loadState._inFlight = false;
          return;
        }
        if (vr.ok) {
          const v = await safeJson(vr);
          if (v.ok && v.d && v.d.ready) {
            clearGuard(); applyStatePayload(v.d, msgEl, doneNote, false);
            snapPut('state', { etag: vr.headers.get('ETag') || snap.etag,
                               payload: v.d, at: Date.now() });
            setProgress(100, '完成'); setTimeout(hideProgress, 200);
            loadState._inFlight = false;
            return;
          }
        }
      } catch (e) {
        // 校验失败时不重下 19MB：保留快照并明确告知「未校验到最新」，用户可手动重算
        console.warn('快照校验失败，沿用本机快照', e);
        clearGuard(); setProgress(100, '完成'); setTimeout(hideProgress, 200);
        if (msgEl) {
          msgEl.className = 'msg'; msgEl.style.color = '#b45309';
          msgEl.textContent = '✓ 当前显示本机快照；最新数据校验失败，请点「按当前数据源重算」';
        }
        loadState._inFlight = false;
        return;
      }
    }

    // ② 本机无快照：先试服务端共享快照（新浏览器 / 新同事首次打开也走快通道）
    try {
      const sr = await apiCall('/api/state-snap', { timeoutMs: 60000 });
      if (sr.ok) {
        const s = await safeJson(sr);
        if (s.ok && s.d && s.d.ready) {
          clearGuard();
          applyStatePayload(s.d, msgEl, doneNote, false);
          const et = sr.headers.get('ETag') || '';
          if (et) snapPut('state', { etag: et, payload: s.d, at: Date.now() });
          setProgress(100, '完成'); setTimeout(hideProgress, 200);
          loadState._inFlight = false;
          return;
        }
      }
    } catch (e) { console.warn('服务端共享快照不可用，回退完整取数', e); }

    // ③ 服务端快照也不可用：原完整链路
    const r = await apiCall('/api/state', { timeoutMs: 60000 });
    const { ok, d } = await safeJson(r);
    clearGuard();
    if (!ok || !d || !d.ready) {
      showProgressFailure((d && d.msg) || '服务器没有返回可用的看板数据');
      if (msgEl) {
        msgEl.className = 'msg err';
        msgEl.textContent = '✗ 数据载入失败，请重试或刷新页面';
      }
      showUploadPanel();
      loadState._inFlight = false;
      return;
    }
    setProgress(85, '渲染看板…');
    applyStatePayload(d, msgEl, doneNote, false);
    snapPut('state', { etag: r.headers.get('ETag') || '', payload: d, at: Date.now() });
    setProgress(100, '完成');
    setTimeout(hideProgress, 350);
    loadState._inFlight = false;
  } catch (err) {
    clearGuard();
    console.error('loadState', err);
    showProgressFailure('数据载入失败：' + ((err && err.message) || err));
    if (msgEl) {
      msgEl.className = 'msg err';
      msgEl.textContent = '✗ 数据载入失败：' + ((err && err.message) || err);
    }
    showUploadPanel();
    loadState._inFlight = false;
  }
}

/* ---------- 视图切换 ---------- */
// 2026-10-29 入口统一: 跳转【系统设置 → 数据源管理】上传数据源。
// 工作台嵌入时: 由父框架统一接管导航 —— 同步左侧高亮 + 用同一版本号改 iframe.src，
// 避免「左侧已高亮系统设置、右侧还是旧内容」的错位；独立访问时直接整页跳转。
// 父框架会回执 na-console-nav-ack；旧版外壳没有回执，2s 后由本页兜底跳转（同 URL，不会漏）。
function goConsoleUpload() {
  var v = window.ASSET_VER ? '&v=' + encodeURIComponent(window.ASSET_VER) : '';
  var url = '/na/?view=dm&embed=1' + v;
  if (window.parent && window.parent !== window) {
    try { window.parent.postMessage({ type: 'na-console-nav', view: 'dm' }, '*'); } catch (e) {}
    var timer = setTimeout(function(){ location.href = url; }, 2000);
    var onAck = function(ev){
      if (ev.data && ev.data.type === 'na-console-nav-ack') {
        clearTimeout(timer);
        window.removeEventListener('message', onAck);
      }
    };
    window.addEventListener('message', onAck);
  } else {
    location.href = '/na/?view=dm';
  }
}

function showUploadPanel() {
  $$('#dashboard').classList.add('hide');
  $$('#upload-zone').classList.remove('hide');
  $$('#btn-download').disabled = true;
  $$('#status-bar').textContent = '';
  renderRefInfo();
  renderRawInfo();
  renderPersistHint();
}

function renderPersistHint() {
  const el = $$('#persist-hint');
  if (!el) return;
  apiCall('/api/status')
    .then(safeJson)
    .then(({ ok, d: st }) => {
      if (!ok || !st) { el.textContent = '状态获取失败，请刷新页面。'; el.classList.remove('hide'); return; }
      if (st.ready) {
        const cloudWarning = st.shared_storage ? '' :
          '<span class="warn">共享云存储未启用：上传文件在服务重启后无法恢复。</span><br>';
        el.innerHTML = cloudWarning + `已有最近一次数据：<b>${escHtml(st.filename || '—')}</b>，生成于 ${escHtml(st.uploaded_at || '—')}，` +
          `共 ${st.stats && st.stats.total || 0} 行。新数据源请到【系统设置 → 数据源管理】上传，` +
          `同步到这里后点「按当前数据源重算」生效。` +
          `<a href="javascript:;" id="lnk-back">返回看板</a>`;
        const lk = $$('#lnk-back');
        if (lk) lk.onclick = () => {
          showProgress('正在载入看板…', false);
          setProgress(40, '读取已保存数据…');
          refreshStatus()
            .then(s => {
              if (s && s.ready) { loadState(el); }
              else {
                hideProgress();
                el.innerHTML = '暂无可载入的数据，请先上传原始报表。';
              }
            })
            .catch(err => {
              hideProgress();
              el.innerHTML = '载入失败：' + escHtml((err && err.message) || String(err));
            });
        };
        el.classList.remove('hide');
      } else {
        el.innerHTML = '暂无已保存数据。请先到【系统设置 → 数据源管理】上传数据源，再回到本页点「按当前数据源重算」。';
        el.classList.remove('hide');
      }
    })
    .catch(() => { el.textContent = '状态获取失败，请刷新页面。'; el.classList.remove('hide'); });
}

function renderDashboard(d) {
  $$('#upload-zone').classList.add('hide');
  $$('#dashboard').classList.remove('hide');
  $$('#btn-download').disabled = false;
  const blankPkg = (d.stats.pkg_dist && d.stats.pkg_dist['']) || 0;
  const asinHit = d.stats.asin_hit || 0;
  const origN = d.stats.original || d.stats.total;
  $$('#status-bar').textContent =
    `数据源：${d.filename || '—'} ｜ 生成于 ${d.uploaded_at || '—'} ｜ 平台信息 ${d.stats.total} 行` +
    `　｜　ASIN 命中 ${asinHit} / ${origN} 行（原始）` +
    (blankPkg ? `　｜　包裹类型留空 ${blankPkg} 行（重复维护组/规则未覆盖）` : '');

  // 转单表信息条
  const t = (STATS && STATS.transfer) || {};
  const lxs = (STATS && STATS.lingxing) || null;
  const wms = (STATS && STATS.walmart) || null;
  const adm = (STATS && STATS.admin) || null;
  const mp = (STATS && STATS.missing_platform) || {};
  const lxTxt = lxs ? `领星 <b>${escHtml(d.lx_filename || '—')}</b>（${lxs.matched || 0} 组可匹配` +
    (mp.lingxing ? `｜缺平台信息 ${mp.lingxing}` : '') + `）` : '领星 未使用';
  const wmTxt = wms ? `walmart <b>${escHtml(d.wm_filename || '—')}</b>（${wms.matched || 0} SKU 可匹配` +
    (mp.walmart ? `｜缺平台信息 ${mp.walmart}` : '') + `）` : 'walmart 未使用';
  const admTxt = adm && adm.used ? `管理员检查表 <b>${escHtml(d.admin_filename || '—')}</b>（品类覆盖 ${adm.covered || 0} 行）` : '管理员检查表 未使用';
  const temuParts = [];
  if (TEMU && TEMU.a) temuParts.push(`A=<b>${escHtml(TEMU.a.filename)}</b>（${(TEMU.a.summary && TEMU.a.summary.rows) || 0} 行）`);
  if (TEMU && TEMU.b) temuParts.push(`B=<b>${escHtml(TEMU.b.filename)}</b>（${(TEMU.b.summary && TEMU.b.summary.rows) || 0} 行）`);
  const temuTxt = temuParts.length ? `Temu 报表 ${temuParts.join(' ＋ ')}` : 'Temu 报表 未使用';
  const opsTxt = OPS ? `产品运营表 <b>${escHtml(OPS.filename || '—')}</b>` : '产品运营表 未使用';
  $$('#refbar-text').innerHTML =
    `转单表：<b>${escHtml(d.ref_filename || '—')}</b>（上传于 ${escHtml(d.ref_uploaded_at || '—')}）` +
    `　｜　转单行 ${t.total_rows || 0}　涉及 SKU ${t.sku_count || 0}　转单组 ${t.group_count || 0}` +
    `　｜　本次扩展 ${STATS.expanded_groups} 组 / +${STATS.expanded} 行<br>` +
    `数据源：${lxTxt}　｜　${wmTxt}　｜　${admTxt}　｜　${temuTxt}　｜　${opsTxt}`;
  $$('#btn-rebuild').disabled = !(d.ref_filename !== null);
  $$('#ref-stale').classList.toggle('hide', !REF_STALE);
  $$('#ds-stale').classList.toggle('hide',
    !(LX_STALE || WM_STALE || ADMIN_STALE || TEMU_STALE || OPS_STALE));

  renderCards();
  renderCharts();
  renderMissingPanel();
  buildFilters();
  initTable();
  updateAnomCount();
}

/* ---------- 卡片 ---------- */
function renderCards() {
  const s = STATS, pd = s.pkg_dist || {};
  const pend = ANOM_COUNTS.pending || 0;
  const cards = [
    { k: '总行数', v: s.total },
    { k: '原始行数', v: s.original },
    { k: '转单扩展行', v: '+' + s.expanded },
    { k: '转单组数', v: s.expanded_groups },
    { k: '单件', v: pd['单件'] || 0 },
    { k: '套件', v: pd['套件'] || 0 },
    { k: 'AB件', v: pd['AB件'] || 0 },
    { k: '套组', v: pd['套组'] || 0 },
    { k: '异常（待确认 ' + pend + '）', v: pd['异常'] || 0, anom: true },
  ];
  $$('#cards').innerHTML = cards.map(c =>
    `<div class="card ${c.anom ? 'anom' : ''}"><div class="k">${c.k}</div><div class="v">${c.v}</div></div>`
  ).join('');
}

/* ---------- 图表 ---------- */
function renderCharts() {
  const pd = STATS.pkg_dist || {};
  const order = ['单件', '套件', 'AB件', '套组', '异常'];
  const colorMap = { '单件': '#2f6fed', '套件': '#16a34a', 'AB件': '#d97706', '套组': '#8b5cf6', '异常': '#f59e0b' };
  const pieData = order.filter(t => pd[t]).map(t => ({ name: t, value: pd[t], itemStyle: { color: colorMap[t] } }));

  if (!PKG_CHART) PKG_CHART = echarts.init($$('#chart-pkg'));
  PKG_CHART.setOption({
    tooltip: { trigger: 'item', formatter: '{b}: {c} ({d}%)' },
    legend: { bottom: 0 },
    series: [{
      type: 'pie', radius: ['38%', '66%'], center: ['50%', '46%'],
      label: { formatter: '{b}\n{c}' }, data: pieData
    }]
  }, true);

  if (!FAHUO_CHART) FAHUO_CHART = echarts.init($$('#chart-fahuo'));
  const fd = STATS.fahuo_dist || {};
  FAHUO_CHART.setOption({
    tooltip: { trigger: 'axis' },
    grid: { left: 60, right: 20, top: 20, bottom: 30 },
    xAxis: { type: 'category', data: ['是（原始）', '否（转单扩展）'] },
    yAxis: { type: 'value' },
    series: [{
      type: 'bar', barWidth: '46%',
      data: [{ value: fd['是'] || 0, itemStyle: { color: '#16a34a' }, name: '是' },
             { value: fd['否'] || 0, itemStyle: { color: '#ef4444' }, name: '否' }],
      label: { show: true, position: 'top' }
    }]
  }, true);

  window.addEventListener('resize', () => { PKG_CHART && PKG_CHART.resize(); FAHUO_CHART && FAHUO_CHART.resize(); });
}

/* ---------- 缺失平台信息异常（独立面板） ---------- */
let MISSING_FILTERS = { sku: '', spu: '', source: '' };

function renderMissingPanel() {
  const rows = MISSING_ROWS || [];
  const mp = (STATS && STATS.missing_platform) || {};
  $$('#missing-count').textContent = `${mp.union || rows.length || 0} 条`;
  $$('#missing-panel').classList.toggle('hide', rows.length === 0);

  if (MISSING_TABLE) { MISSING_TABLE.destroy(); $('#tbl-missing').empty(); }

  MISSING_TABLE = $('#tbl-missing').DataTable({
    data: rows,
    columns: [
      { data: 'sku', title: 'SKU', render: v => escHtml(v || '') },
      { data: 'spu', title: 'SPU', render: v => escHtml(v || '') },
      { data: 'store', title: '店铺', render: v => escHtml(v || '') },
      { data: 'asin', title: 'ASIN', render: v => escHtml(v || '') },
      { data: 'listing', title: 'listing后台状态', render: v => escHtml(v || '') },
      { data: 'source', title: '来源', render: v => `<span class="source-tag source-${escAttr(v)}">${escHtml(v === 'lingxing' ? '领星' : 'walmart')}</span>` }
    ],
    scrollX: true,
    deferRender: true,
    pageLength: 25,
    lengthMenu: [10, 25, 50, 100, 200],
    order: [],
    language: {
      search: '表格内搜索：', lengthMenu: '每页 _MENU_ 条',
      info: '第 _START_–_END_ 条 / 共 _TOTAL_ 条',
      paginate: { first: '首页', last: '末页', next: '下页', previous: '上页' },
      zeroRecords: '无匹配记录'
    }
  });
}

function bindMissingPanel() {
  $$('#missing-sku').oninput = e => { MISSING_FILTERS.sku = e.target.value.trim().toLowerCase(); if (MISSING_TABLE) MISSING_TABLE.draw(); };
  $$('#missing-spu').oninput = e => { MISSING_FILTERS.spu = e.target.value.trim().toLowerCase(); if (MISSING_TABLE) MISSING_TABLE.draw(); };
  $$('#missing-source').onchange = e => { MISSING_FILTERS.source = e.target.value; if (MISSING_TABLE) MISSING_TABLE.draw(); };
  $$('#btn-missing-reset').onclick = () => {
    $$('#missing-sku').value = ''; $$('#missing-spu').value = ''; $$('#missing-source').value = '';
    MISSING_FILTERS = { sku: '', spu: '', source: '' };
    if (MISSING_TABLE) MISSING_TABLE.draw();
  };
  $$('#btn-missing-dl').onclick = () => { authedDownload('/api/missing_platform/download'); };
}

/* ---------- 筛选控件 ---------- */
// 服务端分页后，筛选选项由 /api/state 的 filter_options 预计算下发；
// 老快照没有该字段时回退本机 ROWS，保证升级过渡期不空。
function uniq(idx) {
  const name = HEADER[idx];
  if (FILTER_OPTIONS[name]) return FILTER_OPTIONS[name].slice();
  return [...new Set(ROWS.map(r => r[idx]))].filter(v => v !== '');
}

function buildFilters() {
  // 店铺
  const stores = uniq(COL['店铺']);
  $$('#f-store').innerHTML = stores.map(s =>
    `<span class="chip" data-v="${escAttr(s)}">${escHtml(s)}</span>`).join('');
  $$a('#f-store .chip').forEach(ch => ch.onclick = () => {
    const v = ch.dataset.v;
    if (F.stores.has(v)) { F.stores.delete(v); ch.classList.remove('on'); }
    else { F.stores.add(v); ch.classList.add('on'); }
    if (TABLE) TABLE.draw();
  });
  // 包裹类型
  const pkgs = ['单件', '套件', 'AB件', '套组', '异常'].filter(p => (STATS.pkg_dist || {})[p]);
  $$('#f-pkg').innerHTML = pkgs.map(p =>
    `<span class="chip" data-v="${p}">${p}</span>`).join('');
  $$a('#f-pkg .chip').forEach(ch => ch.onclick = () => {
    const v = ch.dataset.v;
    if (F.pkgs.has(v)) { F.pkgs.delete(v); ch.classList.remove('on'); }
    else { F.pkgs.add(v); ch.classList.add('on'); }
    if (TABLE) TABLE.draw();
  });
  // 运营（多选）
  const ops = uniq(COL['运营']);
  $$('#f-op').innerHTML = ops.map(s =>
    `<span class="chip" data-v="${escAttr(s)}">${escHtml(s)}</span>`).join('');
  $$a('#f-op .chip').forEach(ch => ch.onclick = () => {
    const v = ch.dataset.v;
    if (F.ops.has(v)) { F.ops.delete(v); ch.classList.remove('on'); }
    else { F.ops.add(v); ch.classList.add('on'); }
    if (TABLE) TABLE.draw();
  });
  // 运营组（多选）
  const opgroups = uniq(COL['运营组']);
  $$('#f-opgroup').innerHTML = opgroups.map(s =>
    `<span class="chip" data-v="${escAttr(s)}">${escHtml(s)}</span>`).join('');
  $$a('#f-opgroup .chip').forEach(ch => ch.onclick = () => {
    const v = ch.dataset.v;
    if (F.opgroups.has(v)) { F.opgroups.delete(v); ch.classList.remove('on'); }
    else { F.opgroups.add(v); ch.classList.add('on'); }
    if (TABLE) TABLE.draw();
  });
  // SPU / 唯一SKU 搜索式多选（取值上千上万，不能用 chip 平铺）
  F.spus.clear(); F.skus.clear();
  buildMultiSelect('#f-spu', uniq(COL['SPU']), F.spus);
  buildMultiSelect('#f-sku', uniq(COL['唯一SKU']), F.skus);
  // 是否重复维护 / 发货SKU 下拉
  fillSelect('#f-tag', uniq(COL['是否重复维护']));
  fillSelect('#f-fahuo', uniq(COL['发货SKU']));
  F.tag = ''; F.fahuo = ''; F.anom = '';
  $$('#f-tag').value = ''; $$('#f-fahuo').value = ''; $$('#f-anom').value = '';
  F.stores.clear(); F.pkgs.clear();
}

function fillSelect(sel, vals) {
  const el = $$(sel);
  el.innerHTML = '<option value="">全部</option>' +
    vals.map(v => `<option value="${escAttr(v)}">${escHtml(v)}</option>`).join('');
}

/* ---------- 搜索式多选下拉（SPU / 唯一SKU 取值上万，不能用 chip 平铺） ----------
   结构：.msel > .msel-box(已选标签 + 搜索框) + .msel-pop(选项面板，限渲染 MAX_OPT 条)
   行为：输入关键字实时过滤；勾选后存入 target Set；已选标签可点 × 移除；
        点面板外关闭；Escape 关闭；支持「全选当前筛选结果 / 清空」。 */
const MAX_OPT = 200;          // 面板最多渲染选项条数（防止上万节点卡死）
const MSEL_STATE = {};        // id -> { all:[全部取值], target:Set, box, pop, input, selWrap }

function buildMultiSelect(id, values, target) {
  const root = $$(id);
  if (!root) return;
  const all = values.slice().sort();
  root.innerHTML =
    `<div class="msel-box">
       <div class="msel-sel" id="${id.slice(1)}-sel"></div>
       <input type="text" class="msel-input" id="${id.slice(1)}-input"
              placeholder="${escAttr(all.length > MAX_OPT ? '输入关键字搜索…' : '搜索 / 选择…')}" autocomplete="off">
     </div>
     <div class="msel-pop hide" id="${id.slice(1)}-pop">
       <div class="msel-pop-hd">
         <span class="msel-cnt" id="${id.slice(1)}-cnt"></span>
         <span class="grow"></span>
         <button type="button" class="msel-mini" id="${id.slice(1)}-all">全选筛选结果</button>
         <button type="button" class="msel-mini" id="${id.slice(1)}-clear">清空</button>
       </div>
       <div class="msel-list" id="${id.slice(1)}-list"></div>
     </div>`;

  const st = {
    all, target,
    box: $$('.msel-box', root),
    selWrap: $$('.msel-sel', root),
    input: $$('.msel-input', root),
    pop: $$('.msel-pop', root),
    list: $$('.msel-list', root),
    cnt: $$('.msel-cnt', root)
  };
  MSEL_STATE[id] = st;

  const key = id.slice(1);
  $$('#' + key + '-input').addEventListener('focus', () => openMsel(st));
  $$('#' + key + '-input').addEventListener('input', () => { openMsel(st); renderMsel(st); });
  $$('#' + key + '-all').onclick = e => {
    e.stopPropagation();
    filterVals(st).forEach(v => st.target.add(v));
    renderMselSel(st); renderMsel(st);
    if (TABLE) TABLE.draw();
  };
  $$('#' + key + '-clear').onclick = e => {
    e.stopPropagation();
    st.target.clear();
    renderMselSel(st); renderMsel(st);
    if (TABLE) TABLE.draw();
  };
  // 点面板外关闭
  document.addEventListener('click', ev => {
    if (!root.contains(ev.target)) closeMsel(st);
  });

  renderMselSel(st);
  renderMsel(st);
}

function filterVals(st) {
  const kw = (st.input.value || '').trim().toLowerCase();
  if (!kw) return st.all;
  return st.all.filter(v => v.toLowerCase().includes(kw));
}

function openMsel(st) {
  st.pop.classList.remove('hide');
  st.box.classList.add('open');
}

function closeMsel(st) {
  st.pop.classList.add('hide');
  st.box.classList.remove('open');
  st.input.value = '';
  renderMsel(st);
}

/** 渲染已选标签区 */
function renderMselSel(st) {
  const arr = [...st.target];
  if (!arr.length) {
    st.selWrap.innerHTML = '<span class="msel-ph">未筛选</span>';
    return;
  }
  const MAX_SHOW = 12;
  const shown = arr.slice(0, MAX_SHOW);
  st.selWrap.innerHTML =
    shown.map(v => `<span class="msel-tag" data-v="${escAttr(v)}">${escHtml(v)}<b>×</b></span>`).join('') +
    (arr.length > MAX_SHOW ? `<span class="msel-tag more">+${arr.length - MAX_SHOW}</span>` : '');
  $$a('.msel-tag[data-v]', st.selWrap).forEach(t => {
    t.querySelector('b').onclick = ev => {
      ev.stopPropagation();
      st.target.delete(t.dataset.v);
      renderMselSel(st); renderMsel(st);
      if (TABLE) TABLE.draw();
    };
  });
}

/** 渲染下拉选项面板（限制 DOM 条数） */
function renderMsel(st) {
  const vals = filterVals(st);
  const shown = vals.slice(0, MAX_OPT);
  st.cnt.textContent = `匹配 ${vals.length} 项` +
    (vals.length > MAX_OPT ? `（显示前 ${MAX_OPT} 条，请输入更多关键字）` : '');
  st.list.innerHTML = shown.map(v => {
    const on = st.target.has(v);
    return `<div class="msel-opt${on ? ' on' : ''}" data-v="${escAttr(v)}">
              <span class="msel-cb">${on ? '✓' : ''}</span><span class="msel-ox">${escHtml(v)}</span>
            </div>`;
  }).join('') || '<div class="msel-empty">无匹配项</div>';
  $$a('.msel-opt', st.list).forEach(o => {
    o.onclick = ev => {
      ev.stopPropagation();
      const v = o.dataset.v;
      if (st.target.has(v)) st.target.delete(v); else st.target.add(v);
      renderMselSel(st); renderMsel(st);
      if (TABLE) TABLE.draw();
    };
  });
}

function resetFilters() {
  F.stores.clear(); F.pkgs.clear(); F.spus.clear(); F.skus.clear(); F.ops.clear(); F.opgroups.clear();
  F.tag = ''; F.fahuo = ''; F.anom = '';
  $$a('#f-store .chip').forEach(c => c.classList.remove('on'));
  $$a('#f-pkg .chip').forEach(c => c.classList.remove('on'));
  $$a('#f-op .chip').forEach(c => c.classList.remove('on'));
  $$a('#f-opgroup .chip').forEach(c => c.classList.remove('on'));
  $$('#f-tag').value = ''; $$('#f-fahuo').value = ''; $$('#f-anom').value = '';
  // 重建 SPU / 唯一SKU 多选（清空已选 + 复位搜索框）
  buildMultiSelect('#f-spu', uniq(COL['SPU']), F.spus);
  buildMultiSelect('#f-sku', uniq(COL['唯一SKU']), F.skus);
  if (TABLE) TABLE.draw();
}

/* ---------- 表格 ---------- */
function initTable() {
  if (TABLE) { TABLE.destroy(); $('#tbl').empty(); }

  const cols = HEADER.map((h, i) => {
    if (i === COL['异常确认状态']) return { data: i, title: h, render: renderAst };
    if (i === COL['异常确认备注']) return { data: i, title: h, render: renderAnot };
    if (i === COL['包裹类型']) return { data: i, title: h, render: v => v ? `<span class="tag t-${v}">${escHtml(v)}</span>` : '' };
    if (i === COL['是否重复维护']) {
      return {
        data: i, title: h,
        render: v => {
          if (!v) return '';
          const cls = v === '否' ? 't-normal' : (v === '非活动' ? 't-inactive' : 't-dup');
          return `<span class="tag ${cls}">${escHtml(v)}</span>`;
        }
      };
    }
    if (i === COL['发货SKU']) return { data: i, title: h, render: v => v === '是' ? '<span class="pill pill-y">是</span>' : '<span class="pill pill-n">否</span>' };
    return { data: i, title: h };
  });

  // 末尾隐藏列携带原始行号，异常确认按它定位（服务端分页后页内 index 不再等于全量 index）
  cols.push({ data: HEADER.length, visible: false, searchable: false, orderable: false });

  TABLE = $('#tbl').DataTable({
    columns: cols,
    serverSide: true,          // 筛选/排序/分页全部在服务端，浏览器只持有当前页
    processing: true,
    ajax: function (req, callback) {
      const body = {
        draw: req.draw, start: req.start, length: req.length,
        search: (req.search && req.search.value) || '',
        order: req.order || [],
        filters: {
          stores: Array.from(F.stores), pkgs: Array.from(F.pkgs),
          spus: Array.from(F.spus), skus: Array.from(F.skus),
          ops: Array.from(F.ops), opgroups: Array.from(F.opgroups),
          tag: F.tag, fahuo: F.fahuo, anom: F.anom
        }
      };
      apiCall('/api/state-page', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), timeoutMs: 30000
      }).then(safeJson).then(function (res) {
        callback(res.ok && res.d ? res.d
          : { draw: req.draw, recordsTotal: 0, recordsFiltered: 0, data: [] });
      }).catch(function () {
        callback({ draw: req.draw, recordsTotal: 0, recordsFiltered: 0, data: [] });
      });
    },
    scrollX: true,
    pageLength: 50,
    lengthMenu: [25, 50, 100, 200, 500],
    order: [],
    columnDefs: [
      { targets: [COL['内部 ID'], COL['德国生命周期状态'], COL['日本生命周期状态'], COL['英国生命周期状态'], COL['类型']], visible: false }
    ],
    language: {
      search: '全局搜索：', lengthMenu: '每页 _MENU_ 条',
      info: '第 _START_–_END_ 条 / 共 _TOTAL_ 条',
      paginate: { first: '首页', last: '末页', next: '下页', previous: '上页' },
      zeroRecords: '无匹配记录'
    },
    createdRow: function (row, data) {
      if (data[COL['包裹类型']] === '异常') row.classList.add('anom-row');
    }
  });

  // 异常确认状态（下拉）
  $('#tbl tbody').on('change', '.anom-select', function () {
    const row = TABLE.row($(this).closest('tr')).data();
    if (!row) return;
    saveAnomaly(row, this.value, row[COL['异常确认备注']]);
    if (F.anom) TABLE.draw();
  });
  // 异常确认备注（输入，防抖）
  $('#tbl tbody').on('input', '.anom-note', function () {
    const row = TABLE.row($(this).closest('tr')).data();
    if (!row) return;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => saveAnomaly(row, row[COL['异常确认状态']], this.value), 600);
  });
}

function rowIdKey(row) {
  // 与服务端 _row_id_key 保持一致的稳定主键：ID+库存SKU，保证同 ID 多行（同一 listing 拆出不同成员货品）能区分
  const idv = String(row[COL['ID']] ?? '').trim();
  const mem = String(row[COL['库存SKU']] ?? '').trim();
  if (idv) return mem ? `${idv}｜${mem}` : `${idv}｜（无成员）`;
  const sku = String(row[COL['上架SKU']] ?? '').trim();
  return `${sku}|${mem}`;
}

function renderAst(data, type, row) {
  if (type !== 'display') return data;
  if (row[COL['包裹类型']] !== '异常') return '';
  const sel = ['待确认', '已确认'].map(o =>
    `<option value="${o}" ${o === data ? 'selected' : ''}>${o}</option>`).join('');
  return `<select class="anom-select">${sel}</select>`;
}
function renderAnot(data, type, row) {
  if (type !== 'display') return data;
  if (row[COL['包裹类型']] !== '异常') return '';
  return `<input class="anom-note" type="text" value="${escAttr(data || '')}" placeholder="核查结论">`;
}

function saveAnomaly(row, status, note) {
  if (!row) return;
  const idKey = rowIdKey(row);
  const cur = ANNOTS[idKey] || {};
  const version = cur.version;   // 本次提交的冲突检测版本（undefined = 强制写）
  apiCall('/api/anomaly', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id_key: idKey, status: status, note: note, version: version })
  })
  .then(safeJson)
  .then(({ ok, d }) => {
    if (ok && d && d.ok) {
      // 记录服务端返回的新版本号，供下次冲突检测
      const prevStatus = (ANNOTS[idKey] || {}).status;
      ANNOTS[idKey] = { status: status, note: note, version: d.version };
      if (prevStatus !== status) {
        if (prevStatus === '待确认') ANOM_COUNTS.pending = Math.max(0, ANOM_COUNTS.pending - 1);
        if (status === '待确认') ANOM_COUNTS.pending++;
        updateAnomCount();
      }
      return;
    }
    // 409 或其他失败：他人已改，提示刷新
    if (d && d.conflict) {
      alert('⚠️ ' + (d.msg || '该行已被他人修改，请刷新后再改。'));
    } else {
      console.warn('saveAnomaly 失败', d);
    }
  })
  .catch(() => {});
}

function updateAnomCount() {
  const all = ANOM_COUNTS.all || 0;
  const pend = ANOM_COUNTS.pending || 0;
  $$('#anom-count').textContent = all ? `异常共 ${all} 条：待确认 ${pend} / 已确认 ${all - pend}` : '';
}
