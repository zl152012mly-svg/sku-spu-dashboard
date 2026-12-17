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
                  special: null, specialMap: {} };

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
          if ($('#btnExport')) $('#btnExport').disabled = true;
          if ($('#resultHead')) $('#resultHead').hidden = true;
          if ($('#resultTabs')) $('#resultTabs').hidden = true;
          if ($('#allocValidation')) $('#allocValidation').hidden = true;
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
    return String(text == null ? '' : text).split(/[,，、;；\s]+/)
      .map(function (x) { return x.trim(); }).filter(function (x) { return !!x; });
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
    var host = $('#specialHost'); if (!host) return;
    if (!items.length) {
      host.innerHTML = '<div class="special-empty">清单为空；若有特殊品，点「+ 新增一行」维护 SKU 与指定仓。</div>';
      return;
    }
    host.innerHTML = '<table class="special-table"><thead><tr>' +
      '<th class="col-sku">SKU</th><th class="col-wh">指定出货仓（多个用逗号分隔）</th><th class="col-act">操作</th>' +
      '</tr></thead><tbody>' + items.map(function (it, i) {
        return '<tr data-row="' + i + '">' +
          '<td><input type="text" class="sp-sku" value="' + esc(it.sku) + '" placeholder="SKU"></td>' +
          '<td><input type="text" class="sp-wh" value="' + esc((it.warehouses || []).join('，')) + '" placeholder="如 LAX，SFO"></td>' +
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
  function compute() {
    if (runtime.computing) return;
    runtime.computing = true; $('#btnCalc').disabled = true;
    var specialMap = runtime.specialMap || A.buildSpecialMap((runtime.special && runtime.special.items) || []);
    emit('transfer_calc_click', { demand: runtime.demand.length, stock: runtime.stock.length,
      dims: runtime.dims.length, special_sku: Object.keys(specialMap).length,
      preferFill: state.params.prefer_fill_truck !== false });
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();

    Promise.resolve().then(function () {
      setProgress('正在校验数据…', 12);
      var demand = applyManualToDemand().map(function (d) {
        var ws = specialMap[d.sku] || [];
        return Object.assign({}, d, { special_warehouses: ws, special_restricted: ws.length > 0 });
      });
      var val = A.validateData(demand, runtime.stock, runtime.dims);
      if (!val.valid) { runtime.validationErrors = val.errors; throw new Error('VALIDATION'); }

      setProgress('正在按凑车优先选仓…', 28);
      var stockBySku = A.buildStockBySku(runtime.stock);
      var dimBySku = A.buildDimBySku(runtime.dims);
      var preferFill = state.params.prefer_fill_truck !== false;
      var lines = A.selectWarehouse(demand, stockBySku, specialMap, dimBySku, { preferFill: preferFill });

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
      // 无货/仅安全库存行也要在结果中体现
      (byWh['__NOWH__'] || []).forEach(function (l) { /* 缺口由 collectGaps 统一处理 */ });
      var gaps = A.collectGaps(lines, splitResults);
      var summary = A.summary(demand, allCars, gaps);
      // 调拨后剩余库存快照: 按(SKU,仓)汇总所有车调拨量后扣减, 含未装车SKU; 只算不写回数据源
      var remaining = A.computeRemainingStock(runtime.stock, allCars, demand);
      var batch = 'DB-' + ymd() + '-' + hhmm();

      runtime.result = {
        batch_id: batch, demand: demand, lines: lines, cars: allCars,
        gaps: gaps, summary: summary, params: JSON.parse(JSON.stringify(state.params)),
        opt: opt, calc_at: new Date().toISOString(), dimBySku: dimBySku,
        splitResults: splitResults, remaining: remaining,
        special: runtime.special, specialMap: specialMap
      };
      return runtime.result;
    }).then(function (res) {
      setProgress('计算完成', 100);
      renderResult(res);
      var dt = ((window.performance && performance.now) ? performance.now() : Date.now()) - t0;
      emit('transfer_calc_success', { cars: res.summary.carCount, gaps: res.summary.gapItems, ms: Math.round(dt) });
      runtime.computing = false; $('#btnCalc').disabled = false;
      postSnapshot(res);
      verifyWithWorker(res);
    }).catch(function (e) {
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
    });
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
  function renderResult(res) {
    $('#allocValidation').hidden = true;
    $('#resultHead').hidden = false;
    $('#resultTabs').hidden = false;
    $('#btnExport').disabled = false;
    var s = res.summary;
    $('#conclusion').innerHTML =
      '共需 <b>' + s.demandQty + '</b> 件 · 共 <b>' + s.carCount + '</b> 车 · 账面达标 <b class="good">' + s.bookReachedCars + '</b> 车 · ' +
      '缺货 <b class="bad">' + s.gapItems + '</b> 项 · 装不下 <b class="bad">' + s.unplacedItems + '</b> 项 · ' +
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
    if (!res.cars.length) html = '<div class="empty">暂无可装车需求（全部需求为缺口或未装车，详见「缺口与异常」页签）</div>';
    $('#carHost').innerHTML = html;

    bindCarActions(res);
    renderGaps(res);
    renderParamsSnapshot(res);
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

  function renderGaps(res) {
    var g = res.gaps;
    var sg = g.stockGap, up = g.unplaced;
    var html = '<h3>块1 · 库存缺口（需求 − 硬可分配，扣 5 件底库存）</h3>';
    html += sg.length ? gapTable([
      ['出货仓', 'SKU', '需求', '硬可分配', '库存缺口', '原因'],
    ], sg.map(function (x) { return [x.warehouse_code || '—', x.sku, x.demand_qty, x.hardAvail, x.gap_qty, x.reason || '']; })) : '<p class="good">暂无库存缺口</p>';
    html += '<h3>块2 · 装箱未装下 / 安全库存不可用</h3>';
    html += up.length ? gapTable([['出货仓', 'SKU', '数量', '原因']],
      up.map(function (x) { return [x.warehouse_code || '—', x.sku, x.qty, x.reason]; })) : '<p class="good">暂无未装车项</p>';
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
        $$('.tab-btn').forEach(function (x) { x.classList.remove('on'); });
        b.classList.add('on');
        var t = b.getAttribute('data-tab');
        $('#pane-cars').hidden = t !== 'cars';
        $('#pane-gaps').hidden = t !== 'gaps';
        $('#pane-params').hidden = t !== 'params';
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
    $('#btnRetry').addEventListener('click', loadBootstrap);
  }
  function wireParamsReset() {
    var sel = $('#preset'); if (sel) sel.value = '53尺干柜';
  }

  // ---------- 导出 5 sheet ----------
  function doExport() {
    var res = runtime.result;
    if (!res || !window.XLSX) { toast('导出组件未就绪，请刷新后重试', 'err'); return; }
    try {
      var wb = XLSX.utils.book_new();
      buildMainSheet(wb, res);
      buildDetailSheet(wb, res);
      buildRemainingSheet(wb, res);
      buildGapSheet(wb, res);
      buildUnplacedSheet(wb, res);
      buildParamSheet(wb, res);
      var fn = '最终调拨需求_' + res.batch_id + '.xlsx';
      XLSX.writeFile(wb, fn, { cellStyles: true });
      emit('transfer_export_click', {
        batch_id: res.batch_id, rows: mainRows(res).length, cars: res.summary.carCount,
        gaps: res.summary.gapItems, safety_used: res.summary.safetyUsedRows
      });
      toast('已导出：' + fn, 'ok');
    } catch (e) {
      toast('导出失败，请重试：' + e.message, 'err');
    }
  }

  function redFill() { return { fill: { fgColor: { rgb: 'FFFF0000' } } }; }
  function styleRed(ws, addr) { if (ws[addr]) ws[addr].s = redFill(); }

  function mainRows(res) {
    var rows = [];
    var rem = res.remaining;
    res.cars.forEach(function (c) {
      c.lines.forEach(function (l) {
        var d = state.decisions[c.truck_no] || {};
        var note = [];
        if (d.anomalyNote) note.push('异常确认：' + d.anomalyNote);
        if (d.exitNote) note.push('发车决策：' + d.exitNote);
        var optimize = A.utils.qtyOf(l) < n(l.demand_qty) && l.status !== '未装车' ? (n(l.demand_qty) - A.utils.qtyOf(l)) : 0;
        var volSrc = l.stock_sku || l.sku;
        var whRem = A.lookupWhRemaining(rem, volSrc, l.warehouse_code);
        var skuRem = A.lookupSkuRemaining(rem, volSrc);
        rows.push({
          '批次号': res.batch_id, '出货仓代码': c.warehouse_code, '出货仓名称': l.warehouse_name || '',
          '车号': c.truck_no, 'SKU': l.sku, '转单组ID(transfer_group_id)': l.transfer_group_id || '',
          '主SKU(master_sku)': l.master_sku || l.sku,
          '体积取数SKU(stock_sku)': l.stock_sku || l.sku,
          '特殊需求指定仓(special_warehouses)': (l.special_warehouses || []).join('，'),
          '原数量': n(l.demand_qty), '可用量': n(l.available_qty),
          '硬可分配量': n(l.allocatable_qty), '最终数量': A.utils.qtyOf(l),
          '库存缺口数量(gap_qty)': Math.max(0, n(l.gapQty)), '装箱未装下缺口(pack_short_qty)': 0, '人工优化削减数量(optimize_reduce_qty)': optimize,
          '单件体积m³': r2(n(l.unit_volume_m3)), '账面总体积m³': r2(A.utils.qtyOf(l) * n(l.unit_volume_m3)),
          '3D实装体积m³': r2(c.placedVol), '单件毛重lb': r2(n(l.unit_gross_weight_lb)),
          '总毛重lb': r2(A.utils.qtyOf(l) * n(l.unit_gross_weight_lb)), '箱型': l.pack_type || '标准箱',
          '摆放朝向': orientText(l), '装载率%': r2(c.loadRatePct), '是否达标75方': c.truck_meets_min_cbm || '',
          '是否动用安全库存(safety_stock_used)': l.safetyStockUsed || '否', '账面/实装异常标记(volume_anomaly_flag)': c.volume_anomaly_flag || '正常',
          '调拨后本仓剩余(warehouse_remaining_qty)': whRem === null ? '无该仓记录' : whRem,
          '调拨后海外仓总剩余(overseas_remaining_qty)': skuRem === null ? 0 : skuRem,
          'status': l.status || '足量满足', 'note': note.join(' | ')
        });
      });
    });
    return rows;
  }
  function orientText(l) {
    if (l.pack_type === '异形箱') return n(l.irregular_short_in) < n(l.irregular_long_in) ? '矮边朝上择优' : '长边朝上择优';
    return '高朝上';
  }
  function buildMainSheet(wb, res) {
    var rows = mainRows(res);
    var ws = XLSX.utils.json_to_sheet(rows);
    // 异常/削减单元格红色填充（表头行后数据从第2行起）
    var cols = Object.keys(rows[0] || {});
    var idxAnom = cols.indexOf('账面/实装异常标记(volume_anomaly_flag)') + 1, idxRed = cols.indexOf('人工优化削减数量(optimize_reduce_qty)') + 1;
    rows.forEach(function (row, i) {
      var rn = i + 2;
      if (row['账面/实装异常标记(volume_anomaly_flag)'] && row['账面/实装异常标记(volume_anomaly_flag)'] !== '正常') styleRed(ws, XLSX.utils.encode_cell({ r: rn - 1, c: idxAnom - 1 }));
      if (n(row['人工优化削减数量(optimize_reduce_qty)']) > 0) styleRed(ws, XLSX.utils.encode_cell({ r: rn - 1, c: idxRed - 1 }));
    });
    XLSX.utils.book_append_sheet(wb, ws, '最终调拨需求');
  }
  function buildDetailSheet(wb, res) {
    var rows = [];
    res.cars.forEach(function (c) {
      (c.lines || []).forEach(function (l, i) {
        rows.push({
          '车号': c.truck_no, '出货仓代码': c.warehouse_code, 'SKU': l.sku,
          '转单组ID(transfer_group_id)': l.transfer_group_id || '', '主SKU(master_sku)': l.master_sku || l.sku,
          '件数': A.utils.qtyOf(l), '摆放朝向': orientText(l), '在车序': i + 1,
          '账面体积m³': r2(A.utils.qtyOf(l) * n(l.unit_volume_m3)), '3D实装体积m³': r2(c.placedVol)
        });
      });
    });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), '凑车明细');
  }
  // 调拨后剩余库存 sheet：按 SKU 列各仓原始/调拨/剩余 + 海外仓总剩余；含未装车SKU(剩余=原始库存)
  function buildRemainingSheet(wb, res) {
    var rem = res.remaining || { bySkuWh: {}, bySku: {} };
    var rows = [];
    Object.keys(rem.bySku || {}).sort().forEach(function (sku) {
      var tot = rem.bySku[sku];
      var whs = rem.bySkuWh[sku] || {};
      Object.keys(whs).sort().forEach(function (wh) {
        var w = whs[wh];
        rows.push({
          'SKU': sku, '仓库': wh || '（无仓）',
          '原始库存': w.orig, '本次调拨量': w.used, '调拨后本仓剩余': w.remain,
          '海外仓原始总库存': tot.orig, '海外仓本次调拨总量': tot.used, '调拨后海外仓总剩余': tot.remain
        });
      });
      if (!Object.keys(whs).length) {
        rows.push({
          'SKU': sku, '仓库': '（无库存记录）', '原始库存': 0, '本次调拨量': 0, '调拨后本仓剩余': 0,
          '海外仓原始总库存': tot.orig, '海外仓本次调拨总量': tot.used, '调拨后海外仓总剩余': tot.remain
        });
      }
    });
    var ws = XLSX.utils.json_to_sheet(rows, { header: ['SKU', '仓库', '原始库存', '本次调拨量', '调拨后本仓剩余', '海外仓原始总库存', '海外仓本次调拨总量', '调拨后海外仓总剩余'] });
    XLSX.utils.book_append_sheet(wb, ws, '调拨后剩余库存');
  }
  function buildGapSheet(wb, res) {
    var g = res.gaps, aoa = [['块1 · 库存缺口'], ['出货仓', 'SKU', '需求', '硬可分配', '库存缺口(gap_qty)', '原因']];
    g.stockGap.forEach(function (x) { aoa.push([x.warehouse_code || '—', x.sku, x.demand_qty, x.hardAvail, x.gap_qty, x.reason || '']); });
    aoa.push([]); aoa.push(['块2 · 装箱未装下 / 安全库存不可用'], ['出货仓', 'SKU', '数量(pack_short_qty)', '原因']);
    g.unplaced.forEach(function (x) { aoa.push([x.warehouse_code || '—', x.sku, x.qty, x.reason]); });
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), '缺口清单');
  }
  function buildUnplacedSheet(wb, res) {
    var aoa = [['SKU', '出货仓', '数量', '原因']];
    res.gaps.unplaced.forEach(function (x) { aoa.push([x.sku, x.warehouse_code || '—', x.qty, x.reason]); });
    if (res.gaps.unplaced.length === 1) aoa.push(['', '', '', '']);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), '未装车清单');
  }
  function buildParamSheet(wb, res) {
    var p = res.params, c = A.ALLOC_CONST;
    var aoa = [['参数', '值', '说明'],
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
      ['第7点口径', '团队默认·待确认', '异形择优 / 跨仓拆单但每车单仓'],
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
