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
  // 2026-12-17: 仓库/SKU 比较统一去空白（含全角空格/不换行空格）+小写/大写，
  // 避免人工在特殊清单里填 "kh-la-dcself " 之类大小写/空格差异导致"指定仓无库存"误报。
  function whKey(w) { return String(w == null ? '' : w).replace(/[\s\u3000\u00a0]+/g, '').toLowerCase(); }
  function skuKey(s) { return String(s == null ? '' : s).replace(/[\s\u3000\u00a0]+/g, '').toUpperCase(); }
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
      // 同 SKU 大小写/空格不同（如手输两次）合并为一条，避免后写覆盖先写
      var existKey = null;
      Object.keys(m).forEach(function (k) { if (existKey === null && skuKey(k) === skuKey(sku)) existKey = k; });
      var target = existKey !== null ? existKey : sku;
      if (!m[target]) m[target] = clean.slice();
      else clean.forEach(function (s) { if (m[target].indexOf(s) < 0) m[target].push(s); });
    });
    return m;
  }
  // 先精确命中；未命中再按 SKU 去空白/大小写容错匹配（特殊清单人工录入场景）
  function specialFor(specialMap, sku) {
    if (!specialMap) return [];
    var exact = specialMap[String(sku == null ? '' : sku)];
    if (exact && exact.length) return exact;
    var k = skuKey(sku), keys = Object.keys(specialMap);
    for (var i = 0; i < keys.length; i++) {
      if (skuKey(keys[i]) === k) {
        var v = specialMap[keys[i]];
        if (v && v.length) return v;
      }
    }
    return [];
  }
  function allowedWarehouses(d, specialMap) {
    var raw = specialFor(specialMap, d && d.sku);
    if (!raw || !raw.length) raw = (d && d.special_warehouses) || [];
    if (typeof raw === 'string') raw = [raw];
    if (!Array.isArray(raw) || !raw.length) return null;   // null = 不限制
    var keys = {};
    raw.forEach(function (w) { keys[whKey(w)] = true; });
    return { raw: raw, keys: keys };
  }

  // ---------- F-04: 选仓 ----------
  // 2026-12-17 新增「优先凑满选仓」(opts.preferFill，页面开关默认开)：
  //   目标 = 让尽可能多的调拨需求能从海外仓发走 → 最大化账面≥75方的车数、减少凑不满的车。
  //   做法 = 需求按体积降序处理(大件先当锚点)；每个 SKU 在候选仓里按「对凑车的边际贡献」打分，
  //          优先补满已有但不足75方的车 > 空仓直接成整车 > 新开不足车；同档优先用最小体积补满、
  //          其余按可用量/仓码升序。whLoad 累计的是实际出货SKU(stock_sku)的账面体积，与后续 bookVol 同口径。
  //   特殊需求指定仓仍是硬约束：只在允许仓内打分，不足只记缺口、绝不换仓。
  //   opts.preferFill=false 时完整保留旧逻辑(可用量降序/同量仓码升序)，便于 A/B 对比验收。
  // stockBySku: { sku: [{warehouse_code, warehouse_name, available_qty, ...}] }
  // dimBySku:   { sku: {unit_volume_m3, ...} }（仅 preferFill 使用）
  // 返回 [{sku, warehouse_code, ..., demand_qty, final_qty, ...allocated字段}] 逐仓独立
  function unitVolOf(sku, dimBySku, fallbackSku) {
    var d = (dimBySku && dimBySku[String(sku || '')]) ||
            (dimBySku && dimBySku[String(fallbackSku || '')]) || {};
    var v = num(d.unit_volume_m3);
    if (v > 0) return v;
    var h = num(d.h !== undefined ? d.h : d.pkg_height_in);
    var w = num(d.w !== undefined ? d.w : d.pkg_width_in);
    var l = num(d.d !== undefined ? d.d : d.pkg_length_in);
    if (h > 0 && w > 0 && l > 0) return Math.round((h * w * l) / 61023.7441 * 10000) / 10000;
    return 0;
  }
  function demandVolume(d, dimBySku) {
    return Math.max(0, num(d && d.demand_qty)) * unitVolOf((d && d.sku) || '', dimBySku);
  }
  // 打分：越高越优先。数值分档保证「补满不足车」永远压过「空仓开新车」。
  function fillScore(cur, vol) {
    var MIN = ALLOC_CONST.MIN_BOOK_M3, EPS = ALLOC_CONST.EPS;
    cur = num(cur); vol = num(vol);
    if (!(vol > 0)) return -1e9;
    if (cur > EPS && cur + EPS < MIN) {
      // 该仓已有不满的车：能补满则优先，且优先用最小体积补满(把大件留给能独立成整车的仓)
      return (cur + vol + EPS >= MIN) ? (1e6 - vol) : (5e5 + cur + vol);
    }
    if (cur <= EPS) return (vol + EPS >= MIN) ? (4e5 + vol) : (1e5 + vol); // 空仓：本身够75方才算整车
    return vol;   // 该仓已达标：再加会开新不足车，排最末
  }
  function selectWarehouse(demandRows, stockBySku, specialMap, dimBySku, opts) {
    var preferFill = !!(opts && opts.preferFill);
    var whLoad = {};   // 仓 -> 本轮已累计账面体积（凑车优先模式）
    var rows = (demandRows || []).slice();
    if (preferFill) {
      rows.sort(function (a, b) {
        return (demandVolume(b, dimBySku) - demandVolume(a, dimBySku)) ||
               String((a && a.sku) || '').localeCompare(String((b && b.sku) || ''));
      });
    }
    var lines = [];

    function makeLine(o, a, d, dq, allow) {
      return Object.assign({}, d, {
        sku: String(d.sku || ''),
        // 显式记录「本次实际命中的库存行 SKU」=体积取数来源（转单组各行各取各的）。
        stock_sku: String(o.sku || d.sku || ''),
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
    }
    function makeGap(d, sku, dq, allow, reason, gapQty, code) {
      return Object.assign({}, d, {
        sku: sku, warehouse_code: '', warehouse_name: '', available_qty: 0,
        demand_qty: dq, final_qty: 0, gapQty: (gapQty === undefined ? dq : gapQty),
        usedSafetyBuffer: false, safetyStockUsed: '否', status: '未装车', reason: reason,
        reason_code: code || '',
        // 2026-12-17: 缺口行带上该 SKU 实际有库存的仓分布，供异常页说明「为什么没货/该去哪找货」
        stock_dist: stockDist(sku),
        special_restricted: !!allow, special_warehouses: allow ? allow.raw : []
      });
    }
    function stockDist(sku) {
      var arr = (stockBySku[sku] || []).map(function (o) {
        return { warehouse_code: String(o.warehouse_code || ''), qty: num(o.available_qty) };
      }).filter(function (x) { return x.qty > 0; });
      arr.sort(function (a, b) { return (b.qty - a.qty) || String(a.warehouse_code).localeCompare(String(b.warehouse_code)); });
      return arr;
    }

    rows.forEach(function (d) {
      var sku = String(d.sku || '');
      var dq = Math.max(0, Math.floor(num(d.demand_qty)));
      var allow = allowedWarehouses(d, specialMap);
      // 指定仓过滤：只在允许仓内选；绝不回退到其它仓。
      // 兼容：特殊清单里填仓库编码或仓库名称（warehouse_name）任一匹配即可。
      var offers = (stockBySku[sku] || []).slice().filter(function (o) {
        return !allow || !!allow.keys[whKey(o.warehouse_code)] ||
               (!!o.warehouse_name && !!allow.keys[whKey(o.warehouse_name)]);
      });
      if (!offers.length) { // 完全无货 / 指定仓无货
        lines.push(makeGap(d, sku, dq, allow, allow ? '特殊需求指定仓无库存' : '无库存记录',
          undefined, allow ? 'special_no_stock' : 'no_stock'));
        return;
      }
      var remaining = dq;

      if (!preferFill) {
        // ---- 开关关闭：原逻辑（可用量降序，不足按序拆仓，同量仓码升序）----
        offers.sort(function (a, b) {
          var ha = Math.max(num(a.available_qty) - ALLOC_CONST.SAFETY_HARD, 0);
          var hb = Math.max(num(b.available_qty) - ALLOC_CONST.SAFETY_HARD, 0);
          return (hb - ha) || String(a.warehouse_code).localeCompare(String(b.warehouse_code));
        });
        offers.forEach(function (o) {
          if (remaining <= 0) return;
          var a = allocateWithSafety(o.available_qty, remaining);
          lines.push(makeLine(o, a, d, dq, allow));
          remaining = Math.max(0, remaining - a.allocated);
        });
      } else {
        // ---- 开关开启：凑车优先，每次挑对凑车边际贡献最大的仓 ----
        var used = {}, guard = 0;
        while (remaining > 0 && guard++ <= offers.length) {
          var best = null, bestScore = -Infinity;
          offers.forEach(function (o, i) {
            if (used[i]) return;
            var a = allocateWithSafety(o.available_qty, remaining);
            if (!(a.allocated > 0)) return;
            var wh = o.warehouse_code;
            var vol = a.allocated * unitVolOf(String(o.sku || sku), dimBySku, sku);
            var score = fillScore(num(whLoad[wh]), vol);
            var avail = Math.max(num(o.available_qty) - ALLOC_CONST.SAFETY_HARD, 0);
            var bAvail = best ? best.avail : -1;
            if (score > bestScore + 1e-9 ||
                (Math.abs(score - bestScore) <= 1e-9 &&
                  (avail > bAvail || (avail === bAvail && best && String(wh).localeCompare(String(best.wh)) < 0)))) {
              best = { i: i, o: o, a: a, wh: wh, vol: vol, avail: avail };
              bestScore = score;
            }
          });
          if (!best) break;
          used[best.i] = true;
          lines.push(makeLine(best.o, best.a, d, dq, allow));
          whLoad[best.wh] = num(whLoad[best.wh]) + best.vol;
          remaining = Math.max(0, remaining - best.a.allocated);
        }
      }
      if (remaining > 0) { // 仍未满足的缺口（允许仓都用尽后；特殊需求不换仓）
        lines.push(makeGap(d, sku, dq, allow,
          allow ? '特殊需求指定仓可分配不足（不换仓）' : '全仓可分配不足', remaining,
          allow ? 'special_short' : 'short'));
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
      // 2026-12-17 口径: 体积/毛重/几何一律取「本行实际命中的库存SKU」(stock_sku)在尺寸表的记录。
      // 转单组各行各取各的: 用哪个库存SKU的库存, 就取哪个SKU的体积; 绝不取主SKU、不串用同组其它SKU。
      // 取数优先级: stock_sku(实际出货SKU) → o.sku(需求SKU) → 空; 需求行若自带尺寸则仍优先(人工覆盖)。
      var volSku = String(o.stock_sku || o.sku || '');
      var dim = (demandBySku && demandBySku[volSku]) ||
                (demandBySku && demandBySku[o.sku]) || {};
      o.volume_source_sku = volSku;   // 留痕: 本行体积取自哪个SKU的尺寸记录（便于核对转单）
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
  // 2026-12-17 重写：按 SKU 汇总（一个 SKU 一行），不再按仓/按行重复；
  // 原因写成大白话：写明「指定了哪个仓 / 该SKU实际有库存的仓 / 库存分布」，
  // 让「特殊需求指定仓无库存」这种提示能一眼看出是仓库写错还是货在别的仓。
  // 参数: demandRows 需求行(已带 special_warehouses)、lines 选仓/看板结果、splitResults 拆车结果、
  //       stockBySku 库存索引、specialMap 特殊需求清单
  function collectGaps(demandRows, lines, splitResults, stockBySku, specialMap) {
    var dem = {}, order = [];
    (demandRows || []).forEach(function (d) {
      var sku = String(d.sku || ''); if (!sku) return;
      if (!dem[sku]) { dem[sku] = { sku: sku, demand_qty: 0, special_warehouses: [] }; order.push(sku); }
      dem[sku].demand_qty += Math.max(0, Math.floor(num(d.demand_qty)));
      if (Array.isArray(d.special_warehouses) && d.special_warehouses.length && !dem[sku].special_warehouses.length) {
        dem[sku].special_warehouses = d.special_warehouses.slice();
      }
    });
    var allocBy = {}, allocWh = {}, manualFlag = {};
    (lines || []).forEach(function (l) {
      var sku = String(l.sku || ''); if (!sku) return;
      var q = qtyOf(l);
      if (!allocBy[sku]) { allocBy[sku] = 0; allocWh[sku] = {}; }
      if (q > 0) {
        allocBy[sku] += q;
        var wh = String(l.warehouse_code || '');
        if (wh) allocWh[sku][wh] = num(allocWh[sku][wh]) + q;
      }
      if (l.reason_code === 'manual_short') manualFlag[sku] = true;
    });
    var allWh = {};
    Object.keys(stockBySku || {}).forEach(function (s) {
      (stockBySku[s] || []).forEach(function (o) { var w = whKey(o.warehouse_code); if (w) allWh[w] = true; });
    });
    function fmtDist(dist) {
      return (dist || []).map(function (x) { return x.warehouse_code + ' ' + x.qty + '件'; }).join('、');
    }
    var stockGap = [];
    order.forEach(function (sku) {
      var demand = dem[sku].demand_qty;
      var allocated = allocBy[sku] || 0;
      var gap = Math.max(0, demand - allocated);
      if (gap <= 0) return;
      var allow = allowedWarehouses({ sku: sku, special_warehouses: dem[sku].special_warehouses }, specialMap);
      var offers = (stockBySku && stockBySku[sku]) || [];
      var dist = offers.map(function (o) {
        return { warehouse_code: String(o.warehouse_code || ''), qty: num(o.available_qty) };
      }).filter(function (x) { return x.qty > 0; })
        .sort(function (a, b) { return (b.qty - a.qty) || String(a.warehouse_code).localeCompare(String(b.warehouse_code)); });
      var allowedOffers = allow ? offers.filter(function (o) {
        return !!allow.keys[whKey(o.warehouse_code)] ||
               (!!o.warehouse_name && !!allow.keys[whKey(o.warehouse_name)]);
      }) : offers;
      var allowRaw = allow ? allow.raw : [];
      var allowStr = allowRaw.join('、');
      var unknownAllow = allow ? allowRaw.filter(function (w) { return !allWh[whKey(w)]; }) : [];
      var maxStock = 0;
      offers.forEach(function (o) { maxStock = Math.max(maxStock, num(o.available_qty)); });
      var reason_code, reason_text, reason;
      if (manualFlag[sku]) {
        reason_code = 'manual_short';
        reason = '看板人工分配未满足';
        reason_text = '看板人工分配后仍缺 ' + gap + ' 件（已分配 ' + allocated + ' / 需求 ' + demand +
          '），可在「调拨看板」补足后点「按看板重算凑车」。' +
          (dist.length ? ' 该SKU库存分布：' + fmtDist(dist) + '。' : ' 库存清单里该SKU没有可调拨库存。');
      } else if (allow && !allowedOffers.length) {
        reason_code = 'special_no_stock';
        reason = '特殊需求指定仓无库存';
        reason_text = '特殊需求指定仓「' + allowStr + '」没有该SKU库存；' +
          (dist.length
            ? '该SKU实际有库存的仓：' + fmtDist(dist) + '（特殊需求不自动换仓，如要改仓请修改「特殊需求指定仓清单」）'
            : '库存清单里该SKU没有可调拨库存（已排除 KH-Wayfair-CG 平台仓）') +
          (unknownAllow.length
            ? '；另外指定仓「' + unknownAllow.join('、') + '」不在库存表的仓库列表中，请检查仓库名是否写错'
            : '');
      } else if (allow) {
        reason_code = 'special_short';
        reason = '特殊需求指定仓可分配不足（不换仓）';
        reason_text = '特殊需求指定仓「' + allowStr + '」可调拨库存不足（每仓保留硬底 5 件）；需求 ' + demand +
          ' 件，已调拨 ' + allocated + ' 件，还差 ' + gap + ' 件（不换仓）' +
          (dist.length ? '；库存分布：' + fmtDist(dist) : '');
      } else if (!dist.length) {
        reason_code = 'no_stock';
        reason = '无库存记录';
        reason_text = '库存清单里没有该SKU的可调拨库存（已排除 KH-Wayfair-CG 平台仓）';
      } else if (allocated === 0 && maxStock <= ALLOC_CONST.SAFETY_HARD) {
        reason_code = 'safety_blocked';
        reason = '安全库存不可用/无货';
        reason_text = '该SKU各仓库存都不超过 5 件（安全库存硬底线不可动用）；库存分布：' + fmtDist(dist);
      } else {
        reason_code = 'short';
        reason = '全仓可分配不足';
        reason_text = '全部海外仓合计可调拨量不足（每仓每SKU 保留硬底 5 件）；需求 ' + demand +
          ' 件，已调拨 ' + allocated + ' 件，还差 ' + gap + ' 件；库存分布：' + fmtDist(dist);
      }
      stockGap.push({
        sku: sku, demand_qty: demand, allocated_qty: allocated, gap_qty: gap,
        hardAvail: allocated, reason: reason, reason_code: reason_code, reason_text: reason_text,
        special_restricted: !!allow, special_warehouses: allowRaw,
        stock_dist: dist, unknown_warehouses: unknownAllow,
        alloc_by_wh: allocWh[sku] || {}
      });
    });
    var unplaced = [];
    (splitResults || []).forEach(function (sr) {
      (sr.unplaced || []).forEach(function (u) {
        unplaced.push({
          warehouse_code: u.warehouse_code || sr.warehouse_code || '',
          sku: u.sku, reason: u.reason || '几何/载重装不下', qty: qtyOf(u)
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

  // ---------- 调拨看板（SKU × 仓库矩阵，可人工编辑）----------
  // 2026-12-17 新增：计算完成后生成「需求 SKU × 仓库」的看板模型：
  //   行=需求 SKU（含需求/单件体积/特殊指定仓/各仓原始库存+可调拨上限/上次分配量）
  //   列=该需求涉及到的仓库（有库存或有调拨量），按调拨量、库存量降序。
  // 编辑只改草稿 draft = { sku: { wh: qty } }；点「按看板重算凑车」由 boardToLines 生成 lines 重跑车次。
  // 口径：无库存的仓不可调拨（锁定）；特殊需求指定仓之外的仓不可编辑（锁定）；
  //       单仓可调拨上限 = max(原始库存 − 硬底5, 0)；合计超需求只标红提示、允许继续（用户 2026-12-17 拍板）。
  function buildBoardModel(demandRows, lines, stock, specialMap, dimBySku) {
    var stockIdx = {}, names = {};
    (stock || []).forEach(function (s) {
      var sku = String(s.sku || ''); var wh = String(s.warehouse_code || '');
      if (!sku || !wh) return;
      if (!stockIdx[sku]) stockIdx[sku] = {};
      if (!stockIdx[sku][wh]) stockIdx[sku][wh] = { orig: 0, name: s.warehouse_name || '' };
      stockIdx[sku][wh].orig += num(s.available_qty);
      if (!stockIdx[sku][wh].name && s.warehouse_name) stockIdx[sku][wh].name = s.warehouse_name;
      if (!names[wh] && s.warehouse_name) names[wh] = s.warehouse_name;
    });
    var dem = {}, order = [];
    (demandRows || []).forEach(function (d) {
      var sku = String(d.sku || ''); if (!sku) return;
      if (!dem[sku]) { dem[sku] = { sku: sku, demand_qty: 0 }; order.push(sku); }
      dem[sku].demand_qty += Math.max(0, Math.floor(num(d.demand_qty)));
    });
    var allocBySku = {};
    (lines || []).forEach(function (l) {
      var q = qtyOf(l); if (!(q > 0)) return;
      var sku = String(l.sku || ''); var wh = String(l.warehouse_code || '');
      if (!sku || !wh) return;
      if (!allocBySku[sku]) allocBySku[sku] = {};
      allocBySku[sku][wh] = num(allocBySku[sku][wh]) + q;
    });
    var whStat = {};
    order.forEach(function (sku) {
      var si = stockIdx[sku] || {};
      Object.keys(si).forEach(function (wh) {
        whStat[wh] = whStat[wh] || { alloc: 0, stock: 0 };
        whStat[wh].stock += num(si[wh].orig);
      });
      var as = allocBySku[sku] || {};
      Object.keys(as).forEach(function (wh) {
        whStat[wh] = whStat[wh] || { alloc: 0, stock: 0 };
        whStat[wh].alloc += num(as[wh]);
      });
    });
    var warehouses = Object.keys(whStat).sort(function (a, b) {
      return (whStat[b].alloc - whStat[a].alloc) || (whStat[b].stock - whStat[a].stock) ||
             String(a).localeCompare(String(b));
    });
    var rows = order.map(function (sku) {
      var si = stockIdx[sku] || {};
      var stockQty = {}, hard = {};
      Object.keys(si).forEach(function (wh) {
        stockQty[wh] = num(si[wh].orig);
        hard[wh] = Math.max(stockQty[wh] - ALLOC_CONST.SAFETY_HARD, 0);
      });
      var allow = allowedWarehouses({ sku: sku }, specialMap);
      return {
        sku: sku,
        unit_volume_m3: unitVolOf(sku, dimBySku),
        demand_qty: dem[sku].demand_qty,
        special: allow ? allow.raw.slice() : [],
        allow_keys: allow ? allow.keys : null,
        alloc: allocBySku[sku] || {},
        stock: stockQty,
        hard: hard
      };
    });
    return { warehouses: warehouses, rows: rows, warehouse_stat: whStat, names: names };
  }

  // 草稿 → 行摘要：合计/未满足/超出/每格状态（overStock=超可调拨库存；overDemand=合计超需求）
  function boardSummary(board, draft) {
    var rows = {}, totals = { demand: 0, alloc: 0, gap: 0, excess: 0,
                              overStockCells: 0, lockedCells: 0, overDemandRows: 0 };
    var list = (board && board.rows) || [];
    list.forEach(function (r) {
      var d = (draft && draft[r.sku]) || {};
      var whs = {}, k;
      Object.keys(r.stock || {}).forEach(function (w) { whs[w] = 1; });
      Object.keys(d).forEach(function (w) { whs[w] = 1; });
      var cells = {}, alloc = 0;
      Object.keys(whs).forEach(function (wh) {
        var rawQ = Math.max(0, Math.floor(num(d[wh])));
        var hasStock = Object.prototype.hasOwnProperty.call(r.stock || {}, wh) && num(r.stock[wh]) > 0;
        var locked = !hasStock || !!(r.allow_keys && !r.allow_keys[whKey(wh)]);
        // 锁定仓（特殊需求指定仓之外 / 无库存仓）强制 0，并计违规次数（用于阻止重算）
        var q = locked ? 0 : rawQ;
        if (locked && rawQ > 0) totals.lockedCells++;
        var hard = num((r.hard || {})[wh]);
        var overStock = !locked && q > hard;
        if (overStock) totals.overStockCells++;
        alloc += q;
        cells[wh] = { qty: q, raw_qty: rawQ, locked: locked, overStock: overStock,
                      orig: num((r.stock || {})[wh]), hard: hard };
      });
      var demand = Math.max(0, Math.floor(num(r.demand_qty)));
      var excess = Math.max(0, alloc - demand);
      var gap = Math.max(0, demand - alloc);
      var cellStatus = {}, stockRemain = {};
      Object.keys(cells).forEach(function (wh) {
        var c = cells[wh];
        cellStatus[wh] = c.overStock ? 'overStock'
          : ((c.locked && c.raw_qty > 0) ? 'locked'
            : ((excess > 0 && c.qty > 0) ? 'overDemand' : 'ok'));
        if (c.orig > 0) stockRemain[wh] = Math.max(0, c.orig - c.qty);
      });
      if (excess > 0) totals.overDemandRows++;
      rows[r.sku] = { sku: r.sku, demand: demand, alloc: alloc, gap: gap, excess: excess,
                      cells: cells, cell_status: cellStatus, stock_remain: stockRemain };
      totals.demand += demand; totals.alloc += alloc; totals.gap += gap; totals.excess += excess;
    });
    return { rows: rows, totals: totals, ok: totals.overStockCells === 0 && totals.lockedCells === 0 };
  }

  // 从 lines 生成看板初始草稿（每个需求 SKU 都有键，方便渲染）
  function boardDraftFromLines(board, lines) {
    var draft = {};
    (lines || []).forEach(function (l) {
      var q = qtyOf(l); if (!(q > 0)) return;
      var sku = String(l.sku || ''); var wh = String(l.warehouse_code || '');
      if (!sku || !wh) return;
      if (!draft[sku]) draft[sku] = {};
      draft[sku][wh] = num(draft[sku][wh]) + q;
    });
    ((board && board.rows) || []).forEach(function (r) { if (!draft[r.sku]) draft[r.sku] = {}; });
    return draft;
  }

  // 看板草稿 → 选仓 lines（用于「按看板重算凑车」；字段与 selectWarehouse 输出对齐，下游 merge/split 口径零改动）
  function boardToLines(demandRows, board, draft) {
    var sum = boardSummary(board, draft);
    var demandBySku = {};
    (demandRows || []).forEach(function (d) {
      var sku = String(d.sku || ''); if (!sku) return;
      if (!demandBySku[sku]) demandBySku[sku] = d;
    });
    var names = (board && board.names) || {};
    var lines = [];
    (board.rows || []).forEach(function (r) {
      var sku = r.sku;
      var d = demandBySku[sku] || { sku: sku, demand_qty: r.demand_qty };
      var s = sum.rows[sku] || { cells: {}, alloc: 0, gap: r.demand_qty, demand: r.demand_qty };
      var demand = s.demand;
      Object.keys(s.cells).forEach(function (wh) {
        var c = s.cells[wh];
        if (!(c.qty > 0)) return;
        var orig = c.orig;
        var softAvail = Math.max(orig - ALLOC_CONST.SAFETY_SOFT, 0);
        var usedBuf = c.qty > softAvail;
        lines.push(Object.assign({}, d, {
          sku: sku, stock_sku: sku, warehouse_code: wh, warehouse_name: names[wh] || '',
          available_qty: orig, snapshot_date: d.snapshot_date || '',
          demand_qty: demand, final_qty: c.qty,
          allocatable_qty: c.hard, allocatable_soft: softAvail,
          leftover: Math.max(0, orig - c.qty), gapQty: 0,
          usedSafetyBuffer: usedBuf,
          safetyStockUsed: usedBuf ? '已动用安全库存至硬底线' : '否',
          status: '待凑车',
          special_restricted: !!(r.special && r.special.length),
          special_warehouses: r.special || [],
          manual_board: true
        }));
      });
      if (s.gap > 0) {
        lines.push(Object.assign({}, d, {
          sku: sku, stock_sku: sku, warehouse_code: '', warehouse_name: '', available_qty: 0,
          demand_qty: demand, final_qty: 0, gapQty: s.gap,
          usedSafetyBuffer: false, safetyStockUsed: '否', status: '未装车',
          reason: '看板人工分配未满足需求', reason_code: 'manual_short', stock_dist: [],
          special_restricted: !!(r.special && r.special.length),
          special_warehouses: r.special || []
        }));
      }
    });
    return lines;
  }

  // ---------- 线下凑车表导入（2026-12-17 新增）----------
  // 线下格式：第1列 SKU，后面每两列一组「仓库（编码或名称） + 调拨数量」，可连续多组：
  //   SKU | KH-LA-JD05 | 10 | KH-HOU-4PX | 5 | ...
  // 表头行可有可无（含 SKU/仓库/调拨数量/数量 等字样自动跳过）；合计/小计/总计行跳过。
  // 规则与看板一致：无库存仓 / 特殊指定仓之外的仓不可调拨 → 忽略并报告（不写草稿，避免锁死无输入框）；
  //   单格超可调拨上限（原始库存−硬底5）保留数量并报告，由看板标红阻断重算（用户 2026-12-17 拍板）；
  //   合计超需求保留并报告（看板标红但允许继续）。
  // 返回 { draft, report }；draft 可直接作为看板草稿。
  // 线下凑车表解析（2026-12-18 修复宽表）：支持两种版式
  //   · 宽表(表头带仓库名)：第1列表头 SKU，之后每仓 2 列 —— 表头写仓库名(编码/名称)，
  //     相邻列可写「调拨数量」标签；数据行第1列 SKU，数量写在仓库名列或其相邻「调拨数量」列。
  //     （用户实际表：仓库名 KH-Houston-4PX / KH-LA-DcSelf / KH-LA-GC31 写在表头，
  //       数量写在同名列，右侧「调拨数量」列仅作标签且数据为空）
  //   · 行式(旧口径)：表头只写「仓库1/调拨数量」等泛称，数据行每行「仓库 + 调拨数量」成对列。
  function parseOfflineBoardRows(rows, board, opts) {
    opts = opts || {};
    var rowByKey = {}, rowBySku = {};
    ((board && board.rows) || []).forEach(function (r) {
      rowBySku[r.sku] = r; rowByKey[skuKey(r.sku)] = r;
    });
    // 仓库编码/名称 → 规范编码（忽略大小写与空白；编码优先，其次名称）
    var codeKeys = {}, nameKeys = {};
    ((board && board.warehouses) || []).forEach(function (wh) { codeKeys[whKey(wh)] = wh; });
    ((board && board.rows) || []).forEach(function (r) {
      Object.keys(r.stock || {}).forEach(function (wh) { if (!codeKeys[whKey(wh)]) codeKeys[whKey(wh)] = wh; });
    });
    var names = (board && board.names) || {};
    Object.keys(names).forEach(function (wh) {
      var nm = names[wh];
      if (nm && !nameKeys[whKey(nm)]) nameKeys[whKey(nm)] = wh;
      if (!codeKeys[whKey(wh)]) codeKeys[whKey(wh)] = wh;
    });
    var report = {
      dataRows: 0, matchedRows: 0, cells: 0, zeroIgnored: 0, duplicateCells: 0,
      unknownSkus: [], unknownWarehouses: [], noStockCells: [], lockedCells: [],
      invalidCells: [], overStockCells: [], overDemandSkus: [],
      layout: 'pair', warehouseCols: 0, knownWarehouses: (board && board.warehouses) || []
    };
    var draft = {};
    function toQty(v) {
      if (typeof v === 'number') return Math.floor(isFinite(v) ? v : 0);
      var s = String(v == null ? '' : v).replace(/[,\s\u3000]/g, '');
      if (!s) return 0;
      var x = parseFloat(s);
      return isFinite(x) ? Math.floor(x) : NaN;
    }
    function cellText(v) { return String(v == null ? '' : v).trim(); }
    function isQtyLabel(v) { return /^(调拨数量|调拨数|数量|件数|qty|quantity)$/i.test(cellText(v)); }
    function isGenericWhHeader(v) {
      return /^(仓库|仓库编码|仓库名称|warehouse|warehouse\s*code|warehouse\s*name)(编码|名称)?\d*$/i.test(cellText(v));
    }
    function isHeaderRow(arr) {
      var first = cellText(arr[0]);
      if (/^(sku|sku名称|货号|货品|货品名称|商品|商品名称|产品|产品名称|品名)$/i.test(first)) return true;
      for (var i = 0; i < arr.length; i++) {
        if (/^(仓库|仓库编码|仓库名称|调拨数量|数量|warehouse|qty)$/i.test(cellText(arr[i]))) return true;
      }
      return false;
    }
    function isSummaryRow(arr) { return /^(合计|小计|总计|total)$/i.test(cellText(arr[0])); }
    function isDataRow(arr) {
      if (!Array.isArray(arr)) return false;
      if (!arr.some(function (c) { return cellText(c) !== ''; })) return false;
      return !isHeaderRow(arr) && !isSummaryRow(arr) && cellText(arr[0]) !== '';
    }
    function resolveWh(raw) { var k = whKey(raw); return codeKeys[k] || nameKeys[k] || ''; }
    var src = (rows || []).filter(Array.isArray);
    // 1) 找「表头带仓库名」的宽表（最多看前 12 行；仓库名须能识别或至少是文本而非纯数字/泛称）
    var hdr = null;
    for (var hi = 0; hi < Math.min(src.length, 12); hi++) {
      var harr = src[hi];
      var looksHeader = /^(sku|sku名称|货号|货品|货品名称|商品|商品名称|产品|产品名称|品名)$/i.test(cellText(harr[0]))
        || harr.some(function (c) { return isQtyLabel(c); });
      if (!looksHeader) continue;
      var cols = [];
      for (var j = 1; j < harr.length; j++) {
        var s = cellText(harr[j]);
        if (!s || isQtyLabel(s) || isGenericWhHeader(s) || /^\d+(\.\d+)?$/.test(s)) continue;
        cols.push({ idx: j, raw: s, wh: resolveWh(s) });
      }
      if (cols.length) { hdr = { row: hi, cols: cols }; break; }
    }
    // 2) 每个仓库列自动定位「数量列」：优先看同列，其次看右侧非仓库列（通常是「调拨数量」列）
    if (hdr) {
      var dataRows = src.filter(isDataRow);
      var whColSet = {};
      hdr.cols.forEach(function (c) { whColSet[c.idx] = 1; });
      hdr.cols.forEach(function (c) {
        var cand = [c.idx];
        if (!whColSet[c.idx + 1]) cand.push(c.idx + 1);
        var best = cand[0], bestN = -1;
        cand.forEach(function (ci) {
          var n = 0;
          dataRows.forEach(function (arr) {
            var q = toQty(arr[ci]);
            if (cellText(arr[ci]) !== '' && isFinite(q) && q > 0) n++;
          });
          if (n > bestN) { best = ci; bestN = n; }
        });
        c.qtyIdx = best;
        c.qtyCands = cand;
      });
      report.layout = 'header';
      report.warehouseCols = hdr.cols.length;
    }
    // 3) 单元格校验/落草稿（两种版式共用）
    function addCell(sku, r, whRaw, qtyRaw, resolved) {
      var disp = String(whRaw == null ? '' : whRaw).replace(/\s+/g, ' ').trim();
      var qtyText = cellText(qtyRaw);
      var qty = toQty(qtyRaw);
      // 宽表每个仓库列都会走一次；空白数量格不算「忽略 0 数量」，避免报告数字虚高
      if (qtyText === '' && report.layout === 'header') return;
      if (!disp) {
        if (qtyText !== '' && qty > 0) report.invalidCells.push({ sku: sku, wh: '', raw: qtyText, why: '有数量但仓库为空' });
        return;
      }
      if (!isFinite(qty)) {
        if (qtyText !== '') report.invalidCells.push({ sku: sku, wh: disp, raw: qtyText, why: '数量不是数字' });
        return;
      }
      if (qty <= 0) { report.zeroIgnored++; return; }
      var wh = resolved || resolveWh(disp);
      if (!wh) {
        if (report.unknownWarehouses.indexOf(disp) < 0) report.unknownWarehouses.push(disp);
        return;
      }
      var hasStock = Object.prototype.hasOwnProperty.call(r.stock || {}, wh) && num(r.stock[wh]) > 0;
      if (!hasStock) { report.noStockCells.push({ sku: sku, wh: wh, qty: qty }); return; }
      if (r.allow_keys && !r.allow_keys[whKey(wh)]) { report.lockedCells.push({ sku: sku, wh: wh, qty: qty }); return; }
      if (!draft[sku]) draft[sku] = {};
      if (draft[sku][wh] !== undefined) report.duplicateCells++;
      draft[sku][wh] = num(draft[sku][wh]) + qty;
      report.cells++;
    }
    // 每行先取全局判定的数量列，为空/0 时回退到另一个候选列（兼容同一张表里混用两种列位）
    function pickQty(arr, c) {
      var order = [c.qtyIdx];
      (c.qtyCands || []).forEach(function (ci) { if (ci !== c.qtyIdx) order.push(ci); });
      for (var k = 0; k < order.length; k++) {
        var v = arr[order[k]], q = toQty(v);
        if (cellText(v) !== '' && isFinite(q) && q > 0) return v;
      }
      return arr[c.qtyIdx];
    }
    src.forEach(function (arr, ri) {
      if (hdr && ri === hdr.row) return;
      if (!isDataRow(arr)) return;
      var rawSku = cellText(arr[0]);
      report.dataRows++;
      var r = rowBySku[rawSku] || rowByKey[skuKey(rawSku)];
      if (!r) {
        if (report.unknownSkus.indexOf(rawSku) < 0) report.unknownSkus.push(rawSku);
        return;
      }
      report.matchedRows++;
      var sku = r.sku;
      if (hdr) {
        hdr.cols.forEach(function (c) { addCell(sku, r, c.raw, pickQty(arr, c), c.wh); });
      } else {
        for (var i = 1; i < arr.length; i += 2) addCell(sku, r, arr[i], arr[i + 1], '');
      }
    });
    // 单格超可调拨上限：按「累加后的格子数量」报告（与看板判红同口径，含重复行累加）
    ((board && board.rows) || []).forEach(function (r) {
      var d = draft[r.sku] || {};
      Object.keys(d).forEach(function (wh) {
        var q = num(d[wh]);
        var hard = num((r.hard || {})[wh]);
        if (q > hard) report.overStockCells.push({ sku: r.sku, wh: wh, qty: q, hard: hard, orig: num((r.stock || {})[wh]) });
      });
    });
    // 合计超需求（与看板同口径：超了允许继续，只标红）
    // 2026-12-18: 测算入口覆盖整张线下表时，非需求 SKU 的需求量为 0，跳过这项（否则全是「超需求」噪声）
    if (!opts.skipOverDemand) {
      var sum = boardSummary(board, draft);
      ((board && board.rows) || []).forEach(function (r) {
        var s = sum.rows[r.sku];
        if (s && s.excess > 0) report.overDemandSkus.push({ sku: r.sku, demand: s.demand, alloc: s.alloc, excess: s.excess });
      });
    }
    return { draft: draft, report: report };
  }

  // ---------- 线下凑车表·账面体积测算（2026-12-17 新增，入口2）----------
  // 口径（用户 2026-12-17 拍板）：
  //   · 输入 = 同一份线下凑车表解析出的草稿 { sku: { wh: qty } } + 看板模型（行带 unit_volume_m3 / 仓名）
  //   · 只按「账面体积 = 调拨数量 × 单件体积」模拟装车：逐仓独立、不跨仓混装；
  //   · 每车账面体积 ≤ 88 方（MAX_PACK_M3），整件装不下 → 拆到同仓下一车（单件不拆）；
  //   · 装载率 = 账面体积 ÷ 90 × 100%；账面 ≥75 方 = 达标（起运门槛）；
  //   · 不做 3D 实装、不走转单归并、不算缺口/剩余，也不改当前看板与凑车方案。
  // 返回 { summary:{qty, volume, truckCount, reachedTrucks, underMinTrucks, warehouseCount},
  //        warehouses:[{warehouse_code, name, qty, volume, truckCount, reachedTrucks, underMinTrucks, cars:[...]}],
  //        cars:[{car_no, warehouse_code, book_vol, load_rate_pct, meets_min, qty, items:[...]}],
  //        zeroVolSkus:[sku...] }
  function estimateOfflineBookCars(draft, board, opts) {
    opts = opts || {};
    var MAX = num(opts.maxPackM3, ALLOC_CONST.MAX_PACK_M3);
    var MIN = num(opts.minBookM3, ALLOC_CONST.MIN_BOOK_M3);
    var NOM = num(opts.nominalM3, ALLOC_CONST.NOMINAL_M3);
    var EPS = ALLOC_CONST.EPS;
    var rows = (board && board.rows) || [];
    var byWh = {}, whOrder = [], zeroVol = [];
    rows.forEach(function (r) {
      var d = (draft && draft[r.sku]) || {};
      Object.keys(d).forEach(function (wh) {
        var q = Math.floor(num(d[wh]));
        if (!(q > 0)) return;
        var uv = num(r.unit_volume_m3);
        if (!(uv > 0)) { if (zeroVol.indexOf(r.sku) < 0) zeroVol.push(r.sku); return; }
        if (whOrder.indexOf(wh) < 0) whOrder.push(wh);
        (byWh[wh] = byWh[wh] || []).push({ sku: r.sku, wh: wh, qty: q, unit_volume_m3: uv, vol: q * uv });
      });
    });
    // 仓顺序：按该仓总账面体积降序，同体积按仓码升序
    var whs = whOrder.slice().sort(function (a, b) {
      var va = sum(byWh[a], function (x) { return x.vol; });
      var vb = sum(byWh[b], function (x) { return x.vol; });
      return (vb - va) || String(a).localeCompare(String(b));
    });
    var allCars = [], warehouses = [];
    var totals = { qty: 0, volume: 0, truckCount: 0, reachedTrucks: 0, underMinTrucks: 0, warehouseCount: 0 };
    whs.forEach(function (wh) {
      var items = byWh[wh];
      var cars = [], cur = null;
      function openCar() { cur = { items: [], vol: 0, qty: 0 }; return cur; }
      function closeCar() {
        if (!cur || !cur.items.length) { cur = null; return; }
        var vol = cur.vol;
        var no = cars.length + 1;
        cars.push({
          car_no: wh + '-' + (no < 10 ? '0' + no : '' + no),
          warehouse_code: wh,
          book_vol: r2(vol),
          load_rate_pct: r2(loadRatePct(vol)),
          meets_min: vol + EPS >= MIN,
          qty: cur.qty,
          items: cur.items
        });
        cur = null;
      }
      items.forEach(function (it) {
        var left = it.qty;
        // 单件体积超过整车硬上限：每件单独一车（账面口径如实标记）
        if (it.unit_volume_m3 > MAX + EPS) {
          while (left > 0) {
            openCar();
            cur.items.push({ sku: it.sku, wh: wh, qty: 1, unit_volume_m3: it.unit_volume_m3, vol: it.unit_volume_m3 });
            cur.qty += 1; cur.vol += it.unit_volume_m3; left -= 1;
            closeCar();
          }
          return;
        }
        while (left > 0) {
          if (!cur) openCar();
          var fit = Math.floor((MAX - cur.vol + 1e-6) / it.unit_volume_m3);
          if (fit <= 0) {
            if (cur.items.length) { closeCar(); openCar(); continue; }
            fit = Math.max(1, Math.floor((MAX + 1e-6) / it.unit_volume_m3));
          }
          var put = Math.min(left, fit);
          cur.items.push({ sku: it.sku, wh: wh, qty: put, unit_volume_m3: it.unit_volume_m3, vol: put * it.unit_volume_m3 });
          cur.qty += put; cur.vol += put * it.unit_volume_m3; left -= put;
          if (left > 0) closeCar();   // 本车已装到最大可装件数，余量开同仓下一车
        }
      });
      closeCar();
      var wQty = sum(cars, function (x) { return x.qty; });
      var wRawVol = sum(byWh[wh], function (x) { return x.vol; });
      var wReached = cars.filter(function (x) { return x.meets_min; }).length;
      warehouses.push({
        warehouse_code: wh,
        name: ((board && board.names && board.names[wh]) || ''),
        qty: wQty, volume: r2(wRawVol),
        truckCount: cars.length, reachedTrucks: wReached, underMinTrucks: cars.length - wReached,
        cars: cars
      });
      cars.forEach(function (x) { allCars.push(x); });
      totals.qty += wQty;
      totals.volume += wRawVol;
      totals.truckCount += cars.length;
      totals.reachedTrucks += wReached;
      totals.underMinTrucks += cars.length - wReached;
    });
    totals.volume = r2(totals.volume);
    totals.warehouseCount = warehouses.length;
    return { summary: totals, warehouses: warehouses, cars: allCars, zeroVolSkus: zeroVol };
  }

  // ---------- 视图/校验辅助 ----------
  // 2026-12-17: 校验范围从「全量尺寸表逐行」收窄到「需求实际引用到的 SKU」。
  // 旧实现遍历 15293 行尺寸表，任何无关行缺体积/毛重就整批拒绝计算；
  // 而 unit_volume_m3 只对长宽高齐全的行重算、毛重从不重算，无关行缺值属常态。
  // 新实现只校验需求表引用到的 SKU，并用 SKU 名 + 具体原因报错，便于定位补数。
  function validateData(demand, stock, dims) {
    var errors = [];
    var dimMap = {}; (dims || []).forEach(function (d) { dimMap[String(d.sku)] = d; });
    var checked = {};   // 同一 SKU 多行需求只校验一次尺寸，避免重复报错
    (demand || []).forEach(function (d, i) {
      var sku = String(d.sku || '');
      if (!sku) { errors.push('需求第 ' + (i + 1) + ' 行：SKU 为空'); return; }
      if (!(num(d.demand_qty) > 0)) errors.push('需求第 ' + (i + 1) + ' 行（' + sku + '）：数量必须>0');
      if (checked[sku]) return;
      checked[sku] = 1;
      var dim = dimMap[sku];
      if (!dim) {
        errors.push('需求 SKU ' + sku + '：尺寸表无此 SKU 记录（请检查「SKU尺寸信息」是否漏传/别名不匹配）');
        return;
      }
      if (!(num(dim.unit_volume_m3) > 0))
        errors.push('需求 SKU ' + sku + '：体积必须>0（Length/Width/Height 缺失导致无法计算，请补全尺寸）');
      if (!(num(dim.unit_gross_weight_lb) > 0))
        errors.push('需求 SKU ' + sku + '：毛重必须>0（WeightOz 为空/0，请补全毛重）');
    });
    (stock || []).forEach(function (s, i) {
      if (!(num(s.available_qty) >= 0)) errors.push('库存第 ' + (i + 1) + ' 行：可用量非法');
    });
    return { valid: errors.length === 0, errors: errors, checkedSkus: Object.keys(checked).length };
  }

  function buildStockBySku(stock) {
    var m = {};
    (stock || []).forEach(function (s) {
      var k = String(s.sku); (m[k] = m[k] || []).push(cloneLine(s));
    });
    return m;
  }

  // ---------- 调拨后剩余库存（本次快照，不写回数据源）----------
  // 口径: 剩余 = 原始库存(available_qty) − 本次实际调拨量(qtyOf, 跨所有车累计)。
  // 关键: 同一(SKU,仓)可能被拆车到多行/多车, 必须汇总所有车 qty 后再扣, 不能逐行各扣。
  // stock: 库存清单行(sku/warehouse_code/available_qty, 后端已排除CG平台仓并同仓同SKU求和)
  // cars: 凑车结果(cars[].lines[] 携 sku/stock_sku/warehouse_code/qtyOf)
  // demand: 需求行(用于覆盖"有需求但无库存/未装车"的SKU, 其剩余=原始库存或0)
  function computeRemainingStock(stock, cars, demand) {
    var origBySkuWh = {}, usedBySkuWh = {}, demandSkus = {};
    (stock || []).forEach(function (s) {
      var sku = String(s.sku || ''); if (!sku) return;
      var wh = String(s.warehouse_code || '');
      if (!origBySkuWh[sku]) origBySkuWh[sku] = {};
      origBySkuWh[sku][wh] = num(origBySkuWh[sku][wh]) + num(s.available_qty);
    });
    (cars || []).forEach(function (c) {
      (c.lines || []).forEach(function (l) {
        var sku = String(l.stock_sku || l.sku || ''); if (!sku) return;
        var wh = String(l.warehouse_code || '');
        if (!usedBySkuWh[sku]) usedBySkuWh[sku] = {};
        usedBySkuWh[sku][wh] = num(usedBySkuWh[sku][wh]) + qtyOf(l);
      });
    });
    (demand || []).forEach(function (d) { var s = String(d.sku || ''); if (s) demandSkus[s] = 1; });
    Object.keys(origBySkuWh).forEach(function (s) { demandSkus[s] = 1; });
    var bySkuWh = {}, bySku = {};
    Object.keys(demandSkus).forEach(function (sku) {
      var wo = origBySkuWh[sku] || {}, wu = usedBySkuWh[sku] || {};
      bySkuWh[sku] = {};
      var origTotal = 0, usedTotal = 0, whs = {};
      Object.keys(wo).concat(Object.keys(wu)).forEach(function (wh) { whs[wh] = 1; });
      Object.keys(whs).forEach(function (wh) {
        var o = num(wo[wh]), u = num(wu[wh]);
        origTotal += o; usedTotal += u;
        bySkuWh[sku][wh] = { orig: o, used: u, remain: Math.max(0, o - u) };
      });
      bySku[sku] = { orig: origTotal, used: usedTotal, remain: Math.max(0, origTotal - usedTotal) };
    });
    return { bySkuWh: bySkuWh, bySku: bySku };
  }
  function lookupWhRemaining(info, sku, wh) {
    var r = info && info.bySkuWh && info.bySkuWh[String(sku || '')] && info.bySkuWh[String(sku || '')][String(wh || '')];
    return r ? num(r.remain) : null;   // null=无该仓库存记录
  }
  function lookupSkuRemaining(info, sku) {
    var r = info && info.bySku && info.bySku[String(sku || '')];
    return r ? num(r.remain) : null;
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
    fillScore: fillScore, unitVolOf: unitVolOf, demandVolume: demandVolume,
    buildTransferIndex: buildTransferIndex, groupKey: groupKey, mergeForTruck: mergeForTruck,
    toEngineRows: toEngineRows, splitOverTruck: splitOverTruck, tailCarMerge: tailCarMerge,
    collectGaps: collectGaps, summary: summary, validateData: validateData,
    buildStockBySku: buildStockBySku, buildDimBySku: buildDimBySku, buildSpecialMap: buildSpecialMap,
    computeRemainingStock: computeRemainingStock, lookupWhRemaining: lookupWhRemaining, lookupSkuRemaining: lookupSkuRemaining,
    buildBoardModel: buildBoardModel, boardSummary: boardSummary, boardDraftFromLines: boardDraftFromLines, boardToLines: boardToLines,
    parseOfflineBoardRows: parseOfflineBoardRows,
    estimateOfflineBookCars: estimateOfflineBookCars,
    specialFor: specialFor, whKey: whKey,
    applyOptimize: applyOptimize,
    utils: { num: num, r2: r2, sum: sum, qtyOf: qtyOf, cloneLine: cloneLine }
  };
});
