/* ============================================================
 * alloc_app.js —— 「调拨凑车」工作台编排 / 渲染 / 导出 / 埋点
 * 依赖: window.AllocAdapter(alloc_adapter.js), window.LoadCalcEngine(loadcalc_engine.js),
 *       window.XLSX(static/libs/xlsx.full.min.js), window.ASSET_VER(index.html 注入)
 * API: GET /alloc/api/bootstrap, GET /alloc/api/transfer-groups, POST /alloc/api/snapshot
 * 口径一律经 AllocAdapter；本文件不改任何业务判定。
 * 模块仅管理员使用（后端已守卫，前端不做 sub 分支）；embed 模式不渲染旧侧栏。
 * ============================================================ */
(function () {
  'use strict';
  var A = window.AllocAdapter;
  var LS_KEY = 'alloc_state_v1';
  var VER = window.ASSET_VER || '';
  var qv = VER ? ('?v=' + encodeURIComponent(VER)) : '';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  function n(v, d) { var x = Number(v); return isFinite(x) ? x : (typeof d === 'number' ? d : 0); }
  function r2(x) { return Math.round(n(x) * 100) / 100; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }

  var TRUCKS = {
    '53尺干柜': { L: 630, W: 102, H: 110 },
    '48尺干柜': { L: 576, W: 102, H: 110 },
    '40尺高柜': { L: 474, W: 102, H: 106 },
    '53尺高柜': { L: 630, W: 102, H: 126 }
  };

  // ---------- 本地状态 ----------
  function defaultState() {
    return {
      params: { truck_preset: '53尺干柜', inner_length_in: 630, inner_width_in: 102, inner_height_in: 110, payload_limit_lb: 42000, prefer_fill_truck: true },
      manual: {},       // sku -> { final_qty, irregular_short_in, irregular_long_in }
      decisions: {},    // truck_no -> { anomalyConfirmed, anomalyNote, exitChoice, exitNote }
      bootstrapAt: null
    };
  }
  var state = loadState();
  function loadState() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (!raw) return defaultState();
      var s = JSON.parse(raw), d = defaultState();
      return {
        params: Object.assign(d.params, s.params || {}),
        manual: s.manual || {}, decisions: s.decisions || {}, bootstrapAt: s.bootstrapAt || null
      };
    } catch (e) { return defaultState(); }
  }
  function saveState() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state)); return true; }
    catch (e) { toast('本次数据未能保存，导出后请留存文件', 'warn'); return false; }
  }

  var runtime = { bootstrap: null, transferGroups: [], result: null, engine: null, worker: null, computing: false,
                  special: null, specialMap: {},
                  board: null,   // { model, draft, dirty, mode } 看板模型 + 可编辑草稿
                  measure: null, // { file, report, est, at, batch } 线下账面体积测算结果（不改方案）
                  validationErrors: null };

  // ---------- 埋点 ----------
  function emit(name, props) {
    try {
      var evt = Object.assign({ event: name, ts: new Date().toISOString(), view: 'alloc', asset_ver: VER }, props || {});
      (window.__allocEvents = window.__allocEvents || []).push(evt);
      if (window.console && console.debug) console.debug('[alloc-track]', evt);
    } catch (e) {}
  }

  // ---------- 提示 ----------
  function toast(msg, kind) {
    var el = $('#allocToast'); if (!el) return;
    el.textContent = msg; el.className = 'alloc-toast show ' + (kind || '');
    clearTimeout(el._t); el._t = setTimeout(function () { el.className = 'alloc-toast'; }, 3200);
  }

  // ---------- API ----------
  function api(path) {
    return fetch(path, { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) {
        if (r.status === 403 || r.status === 401) throw new Error('无权限或登录已过期');
        if (!r.ok) throw new Error('接口错误 ' + r.status);
        return r.json();
      })
      .then(function (j) {
        if (j && j.code !== undefined && j.code !== 0 && j.code !== 200) throw new Error(j.message || '接口返回失败');
        return (j && j.data !== undefined) ? j.data : j;
      });
  }
  function apiPost(path, body) {
    return fetch(path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) {
          var err = new Error((j && j.msg) || ('接口错误 ' + r.status));
          err.code = (j && j.code) || r.status; err.body = j; throw err;
        }
        return j;
      });
    });
  }

  // ---------- bootstrap 数据归一化（兼容多种后端结构）----------
  // 后端联调：既支持顶层 data[slot]，也支持 data.sources[slot].data / .rows
  function sourceObj(data, key) {
    var v = data[key];
    if (v !== undefined && v !== null) return v;
    if (data.sources && data.sources[key] !== undefined) return data.sources[key];
    return null;
  }
  function rowsOf(v) {
    if (Array.isArray(v)) return v;
    if (v && Array.isArray(v.rows)) return v.rows;
    if (v && Array.isArray(v.data)) return v.data;
    return null;
  }
  function pickRows(data, names) {
    for (var i = 0; i < names.length; i++) {
      var arr = rowsOf(sourceObj(data, names[i]));
      if (arr) return arr;
    }
    return [];
  }
  function sourceStatus(data, key, names) {
    var candidates = names.concat([key]);
    for (var i = 0; i < candidates.length; i++) {
      var v = sourceObj(data, candidates[i]);
      if (v && typeof v === 'object') {
        var rows = rowsOf(v);
        return { ready: !!(v.ready !== undefined ? v.ready : (rows ? rows.length : (v.count !== undefined ? n(v.count) > 0 : false))),
          count: n(v.count !== undefined ? v.count : (rows ? rows.length : 0)),
          updated_at: v.updated_at || '', diag: v.diag || '', error: v.error || '' };
      }
    }
    var arr = pickRows(data, names);
    return { ready: arr.length > 0, count: arr.length, updated_at: '' };
  }

  function init() {
    runtime.engine = window.LoadCalcEngine;
    if (!runtime.engine) { $('#allocBody').innerHTML = '<div class="err">装箱引擎加载失败，请强制刷新（Ctrl+F5）后重试。</div>'; return; }
    tryInitWorker();
    wireParams();
    bindActions();
    emit('transfer_view_open');
    loadBootstrap();
  }

  function tryInitWorker() {
    try {
      runtime.worker = new Worker('/static/loadcalc_worker.js' + qv);
      runtime.worker.onerror = function () { /* 主路径用主线程引擎，Worker 仅事后校验，失败不影响计算 */ };
    } catch (e) { runtime.worker = null; }
  }

  function loadBootstrap(isRefresh) {
    setProgress('正在加载数据源状态…', 8);
    Promise.all([api('/alloc/api/bootstrap?limit=50000'), api('/alloc/api/transfer-groups').catch(function () { return []; })])
      .then(function (r) {
        var b = r[0] || {};
        var tg = r[1];
        if (tg && !Array.isArray(tg) && tg.groups) tg = tg.groups;
        if (tg && tg.data) tg = tg.data;
        runtime.bootstrap = b;
        runtime.transferGroups = Array.isArray(tg) ? tg : [];
        runtime.demand = pickRows(b, ['demand', 'alloc_demand', 'demand_rows']);
        runtime.stock = pickRows(b, ['stock', 'alloc_stock', 'stock_rows']);
        runtime.dims = pickRows(b, ['dims', 'dimensions', 'alloc_dims', 'dims_rows']);
        runtime.special = b.special || { ok: true, items: [], count: 0, cleared: false };
        runtime.specialMap = A.buildSpecialMap(runtime.special.items);
        // 刷新后旧结果失效：清掉内存结果并禁用导出，避免拿旧数据误导出/误核对。
        if (isRefresh) {
          runtime.result = null;
          runtime.board = null;
          if ($('#btnExport')) $('#btnExport').disabled = true;
          if ($('#resultHead')) $('#resultHead').hidden = true;
          if ($('#resultTabs')) $('#resultTabs').hidden = true;
          if ($('#allocValidation')) $('#allocValidation').hidden = true;
          clearImportReport();
          clearMeasureReport();
        }
        state.bootstrapAt = b.calc_at || b.bootstrap_at || new Date().toISOString();
        saveState();
        renderSources(b);
        renderSpecial();
        applyManualToDim();
        renderReady();
        $('#allocLoading').hidden = true;
        $('#allocMain').hidden = false;
        emit('transfer_ds_ready', {
          demand: runtime.demand.length, stock: runtime.stock.length,
          dims: runtime.dims.length, groups: runtime.transferGroups.length
        });
        if (isRefresh) {
          toast('数据源已刷新：需求 ' + runtime.demand.length + ' / 库存 ' + runtime.stock.length +
            ' / 尺寸 ' + runtime.dims.length + ' 行，可重新计算', 'ok');
        }
      })
      .catch(function (e) {
        $('#allocLoading').hidden = true;
        $('#allocErr').hidden = false;
        $('#allocErrMsg').textContent = '网络开小差，请重试：' + e.message;
      });
  }

  // 2026-12-17: 数据源卡片 → 系统设置里的真实 source id（用于定位高亮）
  var SRC_ID = { demand: 'alloc_demand', stock: 'inventory', dims: 'sku_dims' };
  // 「去上传」：不整页跳出工作台；通知父框架切到系统设置(dm)并携带要定位的卡片 id。
  // 独立访问（无父框架，如直接开 /alloc/）时回退到独立系统设置页（不带 embed=1，避免藏侧栏）。
  function gotoSource(key) {
    var sid = SRC_ID[key] || '';
    var inFrame = !!(window.parent && window.parent !== window);
    var acked = false;
    if (inFrame) {
      try {
        window.parent.postMessage({ type: 'na-console-nav', view: 'dm', focusSource: sid }, '*');
        var onAck = function (ev) {
          if (ev.data && ev.data.type === 'na-console-nav-ack' && ev.data.view === 'dm') {
            acked = true;
            window.removeEventListener('message', onAck);
          }
        };
        window.addEventListener('message', onAck);
        setTimeout(function () {
          if (!acked) { window.removeEventListener('message', onAck); location.href = '/na/?view=dm&focus=' + encodeURIComponent(sid); }
        }, 2000);   // 旧版外壳兜底
      } catch (e) {
        location.href = '/na/?view=dm&focus=' + encodeURIComponent(sid);
      }
    } else {
      location.href = '/na/?view=dm&focus=' + encodeURIComponent(sid);
    }
  }

  function renderSources(b) {
    var data = (b && b.data) || b || {};
    var defs = [
      { k: 'demand', label: '需调拨需求', names: ['demand', 'alloc_demand', 'demand_rows'] },
      { k: 'stock', label: '海外仓库存', names: ['stock', 'alloc_stock', 'stock_rows'] },
      { k: 'dims', label: '产品尺寸', names: ['dims', 'dimensions', 'alloc_dims', 'dims_rows'] }
    ];
    var html = '';
    defs.forEach(function (d) {
      var s = sourceStatus(data, d.k, d.names);
      var zeroHint = (s.diag || s.error) ? ' · ' + esc(s.diag || s.error) : '';
      var detail = s.ready
        ? ('已就绪 · ' + s.count + ' 行' + (s.updated_at ? ' · ' + esc(s.updated_at) : '') + (s.count === 0 ? zeroHint : ''))
        : ('未就绪/0 行' + zeroHint);
      html += '<div class="src ' + (s.ready ? 'ok' : 'missing') + '"><span class="src-ico">' + (s.ready ? '✔' : '✘') + '</span>' +
        '<div><b>' + d.label + '</b><div class="sub">' + detail + '</div></div>' +
        (s.ready ? '' : '<a class="link" href="javascript:;" onclick="gotoSource(\'' + d.k + '\')">去上传</a>') + '</div>';
    });
    $('#allocSources').innerHTML = html;
  }

  // ---------- 特殊需求指定仓（服务端共享，可编辑） ----------
  function splitWarehouses(text) {
    return String(text == null ? '' : text).split(/[,，、;；\/|｜\s]+/)
      .map(function (x) { return x.trim(); }).filter(function (x) { return !!x; });
  }
  // 特殊清单核对：把「指定仓写错 / 指定仓没库存 / 货其实在别的仓」直接标出来，
  // 避免算完只看到一句「特殊需求指定仓无库存」不知道原因。
  function renderSpecialDiag(items) {
    var el = $('#specialDiag'); if (!el) return;
    if (!items || !items.length) { el.innerHTML = ''; el.hidden = true; return; }
    var sb = {}, whSet = {};
    (runtime.stock || []).forEach(function (s) {
      var sku = String(s.sku || ''); if (!sku) return;
      var o = { wh: String(s.warehouse_code || ''), qty: n(s.available_qty) };
      (sb[sku] = sb[sku] || []).push(o);
      if (o.wh) whSet[A.whKey(o.wh)] = 1;
    });
    var lines = [];
    items.forEach(function (it) {
      var sku = String(it.sku || '').trim(); if (!sku) return;
      var whs = (it.warehouses || []).filter(function (w) { return String(w || '').trim(); });
      if (!whs.length) return;
      var offers = sb[sku] || [];
      var unknown = whs.filter(function (w) { return !whSet[A.whKey(w)]; });
      var dist = offers.filter(function (o) { return o.qty > 0; })
        .sort(function (a, b) { return b.qty - a.qty; });
      var allowKeys = {}; whs.forEach(function (w) { allowKeys[A.whKey(w)] = 1; });
      var hit = offers.filter(function (o) { return allowKeys[A.whKey(o.wh)] && o.qty > 0; });
      var msgs = [];
      if (!offers.length) msgs.push('库存表里没有这个 SKU 的记录');
      if (unknown.length) msgs.push('指定仓「' + unknown.join('、') + '」不在库存表仓库列表中（可能写错）');
      if (offers.length && !hit.length) {
        msgs.push('指定仓当前没有该 SKU 库存' + (dist.length
          ? '；该 SKU 实际有库存的仓：' + dist.map(function (o) { return o.wh + ' ' + o.qty + '件'; }).join('、')
          : '（库存清单里该 SKU 无可调拨库存，已排除平台仓）'));
      } else if (hit.length && hit.every(function (o) { return o.qty <= 5; })) {
        msgs.push('指定仓库存 ≤5 件（硬底线内，无法调拨）；该SKU库存分布：' +
          dist.map(function (o) { return o.wh + ' ' + o.qty + '件'; }).join('、'));
      }
      if (msgs.length) lines.push('<div>• <b>' + esc(sku) + '</b>：' + esc(msgs.join('；')) + '</div>');
    });
    if (!lines.length) {
      el.className = 'sp-diag ok';
      el.innerHTML = '✔ 特殊需求清单已逐条核对：SKU 在指定仓均有可调拨库存。';
      el.hidden = false; return;
    }
    el.className = 'sp-diag';
    el.innerHTML = '<b>特殊需求清单核对（按当前库存数据）：</b>' + lines.join('');
    el.hidden = false;
  }
  function renderSpecial() {
    var sp = runtime.special || { items: [], count: 0 };
    var items = Array.isArray(sp.items) ? sp.items : [];
    if (sp.cleared) { var panel = $('#specialPanel'); if (panel) panel.open = true; }
    var countEl = $('#specialCount'); if (countEl) countEl.textContent = items.length;
    var meta = $('#specialMeta');
    if (meta) {
      var sigName = String(sp.demand_sig || '').split('|')[0] || '—';
      meta.textContent = sp.updated_at
        ? ('已保存 ' + sp.updated_at + ' · 需求表版本 ' + sigName)
        : '清单为空 · 保存后所有管理员共享';
    }
    var cleared = $('#specialCleared');
    if (cleared) {
      cleared.hidden = !sp.cleared;
      if (sp.cleared) cleared.textContent = '需求表已更新（' + (sp.clear_reason || '') + '），特殊需求清单已自动清空，请重新维护特殊品。';
    }
    // 仓库候选（来自当前库存表的仓库编码），减少手输写错
    var whs = {};
    (runtime.stock || []).forEach(function (s) { if (s.warehouse_code) whs[String(s.warehouse_code)] = 1; });
    var whList = Object.keys(whs).sort();
    var dl = '<datalist id="allocWhList">' + whList.map(function (w) { return '<option value="' + esc(w) + '">'; }).join('') + '</datalist>';
    var host = $('#specialHost'); if (!host) return;
    if (!items.length) {
      host.innerHTML = dl + '<div class="special-empty">清单为空；若有特殊品，点「+ 新增一行」维护 SKU 与指定仓。</div>';
      renderSpecialDiag(items);
      return;
    }
    host.innerHTML = dl + '<table class="special-table"><thead><tr>' +
      '<th class="col-sku">SKU</th><th class="col-wh">指定出货仓（多个用逗号分隔，可从下拉选）</th><th class="col-act">操作</th>' +
      '</tr></thead><tbody>' + items.map(function (it, i) {
        return '<tr data-row="' + i + '">' +
          '<td><input type="text" class="sp-sku" value="' + esc(it.sku) + '" placeholder="SKU"></td>' +
          '<td><input type="text" class="sp-wh" list="allocWhList" value="' + esc((it.warehouses || []).join('，')) + '" placeholder="如 KH-HOU-LC05，KH-LA-JD05"></td>' +
          '<td><button type="button" class="btn sm ghost" data-act="sp-del" data-row="' + i + '">删除</button></td></tr>';
      }).join('') + '</tbody></table>';
    $$('[data-act="sp-del"]', host).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var i = Number(btn.getAttribute('data-row'));
        var cur = (runtime.special && runtime.special.items) || [];
        cur.splice(i, 1);
        renderSpecial();
        toast('已删除该行，点「保存清单」后生效', 'warn');
      });
    });
    renderSpecialDiag(items);
  }
  function saveSpecial() {
    var host = $('#specialHost'); if (!host) return;
    var items = [];
    $$('tbody tr', host).forEach(function (tr) {
      var skuEl = $('.sp-sku', tr), whEl = $('.sp-wh', tr);
      if (!skuEl || !whEl) return;
      var sku = skuEl.value.trim(), whs = splitWarehouses(whEl.value);
      if (!sku && !whs.length) return;
      items.push({ sku: sku, warehouses: whs });
    });
    if (items.some(function (x) { return !x.sku; })) { toast('存在 SKU 为空的行，请补全后再保存', 'warn'); return; }
    if (items.some(function (x) { return !x.warehouses.length; })) { toast('存在未填指定仓的行，请补全后再保存', 'warn'); return; }
    apiPost('/alloc/api/special-demand', { items: items }).then(function (j) {
      if (!j || j.ok === false) throw new Error((j && j.msg) || '保存失败');
      runtime.special = {
        ok: true, items: j.items || [], count: j.count || 0,
        demand_sig: j.demand_sig || '', cleared: false,
        clear_reason: '', updated_at: j.updated_at || ''
      };
      runtime.specialMap = A.buildSpecialMap(runtime.special.items);
      renderSpecial();
      emit('transfer_special_save', { sku_count: runtime.special.items.length });
      toast('特殊需求清单已保存（服务端共享）', 'ok');
    }).catch(function (e) {
      if (e && e.code === 409) {
        toast(e.message || '需求表已更新，请刷新后重新维护', 'warn');
        loadBootstrap();
      } else {
        toast('保存失败：' + ((e && e.message) || e), 'err');
      }
    });
  }

  function renderReady() {
    var ok = runtime.demand.length && runtime.stock.length && runtime.dims.length;
    $('#btnCalc').disabled = !ok;
    $('#readyHint').textContent = ok
      ? '三表就绪：需求 ' + runtime.demand.length + ' 行 / 库存 ' + runtime.stock.length + ' 行 / 尺寸 ' + runtime.dims.length + ' 行'
      : '三项数据源需全部就绪才能计算（缺项已标红）';
    $('#readyHint').className = 'ready-hint ' + (ok ? 'ok' : 'warn');
  }

  // ---------- 参数区 ----------
  function wireParams() {
    var sel = $('#preset');
    Object.keys(TRUCKS).forEach(function (k) {
      var o = document.createElement('option'); o.value = k; o.textContent = k; sel.appendChild(o);
    });
    var custom = document.createElement('option'); custom.value = '自定义'; custom.textContent = '自定义'; sel.appendChild(custom);
    sel.value = state.params.truck_preset || '53尺干柜';
    $('#pL').value = state.params.inner_length_in;
    $('#pW').value = state.params.inner_width_in;
    $('#pH').value = state.params.inner_height_in;
    sel.addEventListener('change', function () {
      state.params.truck_preset = sel.value;
      if (TRUCKS[sel.value]) {
        state.params.inner_length_in = TRUCKS[sel.value].L;
        state.params.inner_width_in = TRUCKS[sel.value].W;
        state.params.inner_height_in = TRUCKS[sel.value].H;
        $('#pL').value = state.params.inner_length_in; $('#pW').value = state.params.inner_width_in; $('#pH').value = state.params.inner_height_in;
      }
      onParamChange();
    });
    ['#pL', '#pW', '#pH'].forEach(function (id) {
      $(id).addEventListener('input', function () {
        state.params.truck_preset = '自定义'; sel.value = '自定义';
        state.params.inner_length_in = n($('#pL').value); state.params.inner_width_in = n($('#pW').value); state.params.inner_height_in = n($('#pH').value);
        onParamChange();
      });
    });
    var pf = $('#preferFill');
    if (pf) {
      pf.checked = state.params.prefer_fill_truck !== false;
      pf.addEventListener('change', function () {
        state.params.prefer_fill_truck = !!pf.checked;
        onParamChange();
      });
    }
  }
  function onParamChange() {
    saveState();
    emit('transfer_param_change', { preset: state.params.truck_preset, L: state.params.inner_length_in, W: state.params.inner_width_in, H: state.params.inner_height_in, preferFill: state.params.prefer_fill_truck !== false });
    $('#presetLabel').textContent = state.params.truck_preset === '自定义' ? '自定义（内尺寸仅用于 3D 越界校验）' : (state.params.truck_preset + ' · 内尺寸仅用于 3D 越界校验');
  }
  function truckOpt() {
    return { L: n(state.params.inner_length_in, 630), W: n(state.params.inner_width_in, 102), H: n(state.params.inner_height_in, 110), mode: 'up' };
  }

  // ---------- 人工修改回填到尺寸表 ----------
  function applyManualToDim() {
    (runtime.dims || []).forEach(function (d) {
      var m = state.manual[d.sku]; if (!m) return;
      if (m.irregular_short_in !== undefined) d.irregular_short_in = m.irregular_short_in;
      if (m.irregular_long_in !== undefined) d.irregular_long_in = m.irregular_long_in;
    });
  }
  function applyManualToDemand() {
    return (runtime.demand || []).map(function (d) {
      var m = state.manual[d.sku] || {};
      var o = Object.assign({}, d);
      if (m.final_qty !== undefined) o.demand_qty = Math.max(0, Math.floor(n(m.final_qty, n(d.demand_qty))));
      if (m.irregular_short_in !== undefined) o.irregular_short_in = m.irregular_short_in;
      if (m.irregular_long_in !== undefined) o.irregular_long_in = m.irregular_long_in;
      return o;
    });
  }

  // ---------- 进度 ----------
  function setProgress(text, pct) {
    var bar = $('#pgBar'), t = $('#pgText');
    if (bar) bar.style.width = (pct || 0) + '%';
    if (t && text) t.textContent = text;
  }

  // ---------- 计算编排 ----------
  function decorateDemand(specialMap) {
    return applyManualToDemand().map(function (d) {
      var ws = specialMap[d.sku] || [];
      return Object.assign({}, d, { special_warehouses: ws, special_restricted: ws.length > 0 });
    });
  }

  function compute() {
    if (runtime.computing) return;
    runtime.computing = true; $('#btnCalc').disabled = true;
    clearImportReport();
    clearMeasureReport();
    var specialMap = runtime.specialMap || A.buildSpecialMap((runtime.special && runtime.special.items) || []);
    emit('transfer_calc_click', { demand: runtime.demand.length, stock: runtime.stock.length,
      dims: runtime.dims.length, special_sku: Object.keys(specialMap).length,
      preferFill: state.params.prefer_fill_truck !== false });
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();

    Promise.resolve().then(function () {
      setProgress('正在校验数据…', 12);
      setupValidationHidden();
      var demand = decorateDemand(specialMap);
      var val = A.validateData(demand, runtime.stock, runtime.dims);
      if (!val.valid) { runtime.validationErrors = val.errors; throw new Error('VALIDATION'); }

      setProgress('正在按凑车优先选仓…', 28);
      var stockBySku = A.buildStockBySku(runtime.stock);
      var dimBySku = A.buildDimBySku(runtime.dims);
      var preferFill = state.params.prefer_fill_truck !== false;
      var lines = A.selectWarehouse(demand, stockBySku, specialMap, dimBySku, { preferFill: preferFill });
      return finishPlan(demand, lines, stockBySku, dimBySku, specialMap, { mode: 'auto' });
    }).then(function (res) {
      afterCompute(res, t0, 'auto');
    }).catch(function (e) {
      computeFailed(e);
    });
  }

  // 公共收尾：选仓 lines（自动或看板人工）→ 转单归并 → 拆车/尾车合并 → 缺口/剩余/看板模型
  function finishPlan(demand, lines, stockBySku, dimBySku, specialMap, meta) {
    setProgress('正在按转单组归并…', 44);
    var idx = A.buildTransferIndex(runtime.transferGroups);
    var byWh = A.mergeForTruck(lines, idx, dimBySku);

    setProgress('正在按仓凑车并做 3D 实装测算…', 62);
    var opt = truckOpt();
    var allCars = [], splitResults = [];
    Object.keys(byWh).forEach(function (wh) {
      if (wh === '__NOWH__') return;
      var sr = A.splitOverTruck(byWh[wh], opt, {
        engine: runtime.engine, warehouse_code: wh, truckPrefix: wh, maxIter: 2000
      });
      splitResults.push(Object.assign({ warehouse_code: wh }, sr));
      var merged = A.tailCarMerge(sr.cars, {
        engine: runtime.engine, opt: opt, warehouse_code: wh,
        emit: emit, maxIter: 2000
      });
      merged.cars.forEach(function (c) {
        var labels = c.labels || A.labelForCar(c.bookVol, c.placedVol);
        c.labels = labels;
        c.volume_anomaly_flag = labels.volume_anomaly_flag;
        c.truck_meets_min_cbm = labels.truck_meets_min_cbm;
        c.exits = labels.exits; c.needsTwoStepNotes = labels.needsTwoStepNotes;
        c.mergeTried = c.mergeTried || merged.mergeTried;
      });
      allCars = allCars.concat(merged.cars);
    });

    setProgress('正在汇总缺口与异常…', 84);
    var gaps = A.collectGaps(demand, lines, splitResults, stockBySku, specialMap);
    var summary = A.summary(demand, allCars, gaps);
    // 调拨后剩余库存快照: 按(SKU,仓)汇总所有车调拨量后扣减, 含未装车SKU; 只算不写回数据源
    var remaining = A.computeRemainingStock(runtime.stock, allCars, demand);
    var batch = 'DB-' + ymd() + '-' + hhmm();
    // 调拨看板模型 + 初始草稿（行=需求SKU，列=涉及仓库）
    var model = A.buildBoardModel(demand, lines, runtime.stock, specialMap, dimBySku);
    var draft = A.boardDraftFromLines(model, lines);
    var mode = (meta && meta.mode) || 'auto';
    var draftSnap = JSON.parse(JSON.stringify(draft));
    runtime.board = { model: model, draft: JSON.parse(JSON.stringify(draft)), dirty: false, mode: mode };

    var res = {
      batch_id: batch, demand: demand, lines: lines, cars: allCars,
      gaps: gaps, summary: summary, params: JSON.parse(JSON.stringify(state.params)),
      opt: opt, calc_at: new Date().toISOString(), dimBySku: dimBySku,
      splitResults: splitResults, remaining: remaining,
      special: runtime.special, specialMap: specialMap, stockBySku: stockBySku,
      board: { model: model, draft: draftSnap },
      plan_mode: mode
    };
    return res;
  }

  function afterCompute(res, t0, mode) {
    setProgress('计算完成', 100);
    runtime.result = res;
    renderResult(res);
    var dt = ((window.performance && performance.now) ? performance.now() : Date.now()) - t0;
    emit('transfer_calc_success', { cars: res.summary.carCount, gaps: res.summary.gapItems, ms: Math.round(dt), mode: mode });
    runtime.computing = false; $('#btnCalc').disabled = false;
    postSnapshot(res);
    verifyWithWorker(res);
  }

  function computeFailed(e) {
    runtime.computing = false; $('#btnCalc').disabled = false;
    setProgress('', 0);
    if (e && e.message === 'VALIDATION') {
      $('#allocValidation').hidden = false;
      $('#allocValidationList').innerHTML = '<li>' + (runtime.validationErrors || []).map(esc).join('</li><li>') + '</li>';
      toast('数据校验未通过，请修正后重试', 'warn');
    } else {
      toast('计算失败：' + (e && e.message ? e.message : e), 'err');
    }
    emit('transfer_calc_fail', { reason: (e && e.message) || String(e) });
  }
  function setupValidationHidden() { var el = $('#allocValidation'); if (el) el.hidden = true; }

  // 「按看板重算凑车」：把看板草稿当作分配方案（不再自动选仓），重跑归并/拆车/3D/缺口/导出
  // 2026-12-17: 支持「还没点过计算、直接导入线下凑车表」——无 runtime.result 时现建 demand/stockBySku。
  function recomputeFromBoard() { runBoardRecompute({ fromImport: false }); }
  function runBoardRecompute(opt) {
    if (runtime.computing) return;
    var res = runtime.result, b = runtime.board;
    if (!b) { toast('请先点「开始凑车计算」或导入线下凑车表', 'warn'); return; }
    var sm = A.boardSummary(b.model, b.draft);
    if (sm.totals.lockedCells > 0) {
      toast('有不可调拨的仓被填了数量（特殊需求指定仓之外 / 无库存仓），请改回 0', 'warn'); return;
    }
    if (sm.totals.overStockCells > 0) {
      toast('有 ' + sm.totals.overStockCells + ' 格超过可调拨库存（原始库存−硬底5），请先修正标红格', 'warn'); return;
    }
    if (sm.totals.excess > 0) {
      toast('提示：合计超出需求 ' + sm.totals.excess + ' 件（已标红，仍按看板数量重算）', 'warn');
    }
    runtime.computing = true; $('#btnCalc').disabled = true;
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    var specialMap = (res && res.specialMap) || runtime.specialMap || {};
    var demand = (res && res.demand) || decorateDemand(specialMap);
    var stockBySku = (res && res.stockBySku) || A.buildStockBySku(runtime.stock);
    var dimBySku = (res && res.dimBySku) || A.buildDimBySku(runtime.dims);
    var lines = A.boardToLines(demand, b.model, b.draft);
    setProgress('正在按看板分配重算凑车…', 30);
    setupValidationHidden();
    Promise.resolve().then(function () {
      if (!res) {
        var val = A.validateData(demand, runtime.stock, runtime.dims);
        if (!val.valid) { runtime.validationErrors = val.errors; throw new Error('VALIDATION'); }
      }
      return finishPlan(demand, lines, stockBySku, dimBySku, specialMap, { mode: 'manual' });
    }).then(function (out) {
      afterCompute(out, t0, 'manual');
      var fromImport = !!(opt && opt.fromImport);
      emit(fromImport ? 'transfer_import_recompute' : 'transfer_board_recompute',
        { cars: out.summary.carCount, rows: out.board.model.rows.length });
      toast(fromImport ? '已导入线下凑车表并按导入数量重算凑车' : '已按看板数量重算凑车', 'ok');
    }).catch(function (e) {
      computeFailed(e);
    });
  }

  // ---------- 线下凑车表导入 / 账面体积测算（两个入口，2026-12-17）----------
  // 入口1 = 按当前逻辑：导入线下凑车表 → 写看板草稿 → 自动按看板重算凑车（3D/转单/缺口/导出）
  // 入口2 = 只测算账面体积：同一份线下表 → 按仓按账面体积模拟装车（≤88拆车/75门槛）出报告+可导出，不改当前方案
  function clearImportReport() {
    var el = $('#importReport'); if (el) { el.hidden = true; el.innerHTML = ''; }
  }
  function clearMeasureReport() {
    runtime.measure = null;
    var el = $('#measureReport'); if (el) { el.hidden = true; el.innerHTML = ''; }
  }
  function decodeCsvText(buf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
    catch (e) {
      try { return new TextDecoder('gbk').decode(buf); } catch (e2) { return new TextDecoder('utf-8').decode(buf); }
    }
  }
  function sheetRowsFromBuffer(buf, filename) {
    if (!window.XLSX) throw new Error('导入组件未就绪，请刷新后重试');
    var data;
    if (/\.csv$/i.test(filename || '')) data = XLSX.read(decodeCsvText(buf), { type: 'string' });
    else data = XLSX.read(new Uint8Array(buf), { type: 'array' });
    var first = data.SheetNames && data.SheetNames[0];
    if (!first) throw new Error('文件里没有工作表');
    return XLSX.utils.sheet_to_json(data.Sheets[first], { header: 1, raw: true, defval: '' });
  }
  function onImportFileChosen(file, mode) {
    if (!file) return;
    if (runtime.computing) { toast('正在计算中，请稍后再导入', 'warn'); return; }
    if (!runtime.demand || !runtime.stock || !runtime.dims || !runtime.demand.length) {
      toast('数据源尚未就绪，请等三张表加载完成', 'warn'); return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      var rows;
      try { rows = sheetRowsFromBuffer(reader.result, file.name); }
      catch (e) { toast('读取文件失败：' + (e && e.message ? e.message : e), 'err'); return; }
      if (mode === 'measure') applyOfflineMeasure(rows, file.name);
      else applyOfflineImport(rows, file.name);
    };
    reader.onerror = function () { toast('文件读取失败，请重试', 'err'); };
    reader.readAsArrayBuffer(file);
  }
  // 校验数据并取公共上下文；不通过返回 null（错误列表已展示在页面）
  function importCtxOk() {
    var specialMap = runtime.specialMap || A.buildSpecialMap((runtime.special && runtime.special.items) || []);
    var demand = decorateDemand(specialMap);
    var dimBySku = A.buildDimBySku(runtime.dims);
    setupValidationHidden();
    var val = A.validateData(demand, runtime.stock, runtime.dims);
    if (!val.valid) {
      runtime.validationErrors = val.errors;
      $('#allocValidation').hidden = false;
      $('#allocValidationList').innerHTML = '<li>' + val.errors.map(esc).join('</li><li>') + '</li>';
      return null;
    }
    return { specialMap: specialMap, demand: demand, dimBySku: dimBySku };
  }
  function applyOfflineImport(rows, filename) {
    var ctx = importCtxOk();
    if (!ctx) { toast('数据校验未通过，无法导入凑车表（请先修正数据源/尺寸）', 'warn'); return; }
    var specialMap = ctx.specialMap, demand = ctx.demand, dimBySku = ctx.dimBySku;
    var model = (runtime.board && runtime.board.model) || A.buildBoardModel(demand, [], runtime.stock, specialMap, dimBySku);
    var parsed = A.parseOfflineBoardRows(rows, model);
    var rep = parsed.report;
    if (!rep.dataRows) { toast('文件里没读到数据行（请确认第1列是 SKU，表头写仓库名或每行写「仓库+调拨数量」）', 'warn'); return; }
    if (!rep.cells) {
      showImportReport(rep, { file: filename, sum: A.boardSummary(model, parsed.draft), applied: false });
      toast('导入未写入任何格子：请看导入报告里的忽略原因', 'warn');
      return;
    }
    runtime.board = { model: model, draft: parsed.draft, dirty: true, mode: 'manual' };
    var sum = A.boardSummary(model, parsed.draft);
    showImportReport(rep, { file: filename, sum: sum, applied: true });
    emit('transfer_import_board', { rows: rep.dataRows, matched: rep.matchedRows, cells: rep.cells,
      unknown_sku: rep.unknownSkus.length, unknown_wh: rep.unknownWarehouses.length,
      no_stock: rep.noStockCells.length, locked: rep.lockedCells.length, over_stock: rep.overStockCells.length });
    if (sum.totals.overStockCells > 0) {
      revealBoardAfterImport();
      toast('已导入 ' + rep.cells + ' 格，但有 ' + sum.totals.overStockCells + ' 格超过可调拨库存（已标红），修正后再点「按看板重算凑车」', 'warn');
      return;
    }
    runBoardRecompute({ fromImport: true });
  }
  // 无结果（未点过计算）时也要能把看板露出来，便于修正标红格
  function revealBoardAfterImport() {
    var head = $('#resultHead'), tabs = $('#resultTabs');
    if (head && head.hidden) {
      head.hidden = false;
      var con = $('#conclusion');
      if (con) con.innerHTML = '<span class="tag tag-yellow">已导入线下凑车表（尚未重算）</span> 有格子超过可调拨库存，已标红 → 修正后点「按看板重算凑车」';
    }
    if (tabs) tabs.hidden = false;
    switchTab('board');
    renderBoard(runtime.result || {});
  }

  // 入口2：只测算线下凑车车辆账面体积（m³）——不改看板/方案，不做3D
  // 2026-12-18 口径：测算覆盖整张线下表（含不在需求表的 SKU），单件体积取「SKU尺寸信息」、
  // 每仓库存取「库存清单」；导入入口仍只用需求 SKU 的看板，口径不变。
  function normSku(s) { return String(s == null ? '' : s).replace(/[\s\u3000\u00a0]+/g, '').toUpperCase(); }
  function collectOfflineSkus(rows) {
    var out = [], seen = {};
    (rows || []).forEach(function (arr) {
      if (!Array.isArray(arr)) return;
      var s = String(arr[0] == null ? '' : arr[0]).trim();
      if (!s || /^(sku|sku名称|货号|货品|货品名称|商品|商品名称|产品|产品名称|品名|合计|小计|总计|total)$/i.test(s)) return;
      var k = normSku(s);
      if (!k || seen[k]) return;
      seen[k] = 1; out.push(s);
    });
    return out;
  }
  function buildMeasureModel(ctx, offSkus) {
    // 规范拼写：需求表优先、其次线下表、最后库存表；避免大小写/空格差异导致漏配体积或库存
    var canon = {};
    ctx.demand.forEach(function (d) { var k = normSku(d.sku); if (k && !canon[k]) canon[k] = String(d.sku); });
    offSkus.forEach(function (s) { var k = normSku(s); if (k && !canon[k]) canon[k] = s; });
    var stock = (runtime.stock || []).map(function (s) {
      var k = normSku(s.sku), sku = canon[k] || String(s.sku || '');
      if (k && !canon[k]) canon[k] = sku;
      return Object.assign({}, s, { sku: sku });
    });
    var dimAll = {};
    Object.keys(ctx.dimBySku).forEach(function (k) {
      var nk = normSku(k), d = ctx.dimBySku[k];
      dimAll[k] = d; if (nk) dimAll[nk] = d;
      if (canon[nk]) dimAll[canon[nk]] = d;
    });
    var demandKeys = {};
    ctx.demand.forEach(function (d) { demandKeys[normSku(d.sku)] = 1; });
    var extra = offSkus.filter(function (s) { return !demandKeys[normSku(s)]; });
    var demandAll = ctx.demand.concat(extra.map(function (s) {
      return { sku: canon[normSku(s)] || s, demand_qty: 0 };
    }));
    return {
      model: A.buildBoardModel(demandAll, [], stock, ctx.specialMap, dimAll),
      scope: { total: offSkus.length, demand: offSkus.length - extra.length, extra: extra.length }
    };
  }
  function applyOfflineMeasure(rows, filename) {
    var ctx = importCtxOk();
    if (!ctx) { toast('数据校验未通过，无法测算（请先修正数据源/尺寸）', 'warn'); return; }
    var built = buildMeasureModel(ctx, collectOfflineSkus(rows));
    var model = built.model;
    var parsed = A.parseOfflineBoardRows(rows, model, { skipOverDemand: true });
    var rep = parsed.report;
    if (!rep.dataRows) { toast('文件里没读到数据行（请确认第1列是 SKU，表头写仓库名或每行写「仓库+调拨数量」）', 'warn'); return; }
    var est = A.estimateOfflineBookCars(parsed.draft, model);
    runtime.measure = {
      file: filename, report: rep, est: est, at: new Date().toISOString(),
      batch: 'MZ-' + ymd() + '-' + hhmm(), skuScope: built.scope
    };
    showMeasureReport();
    emit('transfer_measure_board', {
      rows: rep.dataRows, matched: rep.matchedRows, cells: rep.cells, qty: est.summary.qty,
      volume: est.summary.volume, trucks: est.summary.truckCount, sku_total: built.scope.total,
      sku_extra: built.scope.extra
    });
    if (!est.cars.length) toast('没有可测算的有效格：请看测算报告里的忽略原因', 'warn');
    else toast('已按账面体积测算：' + est.summary.truckCount + ' 车 / 共 ' + est.summary.volume + ' m³（未改动当前看板与方案）', 'ok');
  }
  function showMeasureReport() {
    var host = $('#measureReport'); if (!host) return;
    var m = runtime.measure;
    if (!m) { host.hidden = true; host.innerHTML = ''; return; }
    var est = m.est, s = est.summary, rep = m.report;
    var html = '<div class="ir-hd"><b>线下凑车账面体积测算（只测算·不改方案）</b> <span class="sub">' + esc(m.file || '') + '</span>' +
      '<span style="margin-left:auto;display:flex;gap:6px">' +
      '<button type="button" class="btn sm" id="btnMeasureExport">导出测算表</button>' +
      '<button type="button" class="btn sm ghost" id="btnMeasureClose">清空测算</button></span></div>';
    var sc = m.skuScope;
    html += '<div class="ir-line">读取数据行 <b>' + rep.dataRows + '</b> 行 · ' + (sc
      ? '线下表 SKU <b>' + sc.total + '</b> 个（需求 SKU <b>' + sc.demand + '</b> · 额外 SKU <b>' + sc.extra + '</b>，全部纳入测算）'
      : '命中需求 SKU <b>' + rep.matchedRows + '</b> 个') +
      ' · 有效格 <b>' + rep.cells + '</b> 格 · 调拨总件数 <b>' + s.qty +
      '</b> 件 · 总账面体积 <b class="good">' + s.volume + '</b> m³ · 合计 <b>' + s.truckCount +
      '</b> 车（达标≥75方 <b class="good">' + s.reachedTrucks + '</b> 车 · 不足 <b class="warn-t">' + s.underMinTrucks + '</b> 车）</div>';
    html += importLayoutNote(rep);
    html += importWarnListHtml(rep);
    if (!est.cars.length) {
      html += '<div class="ir-note">没有可测算的有效格（全部被忽略）——请检查上面的忽略原因；线下表支持两种格式：①宽表（第1列 SKU，表头每仓写仓库名、数量写在同列或相邻「调拨数量」列）；②行式（每行「仓库 + 调拨数量」成对列）。</div>';
      host.innerHTML = html; host.hidden = false; bindMeasureReportEvents(); return;
    }
    html += '<table class="mini-table"><thead><tr><th>出货仓</th><th>调拨件数</th><th>账面体积m³</th><th>车数</th>' +
      '<th>达标车数(≥75)</th><th>不足车数</th><th>各车账面体积m³</th></tr></thead><tbody>' +
      est.warehouses.map(function (w) {
        return '<tr><td>' + esc(w.warehouse_code) + (w.name ? ' <span class="sub">' + esc(w.name) + '</span>' : '') + '</td>' +
          '<td>' + w.qty + '</td><td><b>' + w.volume + '</b></td><td>' + w.truckCount + '</td>' +
          '<td class="good">' + w.reachedTrucks + '</td><td class="' + (w.underMinTrucks ? 'warn-t' : '') + '">' + w.underMinTrucks + '</td>' +
          '<td>' + w.cars.map(function (c) { return c.book_vol + (c.meets_min ? '' : '(不足)'); }).join(' / ') + '</td></tr>';
      }).join('') +
      '<tr><td><b>合计</b></td><td><b>' + s.qty + '</b></td><td><b>' + s.volume + '</b></td><td><b>' + s.truckCount +
      '</b></td><td class="good"><b>' + s.reachedTrucks + '</b></td><td class="' + (s.underMinTrucks ? 'warn-t' : '') + '"><b>' + s.underMinTrucks +
      '</b></td><td>' + s.warehouseCount + ' 个仓</td></tr></tbody></table>';
    html += '<details class="measure-cars"><summary>按车明细（' + est.cars.length + ' 车）· 展开看每车账面体积与 SKU 件数</summary>' +
      '<table class="mini-table"><thead><tr><th>出货仓</th><th>车号</th><th>账面体积m³</th><th>装载率%(÷90)</th><th>是否达标75方</th><th>货品（SKU×件数）</th></tr></thead><tbody>' +
      est.cars.map(function (c) {
        var items = c.items.map(function (it) { return esc(it.sku) + '×' + it.qty; }).join('、');
        return '<tr><td>' + esc(c.warehouse_code) + '</td><td>' + esc(c.car_no) + '</td><td><b>' + c.book_vol + '</b></td>' +
          '<td>' + c.load_rate_pct + '%</td><td class="' + (c.meets_min ? 'good' : 'warn-t') + '">' + (c.meets_min ? '达标' : '不足') + '</td>' +
          '<td>' + items + '</td></tr>';
      }).join('') + '</tbody></table></details>';
    if (est.zeroVolSkus && est.zeroVolSkus.length) {
      html += '<div class="ir-line"><span class="bad">单件体积缺失（已跳过）</span>：' + esc(est.zeroVolSkus.join('、')) + '</div>';
    }
    html += '<div class="ir-note">口径：每车账面体积 = Σ(调拨数量 × 单件体积)；按仓独立装车、每车 ≤88 m³（整件装不下拆同仓下一车）、' +
      '装载率 = 账面 ÷ 90、≥75 m³ 达标；只看账面体积，不做 3D 实装校验，<b>不改动当前看板/凑车方案</b>。' +
      (sc ? '<b>测算覆盖整张线下表</b>（额外 SKU 的单件体积取「SKU尺寸信息」、每仓库存取「库存清单」）；' : '') +
      '要按这张表正式凑车请用「导入线下凑车表」（只写需求 SKU 的看板）。</div>';
    host.innerHTML = html;
    host.hidden = false;
    bindMeasureReportEvents();
  }
  function bindMeasureReportEvents() {
    var ex = $('#btnMeasureExport'); if (ex) ex.addEventListener('click', exportMeasureXlsx);
    var cl = $('#btnMeasureClose'); if (cl) cl.addEventListener('click', clearMeasureReport);
  }
  // 导出测算表：测算汇总 / 按仓汇总 / 按车明细 / 忽略项（有忽略才出）
  function exportMeasureXlsx() {
    var m = runtime.measure;
    if (!m || !window.XLSX) { toast('导出组件未就绪，请刷新后重试', 'err'); return; }
    try {
      var est = m.est, s = est.summary, rep = m.report, c = A.ALLOC_CONST, sc = m.skuScope;
      var wb = XLSX.utils.book_new();
      var sumAoa = [
        ['线下凑车账面体积测算', ''],
        ['文件', m.file || ''],
        ['测算时间', m.at || ''],
        ['读取数据行', rep.dataRows]
      ];
      if (sc) sumAoa = sumAoa.concat([
        ['线下表 SKU 数(全部纳入测算)', sc.total],
        ['其中需求 SKU', sc.demand],
        ['其中额外 SKU(尺寸表取体积)', sc.extra]
      ]);
      else sumAoa.push(['命中需求 SKU', rep.matchedRows]);
      sumAoa = sumAoa.concat([
        ['有效格数', rep.cells],
        ['调拨总件数', s.qty],
        ['总账面体积m³', s.volume],
        ['合计车数', s.truckCount],
        ['达标车数(≥75m³)', s.reachedTrucks],
        ['不足车数(<75m³)', s.underMinTrucks],
        ['涉及仓库数', s.warehouseCount],
        ['口径', '每车账面体积=Σ(调拨数量×单件体积)；按仓独立装车、每车≤' + c.MAX_PACK_M3 + 'm³（整件装不下拆同仓下一车）；装载率=账面÷' + c.NOMINAL_M3 + '；≥' + c.MIN_BOOK_M3 + 'm³达标；不做3D实装、不改动当前看板与方案' + (sc ? '；测算覆盖整张线下表，额外SKU单件体积取SKU尺寸信息' : '')]
      ]);
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sumAoa), '测算汇总');
      var whAoa = [['出货仓', '仓库名称', '调拨件数', '账面体积m³', '车数', '达标车数(≥75)', '不足车数', '各车账面体积m³']];
      est.warehouses.forEach(function (w) {
        whAoa.push([w.warehouse_code, w.name || '', w.qty, w.volume, w.truckCount, w.reachedTrucks, w.underMinTrucks,
          w.cars.map(function (x) { return x.book_vol + (x.meets_min ? '' : '(不足)'); }).join(' / ')]);
      });
      whAoa.push(['合计', '', s.qty, s.volume, s.truckCount, s.reachedTrucks, s.underMinTrucks, '']);
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(whAoa), '按仓汇总');
      var carRows = [];
      est.cars.forEach(function (car) {
        car.items.forEach(function (it) {
          carRows.push({
            '出货仓': car.warehouse_code, '车号': car.car_no, '车辆账面体积m³': car.book_vol,
            '装载率%(÷90)': car.load_rate_pct, '是否达标75方': car.meets_min ? '达标' : '不足',
            'SKU': it.sku, '调拨数量': it.qty, '单件体积m³': r2(n(it.unit_volume_m3)), '行账面体积m³': r2(n(it.vol))
          });
        });
      });
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(carRows, {
        header: ['出货仓', '车号', '车辆账面体积m³', '装载率%(÷90)', '是否达标75方', 'SKU', '调拨数量', '单件体积m³', '行账面体积m³']
      }), '按车明细');
      var ign = [];
      function pushIgn(type, sku, wh, val, why) {
        ign.push({ '类型': type, 'SKU': sku || '', '仓库': wh || '', '数量/上限': val == null ? '' : val, '说明': why });
      }
      (rep.unknownSkus || []).forEach(function (x) { pushIgn('不存在的SKU', x, '', '', '不在需求表，已忽略'); });
      (rep.unknownWarehouses || []).forEach(function (x) { pushIgn('无法识别的仓库', '', x, '', '仓库编码/名称匹配不到，已忽略'); });
      (rep.noStockCells || []).forEach(function (x) { pushIgn('无库存仓', x.sku, x.wh, x.qty, '该SKU在该仓无库存，已忽略'); });
      (rep.lockedCells || []).forEach(function (x) { pushIgn('特殊指定仓之外', x.sku, x.wh, x.qty, '只能从特殊需求指定仓调拨，已忽略'); });
      (rep.invalidCells || []).forEach(function (x) { pushIgn('异常格', x.sku, x.wh, x.raw, x.why); });
      (rep.overStockCells || []).forEach(function (x) { pushIgn('超可调拨库存(测算仍计入)', x.sku, x.wh, x.qty + '/' + x.hard, '超过 原始库存−硬底5；本次测算按填写数量计入'); });
      (rep.overDemandSkus || []).forEach(function (x) { pushIgn('合计超需求(测算仍计入)', x.sku, '', '需' + x.demand + '/调' + x.alloc, '超出 ' + x.excess + ' 件；本次测算按填写数量计入'); });
      if (ign.length) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(ign), '忽略项');
      var fn = '线下凑车账面体积测算_' + (m.batch || ymd()) + '.xlsx';
      XLSX.writeFile(wb, fn, { cellStyles: true });
      emit('transfer_measure_export', { rows: rep.dataRows, cells: rep.cells, qty: s.qty, volume: s.volume, trucks: s.truckCount });
      toast('已导出：' + fn, 'ok');
    } catch (e) {
      toast('导出失败，请重试：' + (e && e.message ? e.message : e), 'err');
    }
  }
  // 导入/测算共用的忽略项提示（大白话列出被忽略的格与原因）
  function importLayoutNote(rep) {
    if (!rep) return '';
    return rep.layout === 'header'
      ? '<div class="ir-line">识别格式：<b>宽表</b> · 表头仓库列 <b>' + (rep.warehouseCols || 0) +
        '</b> 个（仓库名写在表头，数量写在同列或其「调拨数量」列）</div>'
      : '<div class="ir-line">识别格式：<b>行式</b> · 每行「仓库 + 调拨数量」成对列</div>';
  }
  function importWarnListHtml(rep) {
    var warns = [];
    if (rep.unknownSkus.length) warns.push('不在需求表的 SKU（已忽略）<b>' + rep.unknownSkus.length + '</b> 个：' + esc(rep.unknownSkus.slice(0, 8).join('、')) + (rep.unknownSkus.length > 8 ? ' …' : ''));
    if (rep.unknownWarehouses.length) {
      var known = (rep.knownWarehouses || []).slice(0, 12).join('、');
      warns.push('无法识别的仓库名（已忽略）<b>' + rep.unknownWarehouses.length + '</b> 个：' + esc(rep.unknownWarehouses.slice(0, 8).join('、')) + (rep.unknownWarehouses.length > 8 ? ' …' : '') +
        (known ? '<br><span class="sub">当前可用仓库编码：' + esc(known) + ((rep.knownWarehouses || []).length > 12 ? ' …' : '') + '</span>' : ''));
    }
    if (rep.noStockCells.length) warns.push('该 SKU 在该仓无库存（已忽略）<b>' + rep.noStockCells.length + '</b> 格：' + esc(rep.noStockCells.slice(0, 6).map(function (x) { return x.sku + '@' + x.wh + '×' + x.qty; }).join('；')) + (rep.noStockCells.length > 6 ? ' …' : ''));
    if (rep.lockedCells.length) warns.push('特殊需求指定仓之外（已忽略，不自动换仓）<b>' + rep.lockedCells.length + '</b> 格：' + esc(rep.lockedCells.slice(0, 6).map(function (x) { return x.sku + '@' + x.wh + '×' + x.qty; }).join('；')) + (rep.lockedCells.length > 6 ? ' …' : ''));
    if (rep.invalidCells.length) warns.push('数量/仓库填写异常（已忽略）<b>' + rep.invalidCells.length + '</b> 格：' + esc(rep.invalidCells.slice(0, 5).map(function (x) { return x.sku + (x.wh ? '@' + x.wh : '') + '（' + x.raw + '，' + x.why + '）'; }).join('；')));
    if (rep.overStockCells.length) warns.push('<span class="bad">超过可调拨库存（数量保留并标红；测算按填写数量计入，导入重算前须修正）<b>' + rep.overStockCells.length + '</b> 格：' + esc(rep.overStockCells.slice(0, 6).map(function (x) { return x.sku + '@' + x.wh + ' 填' + x.qty + '/上限' + x.hard; }).join('；')) + (rep.overStockCells.length > 6 ? ' …' : '') + '</span>');
    if (rep.overDemandSkus.length) warns.push('<span class="warn-t">合计超需求（标红，允许继续）<b>' + rep.overDemandSkus.length + '</b> 个 SKU：' + esc(rep.overDemandSkus.slice(0, 6).map(function (x) { return x.sku + ' 需' + x.demand + ' 调' + x.alloc; }).join('；')) + (rep.overDemandSkus.length > 6 ? ' …' : '') + '</span>');
    return warns.length ? '<ul class="ir-list">' + warns.map(function (w) { return '<li>' + w + '</li>'; }).join('') + '</ul>' : '';
  }
  function showImportReport(rep, ctx) {
    var host = $('#importReport'); if (!host) return;
    var sum = ctx.sum || { totals: {} };
    var html = '<div class="ir-hd"><b>导入线下凑车表</b> <span class="sub">' + esc(ctx.file || '') + '</span>' +
      '<button type="button" class="btn sm ghost" id="btnImportClose" style="margin-left:auto">收起</button></div>';
    html += '<div class="ir-line">读取数据行 <b>' + rep.dataRows + '</b> 行 · 命中需求 SKU <b>' + rep.matchedRows +
      '</b> 个 · 写入看板草稿 <b class="' + (ctx.applied ? 'good' : 'bad') + '">' + rep.cells + '</b> 格' +
      ' · 忽略 0 数量 ' + rep.zeroIgnored + ' 格' + (rep.duplicateCells ? ' · 重复格累加 ' + rep.duplicateCells + ' 格' : '') + '</div>';
    html += importLayoutNote(rep);
    html += importWarnListHtml(rep);
    if (ctx.applied) html += '<div class="ir-note">' + ((sum.totals && sum.totals.overStockCells > 0)
      ? '看板已填好但未重算（有标红格）。修正后点看板上的「按看板重算凑车」。'
      : '已自动按导入数量重算凑车（看板/车次/缺口/导出已刷新）。') + '</div>';
    host.innerHTML = html;
    host.hidden = false;
    var close = $('#btnImportClose'); if (close) close.addEventListener('click', function () { host.hidden = true; });
  }

  // Worker 事后校验：用权威引擎再解一次每车，核对越界/重叠（不阻断主结果）
  function verifyWithWorker(res) {
    if (!runtime.worker) return;
    res.cars.forEach(function (c) {
      var items = (c.lines || []).filter(function (l) { return A.utils.qtyOf(l) > 0; }).map(function (l) {
        return {
          sku: l.sku, l: n(l.d), w: n(l.w), h: n(l.h),
          weightLb: n(l.unit_gross_weight_lb),
          irregularShort: n(l.irregular_short_in), irregularLong: n(l.irregular_long_in),
          qty: A.utils.qtyOf(l)
        };
      });
      runtime.worker.postMessage({
        type: 'solve', items: items,
        truck: { innerLengthIn: res.opt.L, innerWidthIn: res.opt.W, innerHeightIn: res.opt.H, payloadLimitLb: A.ALLOC_CONST.PAYLOAD_LB },
        engineUrl: '/static/loadcalc_engine.js' + qv,
        carNo: c.truck_no
      });
    });
    runtime.worker.onmessage = function (ev) {
      var d = ev.data || {};
      if (d.type !== 'solveResult') return;
      var car = (res.cars || []).filter(function (c) { return c.truck_no === d.carNo; })[0];
      if (!car) return;
      car.workerVerify = d.ok ? { oob: (d.verify.outOfBounds || []).length, ov: (d.verify.overlaps || []).length } : { error: d.error };
      var badge = $('[data-verify="' + CSS.escape(car.truck_no) + '"]');
      if (badge) badge.textContent = d.ok
        ? ('越界 ' + (d.verify.outOfBounds || []).length + ' · 重叠 ' + (d.verify.overlaps || []).length)
        : ('校验失败：' + d.error);
    };
  }

  // ---------- 结果渲染 ----------
  function switchTab(t) {
    $$('.tab-btn').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === t); });
    var panes = { board: '#pane-board', cars: '#pane-cars', gaps: '#pane-gaps', params: '#pane-params' };
    Object.keys(panes).forEach(function (k) { var el = $(panes[k]); if (el) el.hidden = (k !== t); });
  }

  function renderResult(res) {
    $('#allocValidation').hidden = true;
    $('#resultHead').hidden = false;
    $('#resultTabs').hidden = false;
    $('#btnExport').disabled = false;
    var s = res.summary;
    $('#conclusion').innerHTML =
      (res.plan_mode === 'manual' ? '<span class="tag tag-yellow">当前方案：看板人工调整后重算</span> ' : '<span class="tag tag-green">当前方案：自动选仓</span> ') +
      '共需 <b>' + s.demandQty + '</b> 件 · 共 <b>' + s.carCount + '</b> 车 · 账面达标 <b class="good">' + s.bookReachedCars + '</b> 车 · ' +
      '未满足 <b class="bad">' + s.gapItems + '</b> 个 SKU · 装不下 <b class="bad">' + s.unplacedItems + '</b> 项 · ' +
      '动用安全库存 <b class="warn-t">' + s.safetyUsedRows + '</b> 行 · ' +
      '特殊需求 <b>' + (s.specialRestrictedRows || 0) + '</b> SKU';

    // 按仓折叠
    var byWh = {};
    res.cars.forEach(function (c) { (byWh[c.warehouse_code || '未分仓'] = byWh[c.warehouse_code || '未分仓'] || []).push(c); });
    var html = '';
    Object.keys(byWh).forEach(function (wh, wi) {
      html += '<details class="wh-fold" ' + (wi === 0 ? 'open' : '') + '><summary>' + esc(wh) + ' · ' + byWh[wh].length + ' 车</summary><div class="car-list">';
      byWh[wh].forEach(function (c) { html += carCard(c); });
      html += '</div></details>';
    });
    if (!res.cars.length) html = '<div class="empty">暂无可装车需求（全部需求为缺口或未装车，详见「调拨看板 / 缺口与异常」页签）</div>';
    $('#carHost').innerHTML = html;

    bindCarActions(res);
    renderBoard(res);
    renderGaps(res);
    renderParamsSnapshot(res);
    // 默认停在「调拨看板」：一眼看清 SKU×仓库 调拨量/剩余/缺口
    switchTab('board');
  }

  function carCard(c) {
    var L = c.labels || A.labelForCar(c.bookVol, c.placedVol);
    var d = state.decisions[c.truck_no] || {};
    var primary = L.primaryLabel;
    var labelsHtml = '';
    if (primary) labelsHtml += '<span class="tag ' + (primary.color === 'red' ? 'tag-red' : 'tag-yellow') + '">' + esc(primary.text) + '</span>';
    (L.secondaryLabels || []).forEach(function (x) { labelsHtml += '<span class="tag ' + (x.color === 'red' ? 'tag-red' : 'tag-yellow') + '">' + esc(x.text) + '</span>'; });
    var groupInfo = c.lines[0] ? ('转单组 ' + (c.lines[0].transfer_group_id || '—') + ' · 主SKU ' + (c.lines[0].master_sku || c.lines[0].sku) + (c.lines[0].master_derived ? '（派生·待确认）' : '')) : '';
    var rem = runtime.result && runtime.result.remaining;
    var rowsHtml = (c.lines || []).map(function (l) {
      var volSrc = l.stock_sku || l.sku;
      var srcTip = (volSrc && volSrc !== l.sku) ? ' title="体积取自库存SKU ' + esc(volSrc) + '"' : '';
      var whRem = A.lookupWhRemaining(rem, volSrc, l.warehouse_code);
      var skuRem = A.lookupSkuRemaining(rem, volSrc);
      return '<tr><td>' + esc(l.sku) + '</td><td>' + A.utils.qtyOf(l) + '</td><td' + srcTip + '>' + r2(n(l.unit_volume_m3)) + '</td>' +
        '<td>' + esc(volSrc) + '</td>' +
        '<td title="该SKU在本仓调拨后剩余(原始库存−本仓本次调拨量)">' + (whRem === null ? '—' : whRem) + '</td>' +
        '<td title="该SKU全部海外仓调拨后总剩余(跨所有仓/车累计)">' + (skuRem === null ? '—' : skuRem) + '</td>' +
        '<td>' + esc(l.pack_type || '标准箱') + '</td><td>' + esc(l.safetyStockUsed || '否') + '</td></tr>';
    }).join('');

    var actionHtml = '';
    // E-07 异常确认（红色主标签须先人工确认）
    if (L.flags.indexOf(A.FLAG.BOOK_LOW_PACKED_FULL) >= 0) {
      actionHtml += '<div class="exit-block"><div class="exit-hd">⚠ 红色异常需人工确认（疑似尺寸表单件体积偏小，请核对尺寸表与单件体积）</div>' +
        '<button class="btn sm ' + (d.anomalyConfirmed ? 'ghost' : '') + '" data-act="confirm-anomaly" data-truck="' + esc(c.truck_no) + '">' +
        (d.anomalyConfirmed ? '✓ 已确认异常（note-1）' : '确认异常并留痕') + '</button>' +
        (d.anomalyNote ? '<div class="note-line">note-1：' + esc(d.anomalyNote) + '</div>' : '') + '</div>';
    }
    // E-01 三出口（不足起运量）；双标签场景：异常确认后才允许发车决策，但两步各自留痕
    if ((c.exits || []).length) {
      var locked = L.needsTwoStepNotes && !d.anomalyConfirmed;
      actionHtml += '<div class="exit-block' + (locked ? ' locked' : '') + '"><div class="exit-hd">不足起运量 · 请决定（不砍单/不自动发车）</div>' +
        (locked ? '<div class="hint">请先确认上方红色异常，再做发车决策（两步分别留痕）</div>' : '') +
        c.exits.map(function (x) {
          return '<button class="btn sm ' + (d.exitChoice === x ? '' : 'ghost') + '" data-act="exit" data-truck="' + esc(c.truck_no) + '" data-choice="' + esc(x) + '"' + (locked ? ' disabled' : '') + '>' + esc(x) + '</button>';
        }).join('') +
        (d.exitNote ? '<div class="note-line">note-2：' + esc(d.exitNote) + '</div>' : '') + '</div>';
    }

    return '<div class="car-card"><div class="car-hd"><span class="car-no">' + esc(c.truck_no) + '</span>' +
      '<span class="car-meta">账面 ' + r2(c.bookVol) + ' m³ · 3D实装 ' + r2(c.placedVol) + ' m³ · 装载率 ' + r2(c.loadRatePct) + '%（÷90）</span>' +
      '<span class="tag ' + (A.isBookReachable(c.bookVol) ? 'tag-green' : 'tag-yellow') + '">' + esc(c.truck_meets_min_cbm || '') + '</span>' +
      '<span class="verify" data-verify="' + esc(c.truck_no) + '">越界 0 · 重叠 0（引擎校验）</span></div>' +
      '<div class="car-sub">' + esc(groupInfo) + ' · ' + esc(c.warehouse_code) + ' · 策略 ' + esc((c.solve && c.solve.strategy) || '—') + ' · 已尝试同仓并车：' + (c.mergeTried ? '是' : '否') + '</div>' +
      '<div class="car-labels">' + labelsHtml + '</div>' +
      '<table class="mini-table"><thead><tr><th>SKU</th><th>件数</th><th>单件体积m³</th><th>体积取数SKU</th><th>本仓剩余</th><th>海外总剩余</th><th>箱型</th><th>安全库存</th></tr></thead><tbody>' + rowsHtml + '</tbody></table>' +
      actionHtml + '</div>';
  }

  // ---------- 调拨看板（SKU × 仓库矩阵，可编辑）----------
  function gapLabelOf(res, sku) {
    var out = null;
    ((res && res.gaps && res.gaps.stockGap) || []).forEach(function (g) { if (g.sku === sku) out = g; });
    return out;
  }
  function renderBoard(res) {
    var host = $('#boardHost'); if (!host) return;
    var b = runtime.board;
    if (!b || !res) { host.innerHTML = ''; return; }
    var model = b.model, draft = b.draft;
    var sum = A.boardSummary(model, draft);
    var whs = model.warehouses || [];
    var html = '<div class="board-bar">' +
      '<div class="board-stat" id="boardStat"></div>' +
      '<button class="btn sm" id="btnBoardRecompute" type="button" title="按看板当前填写的各仓调拨数量重跑拆车/3D/缺口/导出">按看板重算凑车</button>' +
      '<button class="btn sm ghost" id="btnBoardAuto" type="button" title="丢弃看板手改，按参数重新自动选仓">重新自动选仓</button>' +
      '<span class="hint" id="boardDirtyHint"></span></div>' +
      '<div class="hint" style="margin:2px 0 8px">直接改单元格 = 改这个 SKU 在该仓的调拨数量；<b>锁图标</b> = 不可调拨（特殊需求指定仓之外的仓，或无库存仓）；' +
      '每格上限 = 原始库存 − 5 件硬底（超了标红且不能重算）；某 SKU 合计超需求会标红提示但仍可继续（按你 2026-12-17 确认）；改完必须点「按看板重算凑车」才更新车次与导出。</div>' +
      '<div class="board-wrap"><table class="board-table" id="boardTable"><thead><tr>' +
      '<th class="bc-sku">SKU</th><th class="bc-num">单件体积m³</th><th class="bc-num">需求</th>' +
      '<th class="bc-num">已分配</th><th class="bc-num">未满足</th><th class="bc-num">超出</th>' +
      '<th class="bc-note">说明 / 特殊指定仓</th>' +
      whs.map(function (wh) {
        var st = (model.warehouse_stat && model.warehouse_stat[wh]) || {};
        return '<th class="bc-wh" title="' + esc((model.names && model.names[wh]) || '') + '">' + esc(wh) +
          '<div class="sub">需求涉及库存 ' + r2(n(st.stock)) + ' 件</div></th>';
      }).join('') + '</tr></thead><tbody>';
    model.rows.forEach(function (r) {
      var s = sum.rows[r.sku] || { cells: {}, alloc: 0, gap: r.demand_qty, excess: 0, cell_status: {} };
      var gapInfo = gapLabelOf(res, r.sku);
      var note = '';
      if (s.excess > 0) note = '<span class="bad">超出需求 ' + s.excess + ' 件</span>';
      else if (s.gap > 0) note = '<span class="warn-t">缺 ' + s.gap + ' 件</span>' + (gapInfo ? ' · ' + esc(gapInfo.reason || '') : '');
      else note = '<span class="good">已满足</span>';
      if (r.special && r.special.length) note += ' <span class="tag tag-yellow">指定仓：' + esc(r.special.join('、')) + '</span>';
      html += '<tr data-brow="' + esc(r.sku) + '">' +
        '<td class="bc-sku" title="' + esc(r.sku) + '">' + esc(r.sku) + '</td>' +
        '<td class="bc-num">' + r2(n(r.unit_volume_m3)) + '</td>' +
        '<td class="bc-num" data-bsum="demand">' + s.demand + '</td>' +
        '<td class="bc-num" data-bsum="alloc">' + s.alloc + '</td>' +
        '<td class="bc-num" data-bsum="gap">' + s.gap + '</td>' +
        '<td class="bc-num" data-bsum="excess">' + (s.excess > 0 ? '<span class="bad">' + s.excess + '</span>' : '0') + '</td>' +
        '<td class="bc-note" data-bnote="' + esc(r.sku) + '">' + note + '</td>';
      whs.forEach(function (wh) {
        var c = s.cells[wh] || { qty: 0, orig: 0, locked: true, overStock: false, hard: 0 };
        var stt = (s.cell_status && s.cell_status[wh]) || 'ok';
        if (!(c.orig > 0)) { html += '<td class="bc-cell na">—</td>'; return; }
        if (c.locked) {
          var lockTip = (r.special && r.special.length)
            ? ('特殊需求指定仓：只能从 ' + r.special.join('、') + ' 调拨，本仓不可编辑')
            : '不可调拨';
          html += '<td class="bc-cell locked" title="' + esc(lockTip) + '">🔒</td>';
          return;
        }
        var tip = '原始库存 ' + c.orig + ' 件；最多可调拨 ' + c.hard + ' 件（保留硬底 5 件）';
        if (stt === 'overStock') tip = '超过可调拨上限 ' + c.hard + ' 件（原始库存 ' + c.orig + ' − 硬底 5），需修正后才能重算';
        html += '<td class="bc-cell"><input type="number" min="0" max="' + c.hard + '" step="1" value="' + c.qty + '" ' +
          'class="' + (stt === 'overStock' ? 'bad' : (stt === 'overDemand' ? 'over' : '')) + '" ' +
          'data-sku="' + esc(r.sku) + '" data-wh="' + esc(wh) + '" title="' + esc(tip) + '">' +
          '<div class="rest" data-rest-sku="' + esc(r.sku) + '" data-rest-wh="' + esc(wh) + '">剩 ' + Math.max(0, c.orig - c.qty) + '</div></td>';
      });
      html += '</tr>';
    });
    html += '</tbody></table></div>';
    host.innerHTML = html;
    bindBoardEvents(res);
    updateBoardStat(res);
  }

  function updateBoardStat(res) {
    var b = runtime.board; if (!b) return;
    var sum = A.boardSummary(b.model, b.draft);
    var t = sum.totals;
    var html = '需求 SKU <b>' + b.model.rows.length + '</b> 个 · 需求 <b>' + t.demand + '</b> 件 · 已分配 <b>' + t.alloc +
      '</b> 件 · 未满足 <b class="' + (t.gap > 0 ? 'bad' : 'good') + '">' + t.gap + '</b> 件';
    if (t.excess > 0) html += ' · 合计超出需求 <b class="bad">' + t.excess + '</b> 件（标红，可继续但请核对）';
    if (t.overStockCells > 0) html += ' · <b class="bad">' + t.overStockCells + ' 格超过可调拨库存（需先修正）</b>';
    if (t.lockedCells > 0) html += ' · <b class="bad">' + t.lockedCells + ' 格填了不可调拨仓（需改回 0）</b>';
    var el = $('#boardStat'); if (el) el.innerHTML = html;
    var dh = $('#boardDirtyHint');
    if (dh) dh.innerHTML = b.dirty
      ? '<span class="warn-t">看板已修改，车次/导出仍是修改前结果 → 请点「按看板重算凑车」</span>'
      : '<span class="good">看板与当前车次结果一致</span>';
    var be = $('#btnExport'); if (be) be.disabled = !res || b.dirty;
    var br = $('#btnBoardRecompute'); if (br) br.disabled = !!runtime.computing;
  }

  function bindBoardEvents(res) {
    var tbl = $('#boardTable'); if (!tbl) return;
    tbl.addEventListener('input', function (ev) {
      var t = ev.target;
      if (!t || t.tagName !== 'INPUT') return;
      onBoardInput(t, false);
    });
    tbl.addEventListener('change', function (ev) {
      var t = ev.target;
      if (!t || t.tagName !== 'INPUT') return;
      var v = Math.max(0, Math.floor(n(t.value)));
      t.value = v;
      onBoardInput(t, true);
    });
    var br = $('#btnBoardRecompute'); if (br) br.addEventListener('click', recomputeFromBoard);
    var ba = $('#btnBoardAuto'); if (ba) ba.addEventListener('click', function () {
      if (runtime.computing) return;
      if (runtime.board && runtime.board.dirty && !window.confirm('看板有未重算的手工修改，确定丢弃并按参数重新自动选仓？')) return;
      compute();
    });
  }

  function onBoardInput(t, fromChange) {
    var b = runtime.board; if (!b) return;
    var sku = t.getAttribute('data-sku'), wh = t.getAttribute('data-wh');
    if (!sku || !wh) return;
    var v = Math.floor(n(t.value));
    if (!(v > 0)) v = 0;
    if (!b.draft[sku]) b.draft[sku] = {};
    b.draft[sku][wh] = v;
    b.dirty = true;
    refreshBoardRow(sku);
    updateBoardStat(runtime.result);
    if (fromChange) {
      var row = null;
      b.model.rows.forEach(function (r) { if (r.sku === sku) row = r; });
      var hard = row ? n(row.hard[wh]) : 0;
      if (v > hard) toast('该格超过可调拨上限 ' + hard + ' 件（原始库存−硬底5），请修正后才能重算', 'warn');
    }
  }

  function refreshBoardRow(sku) {
    var b = runtime.board; if (!b) return;
    var sum = A.boardSummary(b.model, b.draft);
    var s = sum.rows[sku]; if (!s) return;
    var r = null; b.model.rows.forEach(function (x) { if (x.sku === sku) r = x; });
    var tr = null;
    $$('#boardTable tr[data-brow]').forEach(function (x) { if (x.getAttribute('data-brow') === sku) tr = x; });
    if (!tr || !r) return;
    var setSum = function (k, v) { var el = $('[data-bsum="' + k + '"]', tr); if (el) el.innerHTML = v; };
    setSum('demand', s.demand);
    setSum('alloc', s.alloc);
    setSum('gap', s.gap);
    setSum('excess', s.excess > 0 ? '<span class="bad">' + s.excess + '</span>' : '0');
    var note = $('[data-bnote]', tr);
    if (note) {
      var gapInfo = gapLabelOf(runtime.result, sku);
      var txt = s.excess > 0 ? '<span class="bad">超出需求 ' + s.excess + ' 件</span>'
        : (s.gap > 0 ? '<span class="warn-t">缺 ' + s.gap + ' 件</span>' + (gapInfo ? ' · ' + esc(gapInfo.reason || '') : '') : '<span class="good">已满足</span>');
      if (r.special && r.special.length) txt += ' <span class="tag tag-yellow">指定仓：' + esc(r.special.join('、')) + '</span>';
      note.innerHTML = txt;
    }
    $$('input', tr).forEach(function (inp) {
      var wh = inp.getAttribute('data-wh');
      var c = s.cells[wh]; if (!c) return;
      var stt = (s.cell_status && s.cell_status[wh]) || 'ok';
      inp.className = stt === 'overStock' ? 'bad' : (stt === 'overDemand' ? 'over' : '');
      inp.title = stt === 'overStock'
        ? ('超过可调拨上限 ' + c.hard + ' 件（原始库存 ' + c.orig + ' − 硬底 5），需修正后才能重算')
        : ('原始库存 ' + c.orig + ' 件；最多可调拨 ' + c.hard + ' 件（保留硬底 5 件）');
      var rest = null;
      $$('[data-rest-wh]', tr).forEach(function (el) {
        if (el.getAttribute('data-rest-wh') === wh && el.getAttribute('data-rest-sku') === sku) rest = el;
      });
      if (rest) rest.textContent = '剩 ' + Math.max(0, c.orig - c.qty);
    });
  }

  // ---------- 缺口与异常（重写：按 SKU 汇总 + 大白话原因）----------
  function renderGaps(res) {
    var g = res.gaps || { stockGap: [], unplaced: [] };
    var sg = g.stockGap || [], up = g.unplaced || [];
    var html = '';
    if (!sg.length && !up.length) {
      html = '<p class="good" style="padding:12px">全部需求均已满足并装车，无缺口/异常。</p>';
    } else {
      var totalGapQty = sg.reduce(function (s, x) { return s + n(x.gap_qty); }, 0);
      html += '<h3>未满足的需求（按 SKU 汇总：' + sg.length + ' 个 SKU，共缺 ' + totalGapQty + ' 件）</h3>';
      html += '<p class="hint">口径说明：每仓每 SKU 需保留 5 件安全库存（硬底），库存 ≤5 件不可动用；特殊需求只从指定仓调拨、不自动换仓。' +
        '「原因」一栏会写明指定了哪个仓、以及该 SKU 实际有库存的仓，方便核对是不是仓库写错或货在别的仓。</p>';
      if (sg.length) {
        html += '<table class="mini-table gap-table"><thead><tr>' +
          '<th style="width:180px">SKU</th><th style="width:56px">需求</th><th style="width:64px">已调拨</th><th style="width:64px">未满足</th><th>原因（大白话）</th>' +
          '</tr></thead><tbody>' + sg.map(function (x) {
            var badge = x.special_restricted ? ' <span class="tag tag-yellow">特殊需求</span>' : '';
            return '<tr><td><b>' + esc(x.sku) + '</b>' + badge + '</td>' +
              '<td>' + n(x.demand_qty) + '</td><td>' + n(x.allocated_qty) + '</td>' +
              '<td class="bad"><b>' + n(x.gap_qty) + '</b></td>' +
              '<td class="reason-cell">' + esc(x.reason_text || x.reason || '') + '</td></tr>';
          }).join('') + '</tbody></table>';
      } else {
        html += '<p class="good">无未满足需求</p>';
      }
      if (up.length) {
        html += '<h3>装车异常（几何/载重装不下：' + up.length + ' 项）</h3>' +
          '<table class="mini-table"><thead><tr><th style="width:140px">出货仓</th><th style="width:200px">SKU</th><th style="width:70px">数量</th><th>原因</th></tr></thead><tbody>' +
          up.map(function (x) {
            return '<tr><td>' + esc(x.warehouse_code || '—') + '</td><td>' + esc(x.sku) + '</td><td>' + n(x.qty) + '</td><td>' + esc(x.reason) + '</td></tr>';
          }).join('') + '</tbody></table>';
      } else {
        html += '<h3>装车异常</h3><p class="good">无（已调拨的件数全部装下）</p>';
      }
    }
    $('#gapHost').innerHTML = html;
    $('#gapCount').textContent = (sg.length + up.length);
  }
  function gapTable(head, body) {
    return '<table class="mini-table"><thead><tr>' + head.map(function (h) { return '<th>' + esc(h) + '</th>'; }).join('') + '</tr></thead><tbody>' +
      body.map(function (row) { return '<tr>' + row.map(function (c) { return '<td>' + esc(c) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>';
  }
  function renderParamsSnapshot(res) {
    var p = res.params, c = A.ALLOC_CONST;
    $('#paramSnap').innerHTML = gapTable([['参数', '值', '说明']], [
      ['车型', esc(p.truck_preset), '内尺寸仅用于 3D 越界校验'],
      ['内尺寸(in)', p.inner_length_in + '×' + p.inner_width_in + '×' + p.inner_height_in, '不参与业务判定'],
      ['标称容积', c.NOMINAL_M3 + ' m³', '装载率分母'],
      ['实装硬上限', c.MAX_PACK_M3 + ' m³', '超出拆车不砍单'],
      ['起运门槛', c.MIN_BOOK_M3 + ' m³', '按账面体积判定'],
      ['安全库存', '硬底 ' + c.SAFETY_HARD + ' / 软目标 ' + c.SAFETY_SOFT, '逐仓独立'],
      ['优先凑满选仓', p.prefer_fill_truck !== false ? '开启' : '关闭', '需求按体积降序，优先并入接近/达到75方的仓'],
      ['载重硬上限', c.PAYLOAD_LB + ' lb', '团队默认'],
      ['转单表版本', esc((runtime.bootstrap && runtime.bootstrap.transfer_version) || '—'), '分组键(转单组,目的仓)'],
      ['是否已尝试同仓并车', '是', '尾车不足先同仓合并/重排'],
      ['特殊需求指定仓', ((res.special && res.special.count) || 0) + ' SKU',
        '需求表更新后自动清空；指定仓不足只记缺口不换仓'],
      ['当前方案来源', res.plan_mode === 'manual' ? '看板人工调整后重算' : '自动选仓', '看板改动需点「按看板重算凑车」才生效'],
      ['计算时间', esc(res.calc_at), '批次 ' + esc(res.batch_id)]
    ]);
  }

  // ---------- 车卡交互 ----------
  function bindCarActions(res) {
    $$('[data-act]', $('#carHost')).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var no = btn.getAttribute('data-truck');
        var act = btn.getAttribute('data-act');
        var d = state.decisions[no] || (state.decisions[no] = {});
        var car = res.cars.filter(function (c) { return c.truck_no === no; })[0];
        if (act === 'confirm-anomaly') {
          var note = window.prompt('请填写异常核对说明（核对尺寸表与单件体积后）：', d.anomalyNote || '已核对尺寸表与单件体积，确认账面/实装差异');
          if (note === null) return;
          d.anomalyConfirmed = true; d.anomalyNote = note || '已确认异常';
          emit('transfer_volume_anomaly', { truck_no: no, phase: 'confirmed', bookVol: car && car.bookVol, placedVol: car && car.placedVol });
          toast('异常已确认（note-1）；请继续做发车决策（note-2）', 'ok');
        } else if (act === 'exit') {
          var choice = btn.getAttribute('data-choice');
          var note2 = window.prompt('请填写发车决策说明：', (d.exitNote || '') + ('[' + choice + '] '));
          if (note2 === null) return;
          d.exitChoice = choice; d.exitNote = note2 || ('选择：' + choice);
          emit('transfer_merge_try', { truck_no: no, phase: 'exit_decision', choice: choice });
          toast('发车决策已记录（note-2）', 'ok');
        }
        saveState();
        renderResult(res); // 重绘以显示两条独立 note
      });
    });
  }

  // ---------- 页签 ----------
  function bindActions() {
    $$('.tab-btn').forEach(function (b) {
      b.addEventListener('click', function () {
        switchTab(b.getAttribute('data-tab'));
      });
    });
    $('#btnCalc').addEventListener('click', compute);
    if ($('#btnRefresh')) $('#btnRefresh').addEventListener('click', function () {
      if (runtime.computing) { toast('正在计算中，请稍后再刷新', 'warn'); return; }
      setProgress('正在重新拉取数据源…', 5);
      loadBootstrap(true);
    });
    if ($('#btnSpecialAdd')) $('#btnSpecialAdd').addEventListener('click', function () {
      var sp = runtime.special || (runtime.special = { items: [], count: 0, cleared: false });
      sp.items = Array.isArray(sp.items) ? sp.items : [];
      sp.items.push({ sku: '', warehouses: [] });
      renderSpecial();
      var inputs = $$('.sp-sku', $('#specialHost'));
      if (inputs.length) inputs[inputs.length - 1].focus();
    });
    if ($('#btnSpecialSave')) $('#btnSpecialSave').addEventListener('click', saveSpecial);
    $('#btnReset').addEventListener('click', function () {
      if (!window.confirm('确定清空数据（含本地记忆）？')) return;
      localStorage.removeItem(LS_KEY);
      state = defaultState();
      wireParamsReset();
      toast('已清空本地记忆', 'ok');
      location.reload();
    });
    $('#btnExport').addEventListener('click', doExport);
    if ($('#btnImportBoard')) $('#btnImportBoard').addEventListener('click', function () {
      if (runtime.computing) { toast('正在计算中，请稍后再导入', 'warn'); return; }
      var fi = $('#importBoardFile'); if (!fi) return;
      fi.value = '';
      fi.click();
    });
    if ($('#importBoardFile')) $('#importBoardFile').addEventListener('change', function (ev) {
      var f = ev.target.files && ev.target.files[0];
      if (f) onImportFileChosen(f, 'apply');
    });
    if ($('#btnMeasureBoard')) $('#btnMeasureBoard').addEventListener('click', function () {
      if (runtime.computing) { toast('正在计算中，请稍后再测算', 'warn'); return; }
      var fi = $('#measureBoardFile'); if (!fi) return;
      fi.value = '';
      fi.click();
    });
    if ($('#measureBoardFile')) $('#measureBoardFile').addEventListener('change', function (ev) {
      var f = ev.target.files && ev.target.files[0];
      if (f) onImportFileChosen(f, 'measure');
    });
    $('#btnRetry').addEventListener('click', loadBootstrap);
  }
  function wireParamsReset() {
    var sel = $('#preset'); if (sel) sel.value = '53尺干柜';
  }

  // ---------- 导出 4 sheet（2026-12-17 用户要求精简）----------
  // ①调拨看板：SKU×仓库（调拨数量/调拨后剩余） ②调拨明细：每SKU每仓调拨/剩余/未满足/原因
  // ③凑车明细：车号/仓库/SKU/件数/体积 ④参数快照
  function doExport() {
    var res = runtime.result;
    if (!res || !window.XLSX) { toast('导出组件未就绪，请刷新后重试', 'err'); return; }
    if (runtime.board && runtime.board.dirty) {
      toast('看板已修改但未重算：请先点「按看板重算凑车」再导出', 'warn'); return;
    }
    try {
      var wb = XLSX.utils.book_new();
      buildBoardSheet(wb, res);
      buildDetailSheet(wb, res);
      buildCarsSheet(wb, res);
      buildParamSheet(wb, res);
      var fn = '调拨凑车方案_' + res.batch_id + '.xlsx';
      XLSX.writeFile(wb, fn, { cellStyles: true });
      emit('transfer_export_click', {
        batch_id: res.batch_id, rows: (res.board && res.board.model ? res.board.model.rows.length : 0),
        cars: res.summary.carCount, gaps: res.summary.gapItems, safety_used: res.summary.safetyUsedRows
      });
      toast('已导出：' + fn, 'ok');
    } catch (e) {
      toast('导出失败，请重试：' + e.message, 'err');
    }
  }

  function redFill() { return { fill: { fgColor: { rgb: 'FFFF0000' } } }; }
  function styleRed(ws, addr) { if (ws[addr]) ws[addr].s = redFill(); }
  function orientText(l) {
    if (l.pack_type === '异形箱') return n(l.irregular_short_in) < n(l.irregular_long_in) ? '矮边朝上择优' : '长边朝上择优';
    return '高朝上';
  }

  // ① 调拨看板：SKU 行 × 仓库列（每仓两列：调拨数量 / 调拨后剩余）
  function buildBoardSheet(wb, res) {
    var bd = res.board || {};
    var model = bd.model || { warehouses: [], rows: [] };
    var draft = bd.draft || (runtime.board && runtime.board.draft) || {};
    var sum = A.boardSummary(model, draft);
    var whs = model.warehouses || [];
    var head = ['SKU', '单件体积m³', '需求数量', '调拨合计', '未满足数量', '超出数量'];
    whs.forEach(function (wh) { head.push(wh + '·调拨数量'); head.push(wh + '·调拨后剩余'); });
    var aoa = [head];
    model.rows.forEach(function (r) {
      var s = sum.rows[r.sku] || { cells: {}, alloc: 0, gap: r.demand_qty, excess: 0 };
      var line = [r.sku, r2(n(r.unit_volume_m3)), s.demand, s.alloc, s.gap, s.excess];
      whs.forEach(function (wh) {
        var c = s.cells[wh];
        var has = c && c.orig > 0;
        line.push(has ? (c ? c.qty : 0) : '');
        line.push(has ? Math.max(0, c.orig - (c ? c.qty : 0)) : '');
      });
      aoa.push(line);
    });
    var ws = XLSX.utils.aoa_to_sheet(aoa);
    // 合计超需求：超出列 + 该行有数量的格子标红
    for (var i = 1; i < aoa.length; i++) {
      if (n(aoa[i][5]) > 0) {
        styleRed(ws, XLSX.utils.encode_cell({ r: i, c: 5 }));
        for (var c2 = 6; c2 < head.length; c2 += 2) {
          if (n(aoa[i][c2]) > 0) styleRed(ws, XLSX.utils.encode_cell({ r: i, c: c2 }));
        }
      }
    }
    XLSX.utils.book_append_sheet(wb, ws, '调拨看板');
  }

  // ② 调拨明细：一行 = 一个 SKU 在一个仓的调拨结果；未满足/装不下 各单独一行带原因
  function buildDetailSheet(wb, res) {
    var bd = res.board || {};
    var model = bd.model || { warehouses: [], rows: [] };
    var draft = bd.draft || {};
    var sum = A.boardSummary(model, draft);
    var gapMap = {};
    (res.gaps.stockGap || []).forEach(function (g) { gapMap[g.sku] = g; });
    var rem = res.remaining || { bySkuWh: {}, bySku: {} };
    var rows = [];
    model.rows.forEach(function (r) {
      var s = sum.rows[r.sku] || { cells: {}, alloc: 0, gap: r.demand_qty, excess: 0 };
      var gapInfo = gapMap[r.sku];
      var skuRem = A.lookupSkuRemaining(rem, r.sku);
      Object.keys(s.cells).forEach(function (wh) {
        var c = s.cells[wh];
        if (!(c.qty > 0)) return;
        rows.push({
          'SKU': r.sku, '出货仓': wh, '本仓调拨数量': c.qty,
          '本仓原始库存': c.orig, '调拨后本仓剩余': Math.max(0, c.orig - c.qty),
          '该SKU需求数量': s.demand, '该SKU合计调拨': s.alloc,
          '该SKU未满足数量': s.gap, '调拨后海外仓总剩余': skuRem === null ? 0 : skuRem,
          '说明': (gapInfo && s.gap > 0 ? gapInfo.reason_text : '')
        });
      });
      if (s.gap > 0) {
        rows.push({
          'SKU': r.sku, '出货仓': '（未满足）', '本仓调拨数量': 0,
          '本仓原始库存': '', '调拨后本仓剩余': '',
          '该SKU需求数量': s.demand, '该SKU合计调拨': s.alloc,
          '该SKU未满足数量': s.gap, '调拨后海外仓总剩余': skuRem === null ? 0 : skuRem,
          '说明': gapInfo ? gapInfo.reason_text : '未满足'
        });
      }
      if (s.excess > 0) {
        rows.push({
          'SKU': r.sku, '出货仓': '（超出需求）', '本仓调拨数量': 0,
          '本仓原始库存': '', '调拨后本仓剩余': '',
          '该SKU需求数量': s.demand, '该SKU合计调拨': s.alloc,
          '该SKU未满足数量': 0, '调拨后海外仓总剩余': skuRem === null ? 0 : skuRem,
          '说明': '看板合计超需求 ' + s.excess + ' 件（已标红）'
        });
      }
    });
    (res.gaps.unplaced || []).forEach(function (u) {
      rows.push({
        'SKU': u.sku, '出货仓': u.warehouse_code || '—', '本仓调拨数量': 0,
        '本仓原始库存': '', '调拨后本仓剩余': '', '该SKU需求数量': '', '该SKU合计调拨': '',
        '该SKU未满足数量': '', '调拨后海外仓总剩余': '',
        '说明': '装车异常：' + (u.reason || '') + ' ×' + n(u.qty)
      });
    });
    var header = ['SKU', '出货仓', '本仓调拨数量', '本仓原始库存', '调拨后本仓剩余',
                  '该SKU需求数量', '该SKU合计调拨', '该SKU未满足数量', '调拨后海外仓总剩余', '说明'];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows, { header: header }), '调拨明细');
  }

  // ③ 凑车明细：车号/出货仓/SKU/件数/体积/装载率
  function buildCarsSheet(wb, res) {
    var rows = [];
    (res.cars || []).forEach(function (c) {
      (c.lines || []).forEach(function (l) {
        rows.push({
          '车号': c.truck_no, '出货仓': c.warehouse_code || '', 'SKU': l.sku,
          '件数': A.utils.qtyOf(l), '单件体积m³': r2(n(l.unit_volume_m3)),
          '账面总体积m³': r2(A.utils.qtyOf(l) * n(l.unit_volume_m3)),
          '车辆账面体积m³': r2(c.bookVol), '装载率%': r2(c.loadRatePct),
          '是否达标75方': c.truck_meets_min_cbm || '', '标签/异常': c.volume_anomaly_flag || '正常'
        });
      });
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), '凑车明细');
  }

  // ④ 参数快照
  function buildParamSheet(wb, res) {
    var p = res.params, c = A.ALLOC_CONST;
    var aoa = [['参数', '值', '说明'],
      ['方案来源', res.plan_mode === 'manual' ? '看板人工调整后重算' : '自动选仓', '看板改动需点「按看板重算凑车」才生效'],
      ['车型', p.truck_preset, '内尺寸仅用于 3D 越界校验'],
      ['内长(in)', p.inner_length_in, ''], ['内宽(in)', p.inner_width_in, ''], ['内高(in)', p.inner_height_in, ''],
      ['标称容积', c.NOMINAL_M3 + ' m³', '装载率分母'],
      ['实装硬上限', c.MAX_PACK_M3 + ' m³', '超出拆车不砍单'],
      ['起运门槛', c.MIN_BOOK_M3 + ' m³', '按账面体积判定'],
      ['安全库存硬底', c.SAFETY_HARD, '不可动用'], ['安全库存软目标', c.SAFETY_SOFT, '优先保留'],
      ['优先凑满选仓', p.prefer_fill_truck !== false ? '开启' : '关闭', '需求按体积降序，优先并入接近/达到75方的仓'],
      ['载重硬上限', c.PAYLOAD_LB + ' lb', '团队默认'],
      ['转单表版本', (runtime.bootstrap && runtime.bootstrap.transfer_version) || '—', ''],
      ['是否已尝试同仓并车', '是', '尾车不足先同仓合并/重排'],
      ['特殊需求指定仓 SKU 数', (res.special && res.special.count) || 0, '需求表更新后自动清空；不足只记缺口不换仓'],
      ['批次号', res.batch_id, ''], ['计算时间', res.calc_at, '']
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), '参数快照');
  }

  function postSnapshot(res) {
    apiPost('/alloc/api/snapshot', {
      batch_id: res.batch_id, status: 'success',
      params: {
        truck_preset: res.params.truck_preset,
        inner: res.params.inner_length_in + '/' + res.params.inner_width_in + '/' + res.params.inner_height_in,
        nominal_m3: A.ALLOC_CONST.NOMINAL_M3, max_pack_m3: A.ALLOC_CONST.MAX_PACK_M3,
        min_book_m3: A.ALLOC_CONST.MIN_BOOK_M3, safety_min: A.ALLOC_CONST.SAFETY_HARD,
        safety_target: A.ALLOC_CONST.SAFETY_SOFT, prefer_fill_truck: res.params.prefer_fill_truck !== false,
        transfer_version: (runtime.bootstrap && runtime.bootstrap.transfer_version) || '',
        calc_at: res.calc_at
      },
      payload: { cars: res.cars.length, gaps: res.gaps.stockGap.length, unplaced: res.gaps.unplaced.length, summary: res.summary }
    }).catch(function () { /* 快照失败不阻断主流程 */ });
  }

  function ymd() { var d = new Date(); return '' + d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()); }
  function hhmm() { var d = new Date(); return p2(d.getHours()) + p2(d.getMinutes()); }
  function p2(x) { return x < 10 ? '0' + x : '' + x; }

  // ---------- 手工改数量/重算入口（F-19）----------
  window.allocManualEdit = function (sku, field, value) {
    var m = state.manual[sku] || (state.manual[sku] = {});
    if (field === 'final_qty' && !(n(value) >= 0)) { toast('数量非法，已忽略', 'warn'); return false; }
    m[field] = value; saveState(); return true;
  };
  // 2026-12-17: 数据源卡片「去上传」内联 onclick 调用（IIFE 内函数需显式暴露）
  window.gotoSource = gotoSource;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
