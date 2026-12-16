/* ============================================================
 * alloc_adapter.js —— 「调拨凑车」口径适配层（★核心，V1.1 终端口径）
 * 全部业务判定只在本层，3D 装箱引擎(loadcalc_engine.js)仅提供几何能力。
 * 口径(已拍板，不得改):
 *   90=标称容积/装载率分母; 88=3D 实装硬上限(超出拆车不砍单); 75=账面起运门槛;
 *   账面体积 bookVol=Σ(最终数量×单件体积); 装载率分子=账面体积(非实装);
 *   硬底 5 不可动、软目标 10 优先; 逐仓独立不跨仓混装;
 *   E-07(账面<75且实装≥88)红色主标签 且 E-01(不足)黄色次标签，两步各自留痕;
 *   转单归并键=(transfer_group_id, dest_warehouse||'')，master 缺失按需求降序/SKU升序派生。
 *   特殊需求：SKU 可指定多个允许仓；只在这些仓内选仓，不足记缺口、绝不换仓。
 * Node 可测: module.exports；浏览器: window.AllocAdapter。
 * ============================================================ */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AllocAdapter = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ALLOC_CONST = Object.freeze({
    NOMINAL_M3: 90,      // 标称容积 = 装载率分母（口径2）
    MAX_PACK_M3: 88,     // 3D 实装硬上限，超出拆车（口径2/F-07/F-09）
    MIN_BOOK_M3: 75,     // 账面起运门槛（口径1）
    SAFETY_HARD: 5,      // 硬底线，不可动用（口径4）
    SAFETY_SOFT: 10,     // 软目标，优先保留（口径5）
    PAYLOAD_LB: 42000,   // 载重硬上限（团队默认）
    DEV_WARN_PCT: 0.10,  // 账面/实装偏差提示阈值（严格大于才触发）
    EPS: 1e-6
  });

  var FLAG = Object.freeze({
    BOOK_LOW_PACKED_FULL: 'bookLowButPackedFull',   // E-07（兼容别名见 judge3D）
    VOLUME_DEVIATION_WARN: 'volumeDeviationWarn'    // E-08
  });

  function num(v, d) { var n = Number(v); return isFinite(n) ? n : (typeof d === 'number' ? d : 0); }
  function r2(x) { return Math.round(num(x) * 100) / 100; }
  function sum(arr, f) { return (arr || []).reduce(function (s, x) { return s + num(f ? f(x) : x); }, 0); }
  function qtyOf(line) { return Math.max(0, Math.floor(num(line.final_qty !== undefined ? line.final_qty : line.qty))); }
  function cloneLine(l) { var o = {}; for (var k in l) if (Object.prototype.hasOwnProperty.call(l, k)) o[k] = l[k]; return o; }
  function cloneLines(arr) { return (arr || []).map(cloneLine); }

  function resolveEngine(explicit) {
    if (explicit) return explicit;
    if (typeof module !== 'undefined' && module.exports) { try { return require('./loadcalc_engine.js'); } catch (e) {} }
    if (typeof self !== 'undefined' && (self.LoadCalcEngine || self.Engine)) return self.LoadCalcEngine || self.Engine;
    if (typeof window !== 'undefined' && (window.LoadCalcEngine || window.Engine)) return window.LoadCalcEngine || window.Engine;
    throw new Error('装箱引擎不可用');
  }

  // ---------- 口径1/2: 账面主判 + 装载率 ----------
  // 账面体积用原始 final_qty（不取整）——QA 断言 A-01: bookVolOf([{final_qty:14.98,unit_volume_m3:5}])=74.9。
  // 物理装箱的取整只发生在引擎 buildBoxes（qtyOf），不影响账面口径。
  function rawQty(r) { return Math.max(0, num(r.final_qty !== undefined ? r.final_qty : r.qty)); }
  function bookVol(rows) { return sum(rows, function (r) { return rawQty(r) * num(r.unit_volume_m3); }); }
  var bookVolOf = bookVol;
  function isBookReachable(v) { return num(v) + ALLOC_CONST.EPS >= ALLOC_CONST.MIN_BOOK_M3; }
  function loadRatePct(bookVolM3) { return num(bookVolM3) / ALLOC_CONST.NOMINAL_M3 * 100; } // 分子=账面

  // ---------- 口径1: 双异常(E-07/E-08) ----------
  // 返回 flags 数组；同时满足时两个 flag 并存，均不静默放行。
  function judge3D(bookVolM3, placedVolM3) {
    var flags = [];
    var b = num(bookVolM3), p = num(placedVolM3);
    if (b + ALLOC_CONST.EPS < ALLOC_CONST.MIN_BOOK_M3 && p + ALLOC_CONST.EPS >= ALLOC_CONST.MAX_PACK_M3) {
      flags.push(FLAG.BOOK_LOW_PACKED_FULL);
    }
    if (Math.abs(p - b) / Math.max(b, 1e-9) > ALLOC_CONST.DEV_WARN_PCT + 1e-9) {
      flags.push(FLAG.VOLUME_DEVIATION_WARN);
    }
    return flags;
  }
  var judgeAnomaly = judge3D;

  function anomalyText(flags) {
    var parts = [];
    if (flags.indexOf(FLAG.BOOK_LOW_PACKED_FULL) >= 0) parts.push('账面不足·实装达标异常');
    if (flags.indexOf(FLAG.VOLUME_DEVIATION_WARN) >= 0) parts.push('账面实装偏差>10%');
    return parts.length ? parts.join('；') : '正常';
  }

  // 标签优先级（裁定②）：E-07 红色主标签盖过 E-01；E-01 黄色次标签仍存在。
  // needsTwoStepNotes=true 时：须先确认异常(note-1)，再做三出口发车决策(note-2)，两步独立留痕。
  function labelForCar(bookVolM3, placedVolM3) {
    var b = num(bookVolM3), p = num(placedVolM3);
    var flags = judge3D(b, p);
    var e07 = flags.indexOf(FLAG.BOOK_LOW_PACKED_FULL) >= 0;
    var underMin = b + ALLOC_CONST.EPS < ALLOC_CONST.MIN_BOOK_M3;
    var primary = e07
      ? { code: 'E-07', text: '账面不足·实装达标异常', color: 'red' }
      : (underMin ? { code: 'E-01', text: '不足起运量·待业务确认', color: 'yellow' } : null);
    var secondary = [];
    if (e07 && underMin) {
      secondary.push({
        code: 'E-01',
        text: '不足起运量·待业务确认：距 75 方还差 ' + r2(ALLOC_CONST.MIN_BOOK_M3 - b) + ' 方',
        color: 'yellow'
      });
    }
    if (flags.indexOf(FLAG.VOLUME_DEVIATION_WARN) >= 0) {
      secondary.push({ code: 'E-08', text: '账面/实装偏差>10%，请核对尺寸表与单件体积', color: 'yellow' });
    }
    return {
      flags: flags,
      volume_anomaly_flag: anomalyText(flags),
      primaryLabel: primary,
      secondaryLabels: secondary,
      truck_meets_min_cbm: underMin ? '不足起运量·待业务确认(黄)' : '达标(绿)',
      isBookReachable: !underMin,
      needsTwoStepNotes: e07 && underMin,   // 双标签场景：两步都留痕
      exits: underMin ? ['确认例外发车', '暂缓等下次凑', '同仓合并建议'] : []
    };
  }

  // ---------- 口径4/5/6: 安全库存 ----------
  function allocateWithSafety(stock, demand) {
    var s = num(stock), d = num(demand);
    var hardAvail = Math.max(s - ALLOC_CONST.SAFETY_HARD, 0);   // max(库存-5,0)
    var softAvail = Math.max(s - ALLOC_CONST.SAFETY_SOFT, 0);   // max(库存-10,0)
    var allocSoft = Math.min(d, softAvail);                     // 先按软目标
    var remain = Math.max(d - allocSoft, 0);
    var buffer = Math.max(hardAvail - softAvail, 0);            // 可动用 5 件余额
    var allocBuf = Math.min(remain, buffer);                    // 凑车最大化需要才动用
    var allocated = allocSoft + allocBuf;
    return {
      allocated: allocated,
      final_qty: allocated,
      leftover: s - allocated,                                  // 恒 >= 5
      hardAvail: hardAvail,
      softAvail: softAvail,
      safetyBufferUsed: allocBuf,
      usedSafetyBuffer: allocBuf > 0,
      safetyStockUsed: allocBuf > 0 ? '已动用安全库存至硬底线' : '否',
      gapQty: Math.max(d - hardAvail, 0)                        // gap_qty 口径
    };
  }

  // ---------- 特殊需求指定仓：SKU → 允许仓列表 ----------
  function whKey(w) { return String(w == null ? '' : w).trim().toLowerCase(); }
  function buildSpecialMap(items) {
    var m = {};
    (items || []).forEach(function (it) {
      if (!it || !it.sku) return;
      var sku = String(it.sku).trim();
      if (!sku) return;
      var whs = it.warehouses;
      if (typeof whs === 'string') whs = [whs];
      if (!Array.isArray(whs)) whs = [];
      var clean = [];
      whs.forEach(function (w) {
        var s = String(w == null ? '' : w).trim();
        if (s && clean.indexOf(s) < 0) clean.push(s);
      });
      if (!clean.length) return;
      if (!m[sku]) m[sku] = clean;
      else clean.forEach(function (s) { if (m[sku].indexOf(s) < 0) m[sku].push(s); });
    });
    return m;
  }
  function allowedWarehouses(d, specialMap) {
    var raw = (specialMap && specialMap[d.sku]) || d.special_warehouses || [];
    if (typeof raw === 'string') raw = [raw];
    if (!Array.isArray(raw) || !raw.length) return null;   // null = 不限制
    var keys = {};
    raw.forEach(function (w) { keys[whKey(w)] = true; });
    return { raw: raw, keys: keys };
  }

  // ---------- F-04: 选仓（团队默认：单 SKU 优先可用量最充足仓整单满足，不足按可用量降序拆仓，同量仓码升序）----------
  // stockBySku: { sku: [{warehouse_code, warehouse_name, available_qty, ...}] }
  // specialMap: { sku: [允许仓...] }（特殊需求；指定仓不足只记缺口，不换仓）
  // 返回 [{sku, warehouse_code, ..., demand_qty, final_qty, ...allocated字段}] 逐仓独立
  function selectWarehouse(demandRows, stockBySku, specialMap) {
    var lines = [];
    (demandRows || []).forEach(function (d) {
      var sku = String(d.sku || '');
      var dq = Math.max(0, Math.floor(num(d.demand_qty)));
      var allow = allowedWarehouses(d, specialMap);
      var offers = (stockBySku[sku] || []).slice().sort(function (a, b) {
        var ha = Math.max(num(a.available_qty) - ALLOC_CONST.SAFETY_HARD, 0);
        var hb = Math.max(num(b.available_qty) - ALLOC_CONST.SAFETY_HARD, 0);
        return (hb - ha) || String(a.warehouse_code).localeCompare(String(b.warehouse_code));
      });
      // 指定仓过滤放在排序之后：只在允许仓内按可用量降序；绝不回退到其它仓。
      if (allow) offers = offers.filter(function (o) { return !!allow.keys[whKey(o.warehouse_code)]; });
      var remaining = dq;
      if (!offers.length) { // 完全无货 / 指定仓无货：0 分配行，进缺口
        lines.push(Object.assign({}, d, {
          sku: sku, warehouse_code: '', warehouse_name: '', available_qty: 0,
          demand_qty: dq, final_qty: 0, gapQty: dq, usedSafetyBuffer: false,
          safetyStockUsed: '否', status: '未装车',
          reason: allow ? '特殊需求指定仓无库存' : '无库存记录',
          special_restricted: !!allow, special_warehouses: allow ? allow.raw : []
        }));
        return;
      }
      offers.forEach(function (o) {
        if (remaining <= 0) return;
        var a = allocateWithSafety(o.available_qty, remaining);
        var line = Object.assign({}, d, {
          sku: sku,
          warehouse_code: o.warehouse_code,
          warehouse_name: o.warehouse_name || '',
          available_qty: num(o.available_qty),
          snapshot_date: o.snapshot_date || '',
          demand_qty: dq,
          final_qty: a.allocated,
          allocatable_qty: a.hardAvail,
          allocatable_soft: a.softAvail,
          leftover: a.leftover,
          gapQty: a.gapQty,
          usedSafetyBuffer: a.usedSafetyBuffer,
          safetyStockUsed: a.safetyStockUsed,
          status: a.allocated > 0 ? '待凑车' : '未装车',
          special_restricted: !!allow,
          special_warehouses: allow ? allow.raw : []
        });
        lines.push(line);
        remaining = Math.max(0, remaining - a.allocated);
      });
      if (remaining > 0) { // 仍未满足的缺口（允许仓都用尽后；特殊需求不换仓）
        lines.push(Object.assign({}, d, {
          sku: sku, warehouse_code: '', available_qty: 0,
          demand_qty: dq, final_qty: 0, gapQty: remaining,
          usedSafetyBuffer: false, safetyStockUsed: '否',
          status: '未装车',
          reason: allow ? '特殊需求指定仓可分配不足（不换仓）' : '全仓可分配不足',
          special_restricted: !!allow, special_warehouses: allow ? allow.raw : []
        }));
      }
    });
    return lines;
  }

  // ---------- 口径9: 转单归并 ----------
  function pickTempMaster(members) {
    var arr = (members || []).map(function (m) {
      if (typeof m === 'string') return { sku: m, demand_qty: 0 };
      return { sku: m.sku, demand_qty: num(m.demand_qty) };
    });
    arr.sort(function (a, b) { return (b.demand_qty - a.demand_qty) || String(a.sku).localeCompare(String(b.sku)); });
    return arr.length ? String(arr[0].sku) : '';
  }

  function buildTransferIndex(groups) {
    var idx = {};
    (groups || []).forEach(function (g) {
      var gid = String(g.group_id !== undefined ? g.group_id : (g.transfer_group_id || ''));
      // 后端联调兼容：members 缺失时回退读取 g.skus（字符串数组）；元素可为字符串或 {sku,demand_qty}
      var rawMembers = (g.members && g.members.length) ? g.members : (Array.isArray(g.skus) ? g.skus : []);
      var normMembers = (rawMembers || []).map(function (m) {
        if (typeof m === 'string') return { sku: m, demand_qty: 0 };
        return { sku: (m && m.sku) || '', demand_qty: num(m && m.demand_qty) };
      }).filter(function (m) { return !!m.sku; });
      var members = normMembers.map(function (m) { return String(m.sku); });
      // 派生标记：后端显式给 derived/master_derived 时以其布尔值为准，否则才回退 !master_sku
      var derived = (g.derived !== undefined) ? !!g.derived
                  : (g.master_derived !== undefined) ? !!g.master_derived
                  : !g.master_sku;
      var master = g.master_sku ? String(g.master_sku) : pickTempMaster(normMembers);
      var info = {
        transfer_group_id: gid,
        master_sku: master,
        master_derived: derived,
        master_label: derived ? '派生主SKU·待确认' : '',
        members: members
      };
      var all = []; var seen = {};
      [master].concat(members).forEach(function (s) { if (s && !seen[s]) { seen[s] = 1; all.push(String(s)); } });
      all.forEach(function (sku) { idx[sku] = info; });
    });
    return idx;
  }

  // 归并键 = (transfer_group_id, dest_warehouse||'')；无目的仓统一 '__ANY__'
  function groupKey(line, idx) {
    var t = (idx && idx[line.sku]) || {};
    var gid = t.transfer_group_id || line.transfer_group_id || '';
    var dw = line.dest_warehouse || '__ANY__';
    return gid + '||' + dw;
  }

  // 把转单映射写回行；按出货仓分组(<warehouse_code> -> lines)，车不跨仓。
  // 组内多 SKU 账面汇总由后续按仓凑车自然实现（同组同行进入同一候选集）。
  function mergeForTruck(lines, idx, demandBySku) {
    var byWh = {};
    (lines || []).forEach(function (line) {
      var t = (idx && idx[line.sku]) || {};
      var o = cloneLine(line);
      o.transfer_group_id = t.transfer_group_id || o.transfer_group_id || '';
      o.master_sku = t.master_sku || o.sku;
      o.master_derived = !!t.master_derived;
      o.master_label = t.master_label || '';
      o.transfer_group_key = groupKey(o, idx);
      // 尺寸/重量/几何：优先取需求行携带，否则由 product 尺寸表补（demandBySku）
      var dim = (demandBySku && demandBySku[o.sku]) || {};
      ['h', 'w', 'd', 'hs', 'hl', 'pkg_length_in', 'pkg_width_in', 'pkg_height_in',
       'unit_volume_m3', 'unit_gross_weight_lb', 'irregular_short_in', 'irregular_long_in', 'pack_type'].forEach(function (k) {
        if (o[k] === undefined && dim[k] !== undefined) o[k] = dim[k];
      });
      // 统一英寸几何字段（引擎用 h/w/d，底面宽深可旋转）
      o.h = num(o.h !== undefined ? o.h : o.pkg_height_in, 0);
      o.w = num(o.w !== undefined ? o.w : o.pkg_width_in, 0);
      o.d = num(o.d !== undefined ? o.d : o.pkg_length_in, 0);
      var sh = num(o.irregular_short_in !== undefined ? o.irregular_short_in : o.hs, 0);
      var lg = num(o.irregular_long_in !== undefined ? o.irregular_long_in : o.hl, 0);
      o.hs = sh > 0 ? sh : o.h;
      o.hl = lg > 0 ? lg : o.h;
      o.pack_type = o.pack_type || (sh > 0 ? '异形箱' : '标准箱');
      var wh = o.warehouse_code || '__NOWH__';
      (byWh[wh] = byWh[wh] || []).push(o);
    });
    return byWh;
  }

  // 行 -> 引擎 rows（vol 为几何体积 m³，仅用于 3D 摆放/校验，非业务账面体积）
  function toEngineRows(lines, IN3) {
    var k = IN3 || 61023.7441;
    return (lines || []).filter(function (l) { return qtyOf(l) > 0; }).map(function (l) {
      var h = num(l.h), w = num(l.w), d = num(l.d);
      return {
        sku: l.sku, h: h, w: w, d: d,
        hs: num(l.hs) > 0 ? num(l.hs) : h,
        hl: num(l.hl) > 0 ? num(l.hl) : h,
        vol: (h * w * d) / k,
        wt: num(l.unit_gross_weight_lb),
        qty: qtyOf(l)
      };
    });
  }

  function makeCar(truckNo, lines, solve, wh) {
    var bv = bookVol(lines);
    return {
      truck_no: truckNo,
      warehouse_code: wh || (lines[0] && lines[0].warehouse_code) || '',
      lines: cloneLines(lines),
      solve: solve,
      bookVol: r2(bv),
      placedVol: r2(solve ? solve.placedVol : 0),
      placedWt: r2(solve ? solve.placedWt : 0),
      loadRatePct: r2(loadRatePct(bv))
    };
  }

  // ---------- 口径2: 88 硬上限拆车（拆车不砍单，总件数守恒）----------
  // lines: 某仓的候选行(已套安全库存/转单归并)。按 3D 实装体积拆车，超出件数移到同仓下一车。
  function splitOverTruck(lines, opt, ctx) {
    ctx = ctx || {};
    var eng = resolveEngine(ctx.engine);
    var IN3 = eng.IN3_PER_M3 || 61023.7441;
    var EPS = ALLOC_CONST.EPS;
    var MAX = ALLOC_CONST.MAX_PACK_M3, PAY = ALLOC_CONST.PAYLOAD_LB;
    var wh = ctx.warehouse_code || (lines && lines[0] && lines[0].warehouse_code) || 'WH';
    var prefix = ctx.truckPrefix || wh;
    var maxIter = ctx.maxIter || 1000;
    var inQty = sum(lines, qtyOf);

    var cars = [];
    var unplaced = [];          // 单件即超尺寸/超重，无法装车
    var cur = cloneLines(lines);
    var pendingNext = [];
    var truckNo = 0;
    var guard = 0;

    function peel(tailN) {
      // 从 cur 尾部移出 tailN 件到 pendingNext（保留 sku 元数据），原地修改 cur
      var left = tailN;
      for (var i = cur.length - 1; i >= 0 && left > 0; i--) {
        var q = qtyOf(cur[i]);
        if (q <= 0) continue;
        var mv = Math.min(q, left);
        var moved = cloneLine(cur[i]);
        moved.final_qty = mv; moved.qty = mv;
        pendingNext.push(moved);
        cur[i].final_qty = q - mv; cur[i].qty = q - mv;
        left -= mv;
      }
      return tailN - left;
    }
    function estimateMoveN(curLines, res) {
      var boxes = toEngineRows(curLines, IN3);
      var cnt = sum(boxes, function (b) { return b.qty; });
      if (cnt <= 0) return 0;
      var avgVol = sum(boxes, function (b) { return b.vol * b.qty; }) / cnt || 1;
      var avgWt = sum(boxes, function (b) { return b.wt * b.qty; }) / cnt || 1;
      var overVol = Math.max(0, num(res.placedVol) - MAX);
      var overWt = Math.max(0, num(res.placedWt) - PAY);
      var n = Math.max(
        overVol > EPS ? Math.ceil(overVol / avgVol) : 0,
        overWt > EPS ? Math.ceil(overWt / avgWt) : 0,
        num(res.unplacedCount) || 0,
        1
      );
      return Math.min(n, cnt);
    }
    function solveCur() {
      var rows = toEngineRows(cur, IN3);
      return eng.solve(rows, opt);
    }
    function pushCar(res) {
      truckNo += 1;
      var no = prefix + '-' + (truckNo < 10 ? '0' + truckNo : '' + truckNo);
      cars.push(makeCar(no, cur.filter(function (l) { return qtyOf(l) > 0; }), res, wh));
      cur = [];
    }

    while (sum(cur, qtyOf) > 0 && guard++ < maxIter) {
      var res = solveCur();
      var fits = num(res.placedVol) <= MAX + EPS && num(res.placedWt) <= PAY + EPS && num(res.unplacedCount) === 0;
      if (fits) { pushCar(res); cur = pendingNext.slice(); pendingNext = []; continue; }
      if (sum(cur, qtyOf) <= 1) {
        // 单件即超尺寸/超重：不静默放行，进未装车清单
        cur.forEach(function (l) {
          if (qtyOf(l) > 0) unplaced.push(Object.assign({}, l, {
            reason: num(l.unit_gross_weight_lb) > PAY ? '超重待确认' : '超尺寸装不下',
            overLb: Math.max(0, num(l.unit_gross_weight_lb) - PAY)
          }));
        });
        cur = [];
        if (pendingNext.length) { cur = pendingNext.slice(); pendingNext = []; }
        continue;
      }
      var n = estimateMoveN(cur, res);
      var moved = peel(n);
      if (moved <= 0) break; // 防御：无法继续拆分，避免死循环
      // 若 pendingNext 中已有上次移出的件，先归还到 cur 末尾一并重新判定，避免丢失件数
      if (pendingNext.length > 1 || (pendingNext.length === 1 && moved < n)) {
        // 正常情况 pendingNext 为空（每次 fit 后清空）；此处保持件在 pendingNext，下一轮处理
      }
    }
    if (sum(cur, qtyOf) > 0) {
      var lastRes = solveCur();
      pushCar(lastRes);
    }
    // 兜底：把任何遗漏的 pendingNext 作为单独车（件数守恒优先）
    if (pendingNext.length && sum(pendingNext, qtyOf) > 0) {
      var pr = eng.solve(toEngineRows(pendingNext, IN3), opt);
      truckNo += 1;
      var pno = prefix + '-' + (truckNo < 10 ? '0' + truckNo : '' + truckNo);
      cars.push(makeCar(pno, pendingNext, pr, wh));
    }

    var outQty = sum(cars, function (c) { return sum(c.lines, qtyOf); }) + sum(unplaced, qtyOf);
    return {
      cars: cars,
      unplaced: unplaced,
      totalQtyConserved: outQty === inQty,
      inQty: inQty, outQty: outQty
    };
  }

  // ---------- 口径3: 尾车同仓合并/重排 + 三出口（E-01/E-02）----------
  // cars: 同一仓的车数组。返回 {cars, mergeTried, notes}
  function tailCarMerge(cars, ctx) {
    ctx = ctx || {};
    var eng = null, opt = ctx.opt;
    var result = { cars: (cars || []).slice(), mergeTried: false, notes: [], emit: ctx.emit || function () {} };
    var list = result.cars;
    if (list.length < 2) {
      if (list.length === 1) annotateUnderMin(list[0], result);
      return result;
    }
    var last = list[list.length - 1];
    if (num(last.bookVol) + ALLOC_CONST.EPS >= ALLOC_CONST.MIN_BOOK_M3) return result;

    // 尝试同仓合并/重排：把尾车与前一车合并后重新拆车，看能否减少不足车
    var before = num(last.bookVol);
    result.mergeTried = true;
    try {
      eng = resolveEngine(ctx.engine);
      var prev = list[list.length - 2];
      var combined = cloneLines(prev.lines).concat(cloneLines(last.lines));
      var split = splitOverTruck(combined, opt, {
        engine: eng,
        warehouse_code: last.warehouse_code,
        truckPrefix: String(last.truck_no).replace(/-?\d+$/, ''),
        maxIter: ctx.maxIter
      });
      // 采用合并结果（车号沿用前车序号起点）
      list.splice(list.length - 2, 2);
      split.cars.forEach(function (c) { list.push(c); });
      split.unplaced.forEach(function (u) { result.notes.push('合并重排后仍装不下：' + u.sku); });
    } catch (e) {
      result.notes.push('同仓合并重排失败：' + ((e && e.message) || e));
    }
    var afterList = result.cars;
    var analyzed = afterList.map(function (c) {
      var labels = labelForCar(c.bookVol, c.placedVol);
      c.labels = labels;
      c.volume_anomaly_flag = labels.volume_anomaly_flag;
      c.truck_meets_min_cbm = labels.truck_meets_min_cbm;
      c.exits = labels.exits;
      c.needsTwoStepNotes = labels.needsTwoStepNotes;
      c.mergeTried = true;
      return c;
    });
    var newLast = analyzed[analyzed.length - 1];
    result.emit('transfer_merge_try', {
      truck_no: newLast ? newLast.truck_no : '',
      before: before,
      after: newLast ? newLast.bookVol : 0
    });
    result.cars = analyzed;
    analyzed.forEach(function (c) { annotateUnderMin(c, result); });
    return result;
  }

  function annotateUnderMin(car, result) {
    var labels = car.labels || labelForCar(car.bookVol, car.placedVol);
    car.labels = labels;
    car.volume_anomaly_flag = labels.volume_anomaly_flag;
    car.truck_meets_min_cbm = labels.truck_meets_min_cbm;
    car.exits = labels.exits;
    car.needsTwoStepNotes = labels.needsTwoStepNotes;
    if (labels.flags.indexOf(FLAG.BOOK_LOW_PACKED_FULL) >= 0) {
      result.emit('transfer_volume_anomaly', {
        truck_no: car.truck_no, bookVol: car.bookVol, placedVol: car.placedVol,
        type: 'bookLowButPackedFull'
      });
    } else if (labels.flags.indexOf(FLAG.VOLUME_DEVIATION_WARN) >= 0) {
      result.emit('transfer_volume_anomaly', {
        truck_no: car.truck_no, bookVol: car.bookVol, placedVol: car.placedVol,
        type: 'volumeDeviationWarn'
      });
    }
  }

  // ---------- F-13: 三类缺口（互不混算）----------
  function collectGaps(lines, splitResults) {
    var stockGap = [], unplaced = [];
    (lines || []).forEach(function (l) {
      if (qtyOf(l) > 0 && num(l.gapQty) > 0) {
        stockGap.push({
          warehouse_code: l.warehouse_code, sku: l.sku,
          demand_qty: num(l.demand_qty), hardAvail: num(l.allocatable_qty),
          gap_qty: num(l.gapQty),
          reason: l.reason || '', special_restricted: !!l.special_restricted,
          special_warehouses: l.special_warehouses || []
        });
      }
      if (num(l.final_qty) === 0 && qtyOf(l) === 0) {
        unplaced.push({ warehouse_code: l.warehouse_code, sku: l.sku, reason: l.reason || '安全库存不可用/无货',
                        qty: num(l.demand_qty), special_restricted: !!l.special_restricted,
                        special_warehouses: l.special_warehouses || [] });
      }
    });
    (splitResults || []).forEach(function (sr) {
      (sr.unplaced || []).forEach(function (u) {
        unplaced.push({
          warehouse_code: u.warehouse_code || sr.warehouse_code || '',
          sku: u.sku, reason: u.reason || '几何/载重装不下', qty: qtyOf(u),
          pack_short_qty: qtyOf(u)
        });
      });
    });
    return { stockGap: stockGap, unplaced: unplaced };
  }

  function summary(demandRows, allCars, gaps) {
    var demandQty = sum(demandRows, function (d) { return num(d.demand_qty); });
    var reached = (allCars || []).filter(function (c) { return isBookReachable(c.bookVol); }).length;
    return {
      demandQty: demandQty,
      carCount: (allCars || []).length,
      bookReachedCars: reached,
      underMinCars: (allCars || []).length - reached,
      gapItems: gaps.stockGap.length,
      unplacedItems: gaps.unplaced.length,
      safetyUsedRows: sum(demandRows, function (d) { return d.usedSafetyBuffer ? 1 : 0; }),
      specialRestrictedRows: sum(demandRows, function (d) {
        var w = d.special_warehouses;
        return (Array.isArray(w) ? w.length : (w ? 1 : 0)) ? 1 : 0;
      })
    };
  }

  // ---------- 视图/校验辅助 ----------
  function validateData(demand, stock, dims) {
    var errors = [];
    var dimMap = {}; (dims || []).forEach(function (d) { dimMap[String(d.sku)] = d; });
    (demand || []).forEach(function (d, i) {
      if (!d.sku) errors.push('需求第 ' + (i + 1) + ' 行：SKU 为空');
      if (!(num(d.demand_qty) > 0)) errors.push('需求第 ' + (i + 1) + ' 行：数量必须>0');
      if (!dimMap[String(d.sku)]) errors.push('需求第 ' + (i + 1) + ' 行：SKU ' + d.sku + ' 缺尺寸资料');
    });
    (stock || []).forEach(function (s, i) {
      if (!(num(s.available_qty) >= 0)) errors.push('库存第 ' + (i + 1) + ' 行：可用量非法');
    });
    (dims || []).forEach(function (d, i) {
      ['unit_volume_m3', 'unit_gross_weight_lb'].forEach(function (k) {
        if (!(num(d[k]) > 0)) errors.push('尺寸第 ' + (i + 1) + ' 行：' + k + ' 必须>0');
      });
    });
    return { valid: errors.length === 0, errors: errors };
  }

  function buildStockBySku(stock) {
    var m = {};
    (stock || []).forEach(function (s) {
      var k = String(s.sku); (m[k] = m[k] || []).push(cloneLine(s));
    });
    return m;
  }
  function buildDimBySku(dims) {
    var m = {};
    (dims || []).forEach(function (d) { m[String(d.sku)] = cloneLine(d); });
    return m;
  }

  // 人工一键优化(F-18)：调用引擎 autoBalance 削减，标红留痕，原数量不变
  function applyOptimize(car, opt, ctx) {
    ctx = ctx || {};
    var eng = resolveEngine(ctx.engine);
    var rows = toEngineRows(car.lines, eng.IN3_PER_M3 || 61023.7441);
    var r = eng.autoBalance(rows, opt, ctx.maxIter || 30);
    return { car: car, balanced: r, success: !!r.success };
  }

  return {
    ALLOC_CONST: ALLOC_CONST, FLAG: FLAG,
    bookVol: bookVol, bookVolOf: bookVolOf, isBookReachable: isBookReachable, loadRatePct: loadRatePct,
    judge3D: judge3D, judgeAnomaly: judgeAnomaly, anomalyText: anomalyText, labelForCar: labelForCar,
    allocateWithSafety: allocateWithSafety, selectWarehouse: selectWarehouse,
    buildTransferIndex: buildTransferIndex, groupKey: groupKey, mergeForTruck: mergeForTruck,
    toEngineRows: toEngineRows, splitOverTruck: splitOverTruck, tailCarMerge: tailCarMerge,
    collectGaps: collectGaps, summary: summary, validateData: validateData,
    buildStockBySku: buildStockBySku, buildDimBySku: buildDimBySku, buildSpecialMap: buildSpecialMap,
    applyOptimize: applyOptimize,
    utils: { num: num, r2: r2, sum: sum, qtyOf: qtyOf, cloneLine: cloneLine }
  };
});
