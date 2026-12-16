/* ============================================================
 * loadcalc_worker.js —— 3D 装箱 Worker 消息壳
 * 协议:
 *   in : {type:'solve', items:[{sku,l,w,h,weightLb,irregularShort,irregularLong,qty}],
 *         truck:{innerLengthIn:630,innerWidthIn:102,innerHeightIn:110,payloadLimitLb:42000},
 *         engineUrl?:'/static/loadcalc_engine.js?v=...'}
 *   out: {type:'solveResult', ok:true, placedVol, placedWt, placements, strategy,
 *         verify:{outOfBounds,overlaps}, unplacedBySku, scan, boxes, geoM3, allFit}
 *        异常时 ok:false + error,其余字段给安全默认值(结构化结果,不抛未捕获异常)。
 * 载重(42000)与 88 硬上限均不在本壳判定:壳只回传 placedWt/placedVol,由 alloc_adapter 决定。
 * ============================================================ */
'use strict';

var Engine = null;
var loadedUrl = '';

function ensureEngine(url) {
  if (Engine && loadedUrl === url) return true;
  var target = url || '/static/loadcalc_engine.js';
  try {
    if (typeof importScripts === 'function') importScripts(target);
  } catch (e) { /* 交给下方检查 */ }
  // 兼容两种导出名: window.LoadCalcEngine 或 self.Engine
  Engine = (typeof self !== 'undefined' && (self.LoadCalcEngine || self.Engine)) ||
           (typeof window !== 'undefined' && (window.LoadCalcEngine || window.Engine)) || null;
  if (Engine) { loadedUrl = url; return true; }
  return false;
}

function num(v, d) { var n = Number(v); return isFinite(n) ? n : (d || 0); }

// 把 Worker 的 items 映射成引擎 rows（英寸几何 → 引擎 h/w/d + 体积 m³ + 重量 lb）
function toEngineRows(items, IN3) {
  return (items || []).map(function (it) {
    var h = num(it.h, 0), w = num(it.w, 0), l = num(it.l, 0);
    var hs = num(it.irregularShort, 0), hl = num(it.irregularLong, 0);
    return {
      sku: String(it.sku || ''),
      h: h, w: w, d: l,
      hs: hs > 0 ? hs : h,
      hl: hl > 0 ? hl : h,
      vol: (h * w * l) / IN3,       // 单件几何体积(m³)，仅引擎摆放/校验用，非业务账面体积
      wt: num(it.weightLb, 0),
      qty: Math.max(0, Math.floor(num(it.qty, 0)))
    };
  });
}

function emptyResult(err) {
  return {
    type: 'solveResult', ok: false, error: err || '',
    placedVol: 0, placedWt: 0, placements: [], strategy: '无可行解',
    verify: { outOfBounds: [], overlaps: [] },
    unplacedBySku: {}, scan: {}, boxes: [], geoM3: 0, allFit: false,
    totalBoxes: 0, totalVol: 0, totalWt: 0, unplacedCount: 0
  };
}

self.onmessage = function (ev) {
  var msg = ev && ev.data;
  if (!msg || msg.type !== 'solve') {
    self.postMessage(emptyResult('未知消息类型'));
    return;
  }
  try {
    if (!ensureEngine(msg.engineUrl)) {
      self.postMessage(emptyResult('装箱引擎加载失败，请刷新重试'));
      return;
    }
    var truck = msg.truck || {};
    var opt = {
      L: num(truck.innerLengthIn, 630),
      W: num(truck.innerWidthIn, 102),
      H: num(truck.innerHeightIn, 110),
      mode: 'up'
    };
    var rows = toEngineRows(msg.items, Engine.IN3_PER_M3 || 61023.7441);
    var res = Engine.solve(rows, opt);
    var chk = Engine.verify(res.placed, opt.L, opt.W, opt.H);
    var boxes = Engine.buildBoxes(rows);
    self.postMessage({
      type: 'solveResult', ok: true, error: '',
      placedVol: res.placedVol, placedWt: res.placedWt,
      placements: res.placed, strategy: res.strategy,
      verify: { outOfBounds: chk.oob, overlaps: chk.ov },
      unplacedBySku: res.unplacedBySku, scan: res.scan, boxes: boxes,
      geoM3: res.geoM3, allFit: res.allFit,
      totalBoxes: res.totalBoxes, totalVol: res.totalVol, totalWt: res.totalWt,
      unplacedCount: res.unplacedCount, placedCount: res.placedCount
    });
  } catch (e) {
    self.postMessage(emptyResult('装箱计算异常：' + ((e && e.message) || e)));
  }
};

self.onerror = function (e) {
  try { self.postMessage(emptyResult('Worker 脚本错误：' + ((e && e.message) || e))); } catch (_) {}
};
