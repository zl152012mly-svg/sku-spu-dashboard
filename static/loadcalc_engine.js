/* ============================================================
 * 装车测算引擎 V1  (纯前端, 零依赖)
 * 严格 3D 装箱: Maximal-Spaces + 长方体挖减(carve2), 保证无重叠无越界
 * 保守模式: 高固定朝上, 水平面宽深可旋转
 *
 * 【移植说明】本文件内核原样摘自 loadcalc.html 第 217-413 行的 Engine IIFE,
 * 未改动任何算法（Maximal-Spaces / carve 六分 / 5 策略 / verify / orientations）。
 * 文件末尾仅追加一段“统一导出名”包装, 暴露 window.LoadCalcEngine。
 * 载重判断等业务逻辑一律放在 alloc_adapter.js, 本引擎不读 88/42000 等业务口径。
 * ============================================================ */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Engine = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const EPS = 1e-6;
  const IN3_PER_M3 = 61023.7441;

  class Sp {
    constructor(x, y, z, l, w, h) { this.x=x; this.y=y; this.z=z; this.l=l; this.w=w; this.h=h; }
    vol() { return this.l*this.w*this.h; }
  }

  // 严格互斥6分: 从空间sp挖去长方体B(B可能位于内部任意位置)
  function carve(sp, bx, by, bz, bl, bw, bh) {
    const ix0=Math.max(sp.x,bx), iy0=Math.max(sp.y,by), iz0=Math.max(sp.z,bz);
    const ix1=Math.min(sp.x+sp.l,bx+bl), iy1=Math.min(sp.y+sp.w,by+bw), iz1=Math.min(sp.z+sp.h,bz+bh);
    if (ix1-ix0<=EPS || iy1-iy0<=EPS || iz1-iz0<=EPS) return [sp];
    const out=[];
    if (ix0-sp.x>EPS) out.push(new Sp(sp.x,sp.y,sp.z,ix0-sp.x,sp.w,sp.h));
    if (sp.x+sp.l-ix1>EPS) out.push(new Sp(ix1,sp.y,sp.z,sp.x+sp.l-ix1,sp.w,sp.h));
    if (iy0-sp.y>EPS) out.push(new Sp(ix0,sp.y,sp.z,ix1-ix0,iy0-sp.y,sp.h));
    if (sp.y+sp.w-iy1>EPS) out.push(new Sp(ix0,iy1,sp.z,ix1-ix0,sp.y+sp.w-iy1,sp.h));
    if (iz0-sp.z>EPS) out.push(new Sp(ix0,iy0,sp.z,ix1-ix0,iy1-iy0,iz0-sp.z));
    if (sp.z+sp.h-iz1>EPS) out.push(new Sp(ix0,iy0,iz1,ix1-ix0,iy1-iy0,sp.z+sp.h-iz1));
    return out;
  }

  // 异形包裹双高度: 矮边/长边两种"朝上高度"候选; 底面宽深可旋转, 不侧放到第三条边(仍属保守)
  // box.hs = 矮边长, box.hl = 长边长; 缺失时回退到原 h (向后兼容旧数据/test)
  function dedup(arr) {
    const seen=new Set(), out=[];
    for (const o of arr) { const k=o.join(','); if(!seen.has(k)){seen.add(k); out.push(o);} }
    return out;
  }
  function orientations(h, w, d, mode, box) {
    const hs = box && isFinite(box.hs) && box.hs>0 ? box.hs : h;
    const hl = box && isFinite(box.hl) && box.hl>0 ? box.hl : h;
    const heights=[], seenH=new Set();
    for (const hh of [hs,hl]) { const k=Math.round(hh*1000); if(!seenH.has(k)&&hh>0){seenH.add(k); heights.push(hh);} }
    const base=[];
    for (const hh of heights) { base.push([w,d,hh]); base.push([d,w,hh]); }
    if (mode === 'up') return dedup(base);
    // side: 额外允许侧放(6向), 兼容旧模式
    const all=[[w,d,h],[d,w,h],[h,d,w],[h,w,d],[w,h,d],[d,h,w]];
    return dedup(base.concat(all));
  }

  // 单策略装箱: 返回 {placed:[], unplaced:[]}
  function packOnce(boxes, order, opt) {
    const L=opt.L, W=opt.W, H=opt.H, mode=opt.mode||'up';
    const spaces=[new Sp(0,0,0,L,W,H)];
    const placed=[], unplaced=[];
    for (const idx of order) {
      const b=boxes[idx];
      const orients=orientations(b.h,b.w,b.d,mode,b);
      let bestSp=null, bestDims=null, bestKey=null;
      for (const sp of spaces) {
        for (const dims of orients) {
          const bl=dims[0], bw=dims[1], bh=dims[2];
          if (bl<=sp.l+EPS && bw<=sp.w+EPS && bh<=sp.h+EPS) {
            const leftover=sp.vol()-bl*bw*bh;
            const key=[Math.round(leftover*100)/100, sp.z, sp.x, sp.y, sp.l];
            if (bestKey===null || cmpKey(key,bestKey)<0) { bestKey=key; bestSp=sp; bestDims=dims; }
          }
        }
      }
      if (bestSp===null) { unplaced.push(idx); continue; }
      const bl=bestDims[0], bw=bestDims[1], bh=bestDims[2];
      const px=bestSp.x, py=bestSp.y, pz=bestSp.z;
      placed.push({gid:b.gid, sku:b.sku, pos:[r2(px),r2(py),r2(pz)], size:[r2(bl),r2(bw),r2(bh)], vol:b.vol, wt:b.wt});
      const news=[];
      for (const s of spaces) news.push(...carve(s,px,py,pz,bl,bw,bh));
      spaces.length=0;
      for (const s of news) if (s.l>EPS && s.w>EPS && s.h>EPS) spaces.push(s);
    }
    return {placed, unplaced};
  }

  function cmpKey(a,b){ for(let i=0;i<a.length;i++){ if(a[i]<b[i]) return -1; if(a[i]>b[i]) return 1; } return 0; }
  function r2(x){ return Math.round(x*100)/100; }

  // 排序策略
  function strategies(boxes) {
    const n=boxes.length, idxs=[...Array(n).keys()];
    const by=(f)=>[...idxs].sort((a,b)=>f(boxes[b])-f(boxes[a]));
    const bySku=(f)=>[...idxs].sort((a,b)=>{const d=f(boxes[b])-f(boxes[a]); return d!==0?d:boxes[a].sku.localeCompare(boxes[b].sku);});
    return {
      '体积降序': by(b=>b.vol),
      '底面积降序': by(b=>b.w*b.d),
      '最长边降序': by(b=>Math.max(b.h,b.w,b.d)),
      '最小面降序': by(b=>Math.min(b.h,b.w,b.d)),
      'SKU聚合-底面积': bySku(b=>b.w*b.d),
    };
  }

  // 校验: 越界 & 重叠
  function verify(placed, L, W, H) {
    const oob=[], ov=[];
    for (let i=0;i<placed.length;i++){
      const a=placed[i], [x,y,z]=a.pos, [l,w,h]=a.size;
      if(x<-1e-4||y<-1e-4||z<-1e-4||x+l>L+1e-4||y+w>W+1e-4||z+h>H+1e-4) oob.push(a.sku);
      for (let j=i+1;j<placed.length;j++){
        const c=placed[j], [x2,y2,z2]=c.pos, [l2,w2,h2]=c.size;
        const ox=Math.min(x+l,x2+l2)-Math.max(x,x2), oy=Math.min(y+w,y2+w2)-Math.max(y,y2), oz=Math.min(z+h,z2+h2)-Math.max(z,z2);
        if(ox>1e-3&&oy>1e-3&&oz>1e-3) ov.push([a.sku,c.sku,r2(ox),r2(oy),r2(oz)]);
      }
    }
    return {oob, ov};
  }

  // 展开箱体
  function buildBoxes(rows) {
    const boxes=[]; let gid=0;
    for (const r of rows) {
      const qty=Math.max(0, Math.floor(Number(r.qty)||0));
      for (let i=0;i<qty;i++){
        boxes.push({gid:gid++, sku:r.sku, h:r.h, w:r.w, d:r.d,
          hs:(isFinite(r.hs)&&r.hs>0)?r.hs:r.h, hl:(isFinite(r.hl)&&r.hl>0)?r.hl:r.h,
          vol:r.vol, wt:r.wt});
      }
    }
    return boxes;
  }

  // 主测算: 返回最优解(多策略取装下最多且合法)
  function solve(rows, opt) {
    const boxes=buildBoxes(rows);
    const totalVol=boxes.reduce((s,b)=>s+b.vol,0);
    const totalWt=boxes.reduce((s,b)=>s+b.wt,0);
    const totalBoxes=boxes.length;
    const strat=strategies(boxes);
    let best=null;
    const scan={};
    for (const name of Object.keys(strat)) {
      const res=packOnce(boxes, strat[name], opt);
      const chk=verify(res.placed, opt.L, opt.W, opt.H);
      const valid = chk.oob.length===0 && chk.ov.length===0;
      scan[name]={placed:res.placed.length, unplaced:res.unplaced.length, valid, overlaps:chk.ov.length, oob:chk.oob.length};
      if (valid && (best===null || res.placed.length>best.placed.length)) {
        best={...res, strategy:name};
      }
    }
    if (!best) best={placed:[],unplaced:[...Array(totalBoxes).keys()],strategy:'无可行解'};
    const unplacedBySku={};
    for (const i of best.unplaced) { const s=boxes[i].sku; unplacedBySku[s]=(unplacedBySku[s]||0)+1; }
    const placedVol=best.placed.reduce((s,b)=>s+b.vol,0);
    const placedWt=best.placed.reduce((s,b)=>s+b.wt,0);
    const geoM3=opt.L*opt.W*opt.H/IN3_PER_M3;
    return {
      totalBoxes, totalVol, totalWt,
      placed:best.placed, unplaced:best.unplaced, strategy:best.strategy,
      placedCount:best.placed.length, unplacedCount:best.unplaced.length,
      placedVol, placedWt, geoM3,
      fillRate: geoM3>0 ? placedVol/geoM3 : 0,
      allFit: best.unplaced.length===0,
      unplacedBySku, scan,
    };
  }

  // 一键配平: 迭代削减数量直到 allFit。返回新的 rows(副本) 与过程记录
  // 策略: 每轮把"未装下"的件数从其SKU扣减, 重测; 若仍不够则继续; 设迭代上限
  function autoBalance(rows, opt, maxIter) {
    maxIter = maxIter || 30;
    const work = rows.map(r=>({...r}));
    const log=[];
    let last=null;
    for (let it=0; it<maxIter; it++) {
      const r=solve(work, opt);
      last=r;
      if (r.allFit) return {rows:work, result:r, iterations:it, log, success:true};
      const cuts={};
      for (const [sku,n] of Object.entries(r.unplacedBySku)) cuts[sku]=n;
      log.push({iter:it+1, unplaced:r.unplacedCount, cuts:{...cuts}});
      // 扣减: 每个SKU至少留0(允许削到0)
      let changed=false;
      for (const [sku,n] of Object.entries(cuts)) {
        const row=work.find(x=>x.sku===sku);
        if (row && Number(row.qty)>0) {
          const newQty=Math.max(0, Math.floor(Number(row.qty))-n);
          if (newQty!==Number(row.qty)) { row.qty=newQty; changed=true; }
        }
      }
      if (!changed) break;
    }
    return {rows:work, result:last, iterations:maxIter, log, success: last ? last.allFit : false};
  }

  return { solve, autoBalance, buildBoxes, verify, strategies, packOnce, IN3_PER_M3, Sp, carve, orientations };
});

/* ===== 统一导出名（仅包装, 不改上方算法内核） =====
 * 浏览器/Worker: 上面的 IIFE 已把 api 挂到 self.Engine, 这里再挂一份 LoadCalcEngine。
 * Node 测试: 上面的 IIFE 走 module.exports, 本段因无 self/window 直接跳过。 */
(function (g) {
  if (!g) return;
  var api = g.Engine || (typeof module !== 'undefined' && module.exports) || null;
  if (api) g.LoadCalcEngine = api;
})(typeof self !== 'undefined' ? self : (typeof window !== 'undefined' ? window : null));
