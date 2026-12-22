# -*- coding: utf-8 -*-
r"""
_verify_alloc.py —— 调拨凑车模块可执行验证脚本（只读，不进 git、不改实现、不 commit/push）
========================================================================================
对应《调拨凑车模块_测试保障方案_V1.1.md》第 5 章 A-01~A-14 共 14 条断言，
另加 2 条联调契约断言（bootstrap 顶层结构 / transfer-groups 分组结构）。

断言口径按测试方案锁定，实现若不符则如实判 FAIL 并给修复建议——不改断言迁就代码。
实现方式：
  · 业务纯函数（A-01~A-08/A-10~A-12 部分）用 Node subprocess 调用真实
    static/alloc_adapter.js 与 loadcalc_engine.js 的 module.exports（最权威）；
  · API 鉴权与联调契约（A-09 / C-01 / C-02）用 Flask test_client 免起服务；
  · ASSET_VER（A-14 部分）复算 app.py 的 _ASSET_FILES 二进制 md5。

回归环境：
  PY=C:/Users/lenovo/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe
  SP=C:/Users/lenovo/.workbuddy/binaries/python/versions/3.13.12.old.18208/Lib/site-packages
  cd deploy && PYTHONPATH="$SP" "$PY" _verify_alloc.py
"""
import os
import sys
import json
import hashlib
import subprocess
from pathlib import Path

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE))
os.chdir(str(BASE))
os.environ.setdefault('STORAGE_MODE', 'json')

NODE = 'node'
ADAPTER_JS = BASE / 'static' / 'alloc_adapter.js'
ENGINE_JS = BASE / 'static' / 'loadcalc_engine.js'

fails = []
passes = []


def ck(aid, name, ok, detail=''):
    tag = 'PASS' if ok else 'FAIL'
    line = '  [%s] %-4s %-46s' % (tag, aid, name)
    if detail:
        line += ' -> ' + str(detail)
    print(line)
    (passes if ok else fails).append((aid, name, detail))


# =====================================================================
# Node 桥：把一段 JS 写到临时文件并 require adapter/engine，输出 JSON 结果
# =====================================================================
def run_node(js_body):
    """node -e 形式执行；js_body 内可直接用 A(adapter)/E(engine)，需自行 console.log(JSON.stringify(...))。"""
    prelude = (
        "var A=require(%s);var E=require(%s);"
        % (json.dumps(str(ADAPTER_JS).replace('\\', '/')),
           json.dumps(str(ENGINE_JS).replace('\\', '/')))
    )
    script = prelude + js_body
    p = subprocess.run([NODE, '-e', script], cwd=str(BASE),
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                       timeout=120)
    out = p.stdout.decode('utf-8', 'replace').strip()
    err = p.stderr.decode('utf-8', 'replace').strip()
    if p.returncode != 0:
        raise RuntimeError('node exit=%s stderr=%s stdout=%s' % (p.returncode, err, out))
    # 取最后一行的 JSON
    last = out.splitlines()[-1] if out else ''
    try:
        return json.loads(last)
    except Exception:
        raise RuntimeError('node 输出非 JSON: %r (stderr=%r)' % (out, err))


print('=' * 78)
print('调拨凑车模块 _verify_alloc.py  (A-01~A-14 + 联调契约 C-01/C-02)')
print('=' * 78)

# ---------------------------------------------------------------------
# A-01 账面主判：bookVol=74.9 -> false / 75.0 -> true；主判字段为 bookVol
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var v749=A.bookVolOf([{final_qty:14.98,unit_volume_m3:5}]);"
        "var v750=A.bookVolOf([{final_qty:15,unit_volume_m3:5}]);"
        "console.log(JSON.stringify({v749:v749,v750:v750,"
        "r749:A.isBookReachable(v749),r750:A.isBookReachable(v750)}));"
    )
    ok = (abs(r['v749'] - 74.9) < 1e-6 and abs(r['v750'] - 75.0) < 1e-6
          and r['r749'] is False and r['r750'] is True)
    ck('A-01', '账面主判 74.9未达标/75.0达标', ok, r)
except Exception as e:
    ck('A-01', '账面主判 74.9未达标/75.0达标', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-02 常量一致性 + 装载率分子=账面÷90（防取实装 / 115.84）
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var c=A.ALLOC_CONST;"
        "console.log(JSON.stringify({nom:c.NOMINAL_M3,mp:c.MAX_PACK_M3,mb:c.MIN_BOOK_M3,"
        "sh:c.SAFETY_HARD,ss:c.SAFETY_SOFT,pay:c.PAYLOAD_LB,"
        "rate90:A.loadRatePct(90),rate80:A.loadRatePct(80)}));"
    )
    ok = (r['nom'] == 90 and r['mp'] == 88 and r['mb'] == 75 and r['sh'] == 5
          and r['ss'] == 10 and r['pay'] == 42000
          and abs(r['rate90'] - 100) < 1e-9 and abs(r['rate80'] - 80/90*100) < 1e-6)
    ck('A-02', '常量与装载率账面÷90', ok, r)
except Exception as e:
    ck('A-02', '常量与装载率账面÷90', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-03 88 硬上限拆车：splitOverTruck 件数守恒、每车 placedVol<=88、不砍单
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var opt={L:630,W:235,H:235};"
        "var lines=[{sku:'X',final_qty:20,unit_volume_m3:5,h:20,w:15,d:15,"
        "unit_gross_weight_lb:100,warehouse_code:'LAX'}];"
        "var res=A.splitOverTruck(lines,opt,{});"
        "var maxv=Math.max(0,Math.max.apply(null,res.cars.map(function(c){return c.placedVol;})));"
        "console.log(JSON.stringify({cons:res.totalQtyConserved,inQty:res.inQty,outQty:res.outQty,"
        "cars:res.cars.length,maxPlacedVol:maxv,"
        "sumQty:res.cars.reduce(function(s,c){return s+c.lines.reduce(function(t,l){return t+A.utils.qtyOf(l);},0);},0)}));"
    )
    ok = (r['cons'] is True and r['inQty'] == r['outQty'] == 20
          and r['sumQty'] == 20 and r['maxPlacedVol'] <= 88 + 1e-6)
    ck('A-03', '88拆车件数守恒/每车<=88/不砍单', ok, r)
except Exception as e:
    ck('A-03', '88拆车件数守恒/每车<=88/不砍单', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-04 双异常：bookLowButPackedFull / volumeDeviationWarn，边界与并存
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var a=A.judge3D(74,88);var b=A.judge3D(76,88);"
        "var c=A.judge3D(100,88);var d=A.judge3D(100,90);"
        "console.log(JSON.stringify({a:a,b:b,c:c,d:d,flag:A.FLAG}));"
    )
    ok = (
        'bookLowButPackedFull' in r['a'] and 'volumeDeviationWarn' in r['a']  # 74/88 双并存
        and 'bookLowButPackedFull' not in r['b']                              # 76/88 不触发E-07
        and 'volumeDeviationWarn' in r['c']                                   # 100/88 偏12%触发
        and 'volumeDeviationWarn' not in r['d']                               # 100/90 偏10%不触发(严格>)
        and r['flag']['BOOK_LOW_PACKED_FULL'] == 'bookLowButPackedFull'
    )
    ck('A-04', '双异常 bookLowButPackedFull/偏差分母严格>10%', ok, r)
except Exception as e:
    ck('A-04', '双异常 bookLowButPackedFull/偏差分母严格>10%', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-05 双标签优先级 + 两步 note 独立留痕（labelForCar 契约）
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var L=A.labelForCar(74,88);"
        "console.log(JSON.stringify(L));"
    )
    primary_ok = (r['primaryLabel'] and r['primaryLabel'].get('code') == 'E-07'
                  and r['primaryLabel'].get('color') == 'red')
    secondary_e01 = any(x.get('code') == 'E-01' and x.get('color') == 'yellow'
                        for x in r['secondaryLabels'])
    ok = (primary_ok and secondary_e01 and r['needsTwoStepNotes'] is True
          and len(r['exits']) == 3)
    ck('A-05', 'E-07红主/E-01黄次/两步留痕/三出口', ok,
       {'primary': r['primaryLabel'], 'secondary': r['secondaryLabels'],
        'needsTwoStepNotes': r['needsTwoStepNotes'], 'exits': r['exits']})
except Exception as e:
    ck('A-05', 'E-07红主/E-01黄次/两步留痕/三出口', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-06 3D 越界/重叠 = 0（引擎 verify + solve.scan 合法）
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var opt={L:630,W:235,H:235};"
        "var rows=[{sku:'A',h:20,w:15,d:15,vol:20*15*15/61023.7441,wt:100,qty:30}];"
        "var s=E.solve(rows,opt);"
        "var chk=E.verify(s.placed,opt.L,opt.W,opt.H);"
        "var allScanValid=Object.keys(s.scan).every(function(k){return s.scan[k].valid;});"
        "console.log(JSON.stringify({oob:chk.oob.length,ov:chk.ov.length,"
        "placed:s.placedCount,strategies:Object.keys(s.scan).length,allValid:allScanValid,"
        "scan:s.scan}));"
    )
    ok = (r['oob'] == 0 and r['ov'] == 0 and r['placed'] == 30
          and r['strategies'] == 5 and r['allValid'] is True)
    ck('A-06', '引擎越界=0/重叠=0/5策略合法', ok,
       {'oob': r['oob'], 'ov': r['ov'], 'placed': r['placed'],
        'strategies': r['strategies'], 'allValid': r['allValid']})
except Exception as e:
    ck('A-06', '引擎越界=0/重叠=0/5策略合法', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-07 安全库存：soft=stock-10 / hard=stock-5 / 硬底不可破 / usedSafetyBuffer
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var f=function(s,d){var a=A.allocateWithSafety(s,d);return {al:a.allocated,"
        "lo:a.leftover,ub:a.usedSafetyBuffer,ss:a.safetyStockUsed,gq:a.gapQty};};"
        "console.log(JSON.stringify({c153:f(15,3),c158:f(15,8),c75:f(7,5),c5:f(5,10),"
        "c138:f(13,8),c3022:f(30,22)}));"
    )
    a = r['c153']; b = r['c158']; c = r['c75']; d = r['c5']; e = r['c138']; g = r['c3022']
    ok = (
        a['al'] == 3 and a['ub'] is False and a['ss'] == '否' and a['lo'] == 12   # 15/3
        and b['al'] == 8 and b['ub'] is True and b['ss'] == '已动用安全库存至硬底线' and b['lo'] == 7  # 15/8
        and c['al'] == 2 and c['gq'] == 3 and c['lo'] == 5                          # 7/5
        and d['al'] == 0 and d['lo'] == 5                                            # 5/x
        and e['al'] == 8 and e['lo'] == 5                                            # 13/8
        and g['al'] == 22 and g['lo'] == 8                                           # 30/22
        and all(x['lo'] >= 5 for x in r.values())                                    # 硬底
    )
    ck('A-07', '安全库存 soft/hard/硬底/动用标记', ok, r)
except Exception as e:
    ck('A-07', '安全库存 soft/hard/硬底/动用标记', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-08 转单归并：分组键=(组,目的仓)、__ANY__、跨目的仓不混凑、派生主SKU
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var groups=[{group_id:'G1',skus:['SKU-A','SKU-B','SKU-C'],derived:true,"
        "master_sku:'SKU-A'}];"
        "var idx=A.buildTransferIndex(groups);"
        "var g1=A.groupKey({sku:'SKU-A',dest_warehouse:'LAX'},idx);"
        "var g2=A.groupKey({sku:'SKU-B',dest_warehouse:'SFO'},idx);"
        "var g3=A.groupKey({sku:'SKU-C'},idx);"
        "var pick=A.buildTransferIndex([{group_id:'G2',members:['Z','B','A'],derived:true}]);"
        "console.log(JSON.stringify({g1:g1,g2:g2,g3:g3,"
        "derived:idx['SKU-B'].master_derived,label:idx['SKU-B'].master_label,"
        "master:idx['SKU-B'].master_sku,tempMaster:pick['A'].master_sku}));"
    )
    ok = (r['g1'] == 'G1||LAX' and r['g2'] == 'G1||SFO' and r['g3'] == 'G1||__ANY__'
          and r['g1'] != r['g2']  # 同组跨目的仓不混凑
          and r['derived'] is True and '派生主SKU' in r['label'] and r['master'] == 'SKU-A'
          and r['tempMaster'] == 'A')  # 无需求量时 SKU 升序取首
    ck('A-08', '转单分组键/__ANY__/不混凑/派生主SKU', ok, r)
except Exception as e:
    ck('A-08', '转单分组键/__ANY__/不混凑/派生主SKU', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-09 admin 放行 + sub/anon 403（Flask test_client，5 个接口）
# ---------------------------------------------------------------------
api_ok = False
api_detail = {}
try:
    import app as main_app
    import auth
    HDR = {'X-Auth-Token': auth.AUTH_TOKEN}
    apis = ['/alloc/api/bootstrap', '/alloc/api/transfer-groups']
    # 三种角色各用独立 client，避免 Flask session 串扰（admin token 会污染同 client 后续请求）
    admin_client = main_app.app.test_client()
    admin_codes = {p: admin_client.get(p, headers=HDR).status_code for p in apis}
    anon_client = main_app.app.test_client()
    anon_codes = {p: anon_client.get(p).status_code for p in apis}
    sub_client = main_app.app.test_client()
    with sub_client.session_transaction() as sess:
        sess['role'] = 'sub'
    sub_codes = {p: sub_client.get(p).status_code for p in apis}
    api_detail = {'admin': admin_codes, 'anon': anon_codes, 'sub': sub_codes}
    api_ok = (all(c == 200 for c in admin_codes.values())
              and all(c == 403 for c in anon_codes.values())
              and all(c == 403 for c in sub_codes.values()))
    ck('A-09', 'admin放行/sub与anon全403', api_ok, api_detail)
except Exception as e:
    ck('A-09', 'admin放行/sub与anon全403', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-10 导出 4 sheet（2026-12-17 用户拍板精简：调拨看板/调拨明细/凑车明细/参数快照）
#   旧口径「5 sheet + 30 列复杂主表 + 7 个中英并列列头」随用户本次要求作废，断言同步改口径。
# ---------------------------------------------------------------------
try:
    appjs = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    need_sheets = ['调拨看板', '调拨明细', '凑车明细', '参数快照']
    sheet_hits = {sh: (("'%s'" % sh) in appjs) for sh in need_sheets}
    builders = all(('function build%sSheet' % n) in appjs for n in ('Board', 'Detail', 'Cars', 'Param'))
    called = all(('build%sSheet(wb, res)' % n) in appjs for n in ('Board', 'Detail', 'Cars', 'Param'))
    old_complex_gone = ('人工优化削减数量(optimize_reduce_qty)' not in appjs
                        and 'function buildMainSheet' not in appjs
                        and 'function buildRemainingSheet' not in appjs)
    board_cols = ('本仓调拨数量' in appjs and '本仓原始库存' in appjs
                  and '调拨后本仓剩余' in appjs and '该SKU未满足数量' in appjs
                  and '调拨后海外仓总剩余' in appjs)
    ok = all(sheet_hits.values()) and builders and called and old_complex_gone and board_cols
    ck('A-10', '导出4表(看板/明细/凑车/参数)+去复杂主表', ok,
       {'sheets': sheet_hits, 'builders': builders, 'called': called,
        'oldComplexRemoved': old_complex_gone, 'detailCols': board_cols})
except Exception as e:
    ck('A-10', '导出4表(看板/明细/凑车/参数)+去复杂主表', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-11 不跨仓混装：mergeForTruck 按仓分桶，每车单一仓
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var idx=A.buildTransferIndex([]);"
        "var lines=[{sku:'S1',final_qty:8,warehouse_code:'LAX',unit_volume_m3:5,h:20,w:15,d:15},"
        "{sku:'S1',final_qty:8,warehouse_code:'SFO',unit_volume_m3:5,h:20,w:15,d:15}];"
        "var byWh=A.mergeForTruck(lines,idx,{});"
        "var keys=Object.keys(byWh);"
        "var eachSingleWarehouse=keys.every(function(k){return byWh[k].every(function(l){return (l.warehouse_code||'__NOWH__')===k;});});"
        "console.log(JSON.stringify({keys:keys,count:keys.length,eachSingle:eachSingleWarehouse,"
        "tgroup:byWh['LAX'][0].transfer_group_key}));"
    )
    ok = (r['count'] == 2 and set(r['keys']) == {'LAX', 'SFO'} and r['eachSingle'] is True)
    ck('A-11', '不跨仓混装(按仓分桶)', ok, r)
except Exception as e:
    ck('A-11', '不跨仓混装(按仓分桶)', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-12 尾车同仓合并 + 三出口（tailCarMerge emit transfer_merge_try）
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var eng=E;var opt={L:630,W:235,H:235};var emits=[];"
        "var mk=function(no,bv){var q=Math.max(1,Math.round(bv/5));"
        "var solverows=[{sku:'S',h:20,w:15,d:15,vol:bv,wt:100,qty:q}];"
        "return {truck_no:no,warehouse_code:'LAX',bookVol:bv,placedVol:bv,"
        "lines:[{sku:'S',final_qty:q,h:20,w:15,d:15,unit_volume_m3:5,unit_gross_weight_lb:100}],"
        "solve:eng.solve(solverows,opt)};};"
        # 两车都不足75且合并后总账面仍<75：80?不，用30+40=70<75，确保合并后仍不足 -> 标黄三出口
        "var res=A.tailCarMerge([mk('LAX-01',30),mk('LAX-02',40)],"
        "{engine:eng,opt:opt,emit:function(k,v){emits.push(k);}});"
        "var last=res.cars[res.cars.length-1];"
        "console.log(JSON.stringify({mergeTried:res.mergeTried,emits:emits,"
        "exits:last.exits,underMin:last.truck_meets_min_cbm,lastBook:last.bookVol}));"
    )
    ok = ('transfer_merge_try' in r['emits'] and len(r['exits']) == 3
          and '不足起运量' in r['underMin'])
    ck('A-12', '尾车同仓合并+三出口+merge埋点', ok, r)
except Exception as e:
    ck('A-12', '尾车同仓合并+三出口+merge埋点', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-13 载重硬校验：单件超 42000lb 进未装车、超重放行=0
# ---------------------------------------------------------------------
try:
    r = run_node(
        "var opt={L:630,W:235,H:235};"
        "var lines=[{sku:'HEAVY',final_qty:1,unit_volume_m3:5,h:20,w:15,d:15,"
        "unit_gross_weight_lb:45000,warehouse_code:'LAX'}];"
        "var res=A.splitOverTruck(lines,opt,{});"
        "var carWt=res.cars.reduce(function(s,c){return s+c.lines.reduce(function(t,l){"
        "return t+A.utils.num(l.unit_gross_weight_lb)*A.utils.qtyOf(l);},0);},0);"
        "console.log(JSON.stringify({cars:res.cars.length,unplaced:res.unplaced.length,"
        "reason:res.unplaced[0]&&res.unplaced[0].reason,cons:res.totalQtyConserved,"
        "carWt:carWt}));"
    )
    ok = (r['cars'] == 0 and r['unplaced'] >= 1
          and r['reason'] == '超重待确认' and r['carWt'] <= 42000)
    ck('A-13', '载重硬校验超重放行=0', ok, r)
except Exception as e:
    ck('A-13', '载重硬校验超重放行=0', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# A-14 ASSET_VER 文件 raw md5 复算一致 + 引擎对拍内核零改痕迹
# （2026-12-22 新增日常待办模块 todo_app/index.html，版本号文件数 12 → 13）
# ---------------------------------------------------------------------
try:
    import app as main_app
    files = list(main_app._ASSET_FILES)
    h = hashlib.md5()
    for rel in files:
        h.update(rel.encode('utf-8'))
        with open(BASE / rel, 'rb') as f:
            h.update(f.read())
    want = '%s-%s' % ((BASE / 'ASSET_VERSION').read_text(encoding='utf-8').strip().splitlines()[0],
                      h.hexdigest()[:8])
    n_asset = len(files)
    n_alloc = len([x for x in files if 'alloc' in x or 'loadcalc' in x])
    md5_ok = (n_asset == 13 and n_alloc == 5 and want == main_app.ASSET_VER)
    # 团长裁定③：admin GET /alloc/ 必须 200、body 不含 '{{ ASSET_VER }}' 字面量、含真实版本号
    import auth
    page_client = main_app.app.test_client()
    page = page_client.get('/alloc/', headers={'X-Auth-Token': auth.AUTH_TOKEN})
    text = page.get_data(as_text=True)
    jinja_ok = (page.status_code == 200
                and '{{ ASSET_VER }}' not in text
                and main_app.ASSET_VER in text)
    ok = md5_ok and jinja_ok
    ck('A-14', 'ASSET_VER 13文件raw复算一致', ok,
       {'fileCount': n_asset, 'allocFiles': n_alloc,
        'want': want, 'got': main_app.ASSET_VER,
        'pageStatus': page.status_code, 'jinjaRendered': '{{ ASSET_VER }}' not in text,
        'realVerInPage': main_app.ASSET_VER in text})
except Exception as e:
    ck('A-14', 'ASSET_VER 12文件raw复算一致', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# C-01 联调契约：bootstrap 顶层 demand/stock/dims 为 {ready,count,rows,updated_at} 且 rows 非空结构正确
# 团长裁定②：用 tempfile 造三张最小 xlsx + monkeypatch _locate_slot，使 rows 非空；不写 na_data/共享数据。
# ---------------------------------------------------------------------
try:
    import tempfile
    import openpyxl
    import app as main_app
    import auth
    import alloc_routes

    _tmpdir = tempfile.TemporaryDirectory()
    _slots = {
        'alloc_demand': (['sku', '数量', '目的仓'], [['TEST-SKU', 10, 'LAX']]),
        'alloc_stock':  (['仓库', 'SKU', '可用量'], [['LAX', 'TEST-SKU', 30]]),
        'alloc_dims':   (['sku', '包装长', '包装宽', '包装高', '单件体积', '包装毛重'],
                         [['TEST-SKU', 20, 15, 15, 5, 100]]),
    }
    _paths = {}
    for slot, (header, body_rows) in _slots.items():
        fp = os.path.join(_tmpdir.name, slot + '.xlsx')
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(header)
        for row in body_rows:
            ws.append(row)
        wb.save(fp)
        _paths[slot] = fp

    _orig_locate = alloc_routes._locate_slot

    def _fake_locate(slot):
        if slot in _paths:
            return _paths[slot], {'found': True, 'name': slot + '.xlsx',
                                  'modified': '2026-01-01 00:00:00', 'error': ''}
        return _orig_locate(slot)

    alloc_routes._locate_slot = _fake_locate
    try:
        client = main_app.app.test_client()
        HDR = {'X-Auth-Token': auth.AUTH_TOKEN}
        resp = client.get('/alloc/api/bootstrap', headers=HDR)
        body = resp.get_json(silent=True) or {}
    finally:
        alloc_routes._locate_slot = _orig_locate

    top_ok = all(k in body for k in ('demand', 'stock', 'dims'))
    shape_ok = False
    rows_ok = False
    fields_ok = False
    detail = {'status': resp.status_code, 'topKeys': sorted(body.keys())}
    if top_ok:
        shape_ok = all(
            all(k in body[s] for k in ('ready', 'count', 'rows', 'updated_at'))
            for s in ('demand', 'stock', 'dims')
        )
        rows_ok = all(
            isinstance(body[s].get('rows'), list) and len(body[s]['rows']) > 0
            and isinstance(body[s]['rows'][0], dict)
            and body[s].get('ready') is True and body[s].get('count', 0) > 0
            for s in ('demand', 'stock', 'dims')
        )
        # 字段归一正确性：别名映射命中后应拿到统一字段名
        fields_ok = (
            'sku' in body['demand']['rows'][0] and 'demand_qty' in body['demand']['rows'][0]
            and 'dest_warehouse' in body['demand']['rows'][0]
            and 'warehouse_code' in body['stock']['rows'][0]
            and 'available_qty' in body['stock']['rows'][0]
            and 'unit_volume_m3' in body['dims']['rows'][0]
        ) if shape_ok and rows_ok else False
        detail['shapes'] = {s: {k: body[s].get(k) for k in ('ready', 'count', 'rows', 'updated_at')}
                            for s in ('demand', 'stock', 'dims')}
        detail['sample_rows'] = {s: body[s]['rows'][0] for s in ('demand', 'stock', 'dims')} if rows_ok else None
        detail['note'] = 'tempfile 造三槽最小xlsx + monkeypatch _locate_slot；未写 na_data/共享数据'
    ck('C-01', 'bootstrap顶层demand/stock/dims契约', (top_ok and shape_ok and rows_ok and fields_ok), detail)
except Exception as e:
    ck('C-01', 'bootstrap顶层demand/stock/dims契约', False, 'EXC %s' % e)

# ---------------------------------------------------------------------
# C-02 联调契约：transfer-groups 每组含 members 与 derived=true
# ---------------------------------------------------------------------
try:
    import app as main_app
    import auth
    client = main_app.app.test_client()
    HDR = {'X-Auth-Token': auth.AUTH_TOKEN}
    resp = client.get('/alloc/api/transfer-groups', headers=HDR)
    body = resp.get_json(silent=True) or {}
    groups = body.get('groups', [])
    avail = body.get('available')
    detail = {'status': resp.status_code, 'available': avail, 'count': body.get('count'),
              'groupKeys': [sorted(g.keys()) for g in groups[:3]]}
    if avail and groups:
        ok = all('members' in g and g.get('derived') is True for g in groups)
    else:
        # 转单表未就绪时按降级口径（available=false, groups=[]）判通过，但标注数据未就绪
        ok = (avail is False and groups == [])
        detail['note'] = '转单表未就绪，按无转单关系降级（契约要求 members/derived 无法验证）'
    ck('C-02', 'transfer-groups每组members+derived', ok, detail)
except Exception as e:
    ck('C-02', 'transfer-groups每组members+derived', False, 'EXC %s' % e)

# =====================================================================
# D 系列（2026-12-16 数据源共享化口径）
# =====================================================================
try:
    import alloc_routes as AR
    import tempfile
    # D-01: 需求表「调拨需求量」别名命中（上传失败根因）
    dq_alias = AR.HEADER_ALIASES['alloc_demand']['demand_qty']
    ok = '调拨需求量' in dq_alias
    ck('D-01', '需求表别名含「调拨需求量」', ok, {'aliases': dq_alias})

    # D-02: 库存槽读共享卡 + 排除平台仓 KH-Wayfair-CG + 同仓同SKU求和
    stock_rows = [
        {'sku': 'S1', 'warehouse_code': 'KH-Wayfair-CG', 'available_qty': 100},
        {'sku': 'S1', 'warehouse_code': 'US-LAX', 'available_qty': 8},
        {'sku': 'S1', 'warehouse_code': 'US-LAX', 'available_qty': 3},
        {'sku': 'S1', 'warehouse_code': 'US-NJ', 'available_qty': 12},
    ]
    pstock = AR._postprocess_rows('alloc_stock', stock_rows)
    lax = [r for r in pstock if r['warehouse_code'] == 'US-LAX']
    ok = (len(pstock) == 2
          and not any('wayfair' in r['warehouse_code'].lower() for r in pstock)
          and lax and lax[0]['available_qty'] == 11)
    ck('D-02', '库存排除CG平台仓+同仓同SKU求和', ok,
       {'source': AR._SLOT_SOURCE_ID.get('alloc_stock'),
        'rows': [(r['warehouse_code'], r['available_qty']) for r in pstock]})

    # D-03: 尺寸槽读共享CSV卡 + 高边=Height/矮边=Height(矮) + 体积按公式
    txt = ('内部ID,SKU,Name,WeightOz,Length,Width,Height,Height(矮),单个汇总体积,单个SKU包装数,周长计算(供参考)\n'
           '525324,ACC1276,Hadri,123.48,25,35,16,16,0.229,1,117\n'
           '525325,ACC1277,Test,10.5,10,20,12,8,0.05,1,60\n')
    tf = tempfile.NamedTemporaryFile('wb', suffix='.csv', delete=False)
    tf.write(txt.encode('gbk')); tf.close()
    try:
        rows, hdr, hits = AR._read_xlsx_rows(tf.name, AR.HEADER_ALIASES['alloc_dims'])
        post = AR._postprocess_rows('alloc_dims', rows)
        ok = (hits == 8
              and AR._SLOT_SOURCE_ID.get('alloc_dims') == 'sku_dims'
              and post[0]['unit_volume_m3'] == round(25 * 35 * 16 * 0.0000163871, 4)
              and post[0]['irregular_long_in'] == 16 and post[0]['irregular_short_in'] == 16
              and post[1]['irregular_short_in'] == 8 and post[1]['irregular_long_in'] == 12)
        ck('D-03', '尺寸读共享CSV+高矮边+体积公式', ok,
           {'source': AR._SLOT_SOURCE_ID.get('alloc_dims'), 'alias_hits': hits,
            'row0_vol': post[0]['unit_volume_m3'], 'row1_short': post[1]['irregular_short_in']})
    finally:
        os.unlink(tf.name)

    # D-04: 新品侧 load_inventory 多仓求和(含CG仓)
    import inspect
    src = inspect.getsource(__import__('na.process_script', fromlist=['load_inventory']).load_inventory)
    ok = ('inventory.get(sku, 0) +' in src) and ('跨仓累加' in src)
    ck('D-04', '新品库存读多仓求和(含CG)', ok, {'has_accumulate': 'inventory.get(sku, 0) +' in src})
except Exception as e:
    ck('D-01~D-04', '数据源共享化断言执行异常', False, 'EXC %s' % e)

# =====================================================================
# E 系列（2026-12-16 特殊需求指定仓：多仓/不换仓/自动清空/鉴权）
# =====================================================================
try:
    # E-01: 指定仓过滤——只在允许仓选，不允许仓有货也不取
    r = run_node(
        "var stock={A:[{sku:'A',warehouse_code:'LAX',available_qty:30},"
        "{sku:'A',warehouse_code:'SFO',available_qty:20}]};"
        "var sm=A.buildSpecialMap([{sku:'A',warehouses:['SFO']}]);"
        "var lines=A.selectWarehouse([{sku:'A',demand_qty:10}],stock,sm);"
        "console.log(JSON.stringify({keys:Object.keys(sm),wh:lines.map(function(x){return x.warehouse_code;}),"
        "qty:lines.map(function(x){return x.final_qty;}),restricted:lines[0]&&lines[0].special_restricted}));"
    )
    ok = (r['keys'] == ['A'] and r['wh'] == ['SFO'] and r['qty'] == [10]
          and r['restricted'] is True)
    ck('E-01', '特殊需求只在指定仓选仓', ok, r)
except Exception as e:
    ck('E-01', '特殊需求只在指定仓选仓', False, 'EXC %s' % e)

try:
    # E-02: 指定仓无货/不足只记缺口、不回退其它仓
    r = run_node(
        "var stock={A:[{sku:'A',warehouse_code:'LAX',available_qty:30},"
        "{sku:'A',warehouse_code:'SFO',available_qty:20}]};"
        "var none=A.selectWarehouse([{sku:'A',demand_qty:10}],stock,"
        "A.buildSpecialMap([{sku:'A',warehouses:['NYX']}]));"
        "var short=A.selectWarehouse([{sku:'A',demand_qty:100}],stock,"
        "A.buildSpecialMap([{sku:'A',warehouses:['SFO']}]));"
        "console.log(JSON.stringify({none:none.map(function(x){return {r:x.reason||'',g:x.gapQty,w:x.warehouse_code};}),"
        "short:short.map(function(x){return {r:x.reason||'',g:x.gapQty,w:x.warehouse_code,q:x.final_qty};})}));"
    )
    n0 = r['none'][0]
    sh = r['short']
    ok = (n0['r'] == '特殊需求指定仓无库存' and n0['g'] == 10
          and all('LAX' != x['w'] for x in sh)
          and any('SFO' == x['w'] and x['q'] == 15 for x in sh)
          and any('不换仓' in x['r'] and x['g'] == 85 for x in sh))
    ck('E-02', '指定仓无货/不足记缺口不换仓', ok, r)
except Exception as e:
    ck('E-02', '指定仓无货/不足记缺口不换仓', False, 'EXC %s' % e)

try:
    # E-03: API 读写/平台仓拒绝/需求表更新自动清空/管理员守卫
    import app as main_app
    import auth
    import alloc_routes as AR
    HDR = {'X-Auth-Token': auth.AUTH_TOKEN}
    mem = {'rec': {}}
    orig_load, orig_save, orig_sig = AR._special_load, AR._special_save, AR._demand_signature
    AR._special_load = lambda: json.loads(json.dumps(mem['rec']))
    def _mem_save(rec):
        mem['rec'] = json.loads(json.dumps(rec))
        return True
    AR._special_save = _mem_save
    AR._demand_signature = lambda: '需调拨需求表.xlsx|2026-12-16 10:00|0.10|5'
    try:
        c = main_app.app.test_client()
        g0 = c.get('/alloc/api/special-demand', headers=HDR)
        p1 = c.post('/alloc/api/special-demand', headers=HDR,
                    data=json.dumps({'items': [{'sku': 'S1', 'warehouses': ['US-LAX', 'US-SFO']}]}),
                    content_type='application/json')
        g1 = c.get('/alloc/api/special-demand', headers=HDR)
        pbad = c.post('/alloc/api/special-demand', headers=HDR,
                      data=json.dumps({'items': [{'sku': 'S2', 'warehouses': ['KH-Wayfair-CG']}]}),
                      content_type='application/json')
        AR._demand_signature = lambda: '需调拨需求表.xlsx|2026-12-16 11:00|0.10|6'
        g2 = c.get('/alloc/api/special-demand', headers=HDR)
        anon = main_app.app.test_client().get('/alloc/api/special-demand').status_code
        sub = main_app.app.test_client()
        with sub.session_transaction() as sess:
            sess['role'] = 'sub'
        sub_code = sub.get('/alloc/api/special-demand').status_code
        j1 = g1.get_json()
        j2 = g2.get_json()
        ok = (g0.status_code == 200 and p1.status_code == 200 and pbad.status_code == 400
              and j1.get('count') == 1 and j1['items'][0]['warehouses'] == ['US-LAX', 'US-SFO']
              and j2.get('cleared') is True and j2.get('count') == 0
              and anon == 403 and sub_code == 403)
        ck('E-03', '特殊需求API读写/清空/平台仓拒绝/守卫', ok,
           {'get': g0.status_code, 'post': p1.status_code, 'bad': pbad.status_code,
            'after_save': j1.get('count'), 'after_update': j2.get('count'),
            'cleared': j2.get('cleared'), 'anon': anon, 'sub': sub_code})
    finally:
        AR._special_load, AR._special_save, AR._demand_signature = orig_load, orig_save, orig_sig
except Exception as e:
    ck('E-03', '特殊需求API读写/清空/平台仓拒绝/守卫', False, 'EXC %s' % e)

# =====================================================================
# F 系列（2026-12-17）：转单体积各取各的 + 校验范围收窄 + 刷新数据源
# =====================================================================
try:
    # F-01: selectWarehouse 出货行显式带 stock_sku；转单两行各按自身库存SKU取体积，互不串用。
    js_f01 = (
        "var demand=[{sku:'A',demand_qty:3},{sku:'B',demand_qty:2}];"
        "var stock={A:[{sku:'A',warehouse_code:'LAX',available_qty:100}],"
        "B:[{sku:'B',warehouse_code:'LAX',available_qty:100}]};"
        "var lines=A.selectWarehouse(demand,stock,{});"
        "var map={A:{unit_volume_m3:1.5,unit_gross_weight_lb:10,h:10,w:10,d:10},"
        "B:{unit_volume_m3:0.8,unit_gross_weight_lb:6,h:8,w:8,d:8}};"
        "var byWh=A.mergeForTruck(lines,{},map);"
        "var out=[];Object.keys(byWh).forEach(function(wh){byWh[wh].forEach(function(l){"
        "out.push({sku:l.sku,stock_sku:l.stock_sku,vol:l.unit_volume_m3,"
        "src:l.volume_source_sku});});});"
        "console.log(JSON.stringify(out));"
    )
    r = run_node(js_f01)
    bySku = {x['sku']: x for x in r} if isinstance(r, list) else {}
    a_ok = bySku.get('A', {}).get('vol') == 1.5 and bySku.get('A', {}).get('stock_sku') == 'A'
    b_ok = bySku.get('B', {}).get('vol') == 0.8 and bySku.get('B', {}).get('stock_sku') == 'B'
    ck('F-01', '转单各行体积按自身库存SKU各取各的', a_ok and b_ok, r)
except Exception as e:
    ck('F-01', '转单各行体积按自身库存SKU各取各的', False, 'EXC %s' % e)

try:
    # F-02: 校验只针对需求引用的SKU——无关尺寸行缺体积/毛重不得报错；需求SKU缺值必须报SKU名。
    js_f02 = (
        "var demand=[{sku:'NEED',demand_qty:1}];"
        "var dims=[{sku:'NEED',unit_volume_m3:2,unit_gross_weight_lb:10},"
        "{sku:'JUNK1',unit_volume_m3:0,unit_gross_weight_lb:0},"
        "{sku:'JUNK2',unit_volume_m3:0,unit_gross_weight_lb:0}];"
        "var ok=A.validateData(demand,[],dims);"
        "var badDims=[{sku:'NEED',unit_volume_m3:0,unit_gross_weight_lb:0}];"
        "var bad=A.validateData(demand,[],badDims);"
        "console.log(JSON.stringify({ok:ok,bad:bad}));"
    )
    r = run_node(js_f02)
    ok_valid = r['ok']['valid'] is True
    bad_valid = r['bad']['valid'] is False
    names_sku = all('NEED' in e for e in r['bad']['errors'])
    no_junk = not any('JUNK' in e for e in r['ok']['errors'])
    ck('F-02', '校验只查需求SKU(无关行免检/缺值报SKU名)',
       ok_valid and bad_valid and names_sku and no_junk, r)
except Exception as e:
    ck('F-02', '校验只查需求SKU(无关行免检/缺值报SKU名)', False, 'EXC %s' % e)

try:
    # F-03: 页面含刷新数据源按钮 + JS 重新拉取后清旧结果。
    html = (BASE / 'alloc_app' / 'index.html').read_text(encoding='utf-8')
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    has_btn = 'id="btnRefresh"' in html
    has_bind = "btnRefresh').addEventListener" in js
    clears_result = 'runtime.result = null' in js and 'if (isRefresh)' in js
    ck('F-03', '刷新数据源按钮+重拉数据+清旧结果',
       has_btn and has_bind and clears_result,
       {'btn': has_btn, 'bind': has_bind, 'clear': clears_result})
except Exception as e:
    ck('F-03', '刷新数据源按钮+重拉数据+清旧结果', False, 'EXC %s' % e)

# =====================================================================
# G 系列（2026-12-17）：调拨后剩余库存（原始库存−跨车累计调拨量，含未装车SKU）
# =====================================================================
try:
    # G-01: 基础——原始库存100调拨30剩70；跨仓总剩余=各仓剩余之和；未装车SKU剩余=原始库存。
    js_g01 = (
        "var stock=[{sku:'A',warehouse_code:'LAX',available_qty:100},"
        "{sku:'A',warehouse_code:'DAL',available_qty:50},"
        "{sku:'B',warehouse_code:'LAX',available_qty:80}];"
        "var cars=[{lines:[{sku:'A',stock_sku:'A',warehouse_code:'LAX',final_qty:30}]}];"
        "var demand=[{sku:'A',demand_qty:30},{sku:'B',demand_qty:10},{sku:'C',demand_qty:5}];"
        "var rem=A.computeRemainingStock(stock,cars,demand);"
        "console.log(JSON.stringify({"
        "lax:A.lookupWhRemaining(rem,'A','LAX'),"
        "dal:A.lookupWhRemaining(rem,'A','DAL'),"
        "aTot:A.lookupSkuRemaining(rem,'A'),"
        "bTot:A.lookupSkuRemaining(rem,'B'),"
        "cTot:A.lookupSkuRemaining(rem,'C')}));"
    )
    r = run_node(js_g01)
    ok = (r['lax'] == 70 and r['dal'] == 50 and r['aTot'] == 120 and
          r['bTot'] == 80 and r['cTot'] == 0)
    ck('G-01', '剩余库存基础扣减+跨仓汇总+无货SKU', ok, r)
except Exception as e:
    ck('G-01', '剩余库存基础扣减+跨仓汇总+无货SKU', False, 'EXC %s' % e)

try:
    # G-02: 拆车多车——同一SKU同仓调拨量被拆到两车(30=20+10)，只扣总量一次，剩70(不是80/90)。
    js_g02 = (
        "var stock=[{sku:'A',warehouse_code:'LAX',available_qty:100}];"
        "var cars=["
        "{lines:[{sku:'A',stock_sku:'A',warehouse_code:'LAX',final_qty:20}]},"
        "{lines:[{sku:'A',stock_sku:'A',warehouse_code:'LAX',final_qty:10}]}];"
        "var rem=A.computeRemainingStock(stock,cars,[{sku:'A',demand_qty:30}]);"
        "console.log(JSON.stringify({lax:A.lookupWhRemaining(rem,'A','LAX'),"
        "tot:A.lookupSkuRemaining(rem,'A'),used:rem.bySku.A.used}));"
    )
    r = run_node(js_g02)
    ok = (r['lax'] == 70 and r['tot'] == 70 and r['used'] == 30)
    ck('G-02', '拆车多车同SKU同仓只扣总量一次', ok, r)
except Exception as e:
    ck('G-02', '拆车多车同SKU同仓只扣总量一次', False, 'EXC %s' % e)

try:
    # G-03: 剩余不为负(调拨量>原始库存时兜底0)，lookup 无记录返回null。
    js_g03 = (
        "var stock=[{sku:'A',warehouse_code:'LAX',available_qty:10}];"
        "var cars=[{lines:[{sku:'A',stock_sku:'A',warehouse_code:'LAX',final_qty:25}]}];"
        "var rem=A.computeRemainingStock(stock,cars,[]);"
        "console.log(JSON.stringify({lax:A.lookupWhRemaining(rem,'A','LAX'),"
        "none:A.lookupWhRemaining(rem,'X','LAX'),noneSku:A.lookupSkuRemaining(rem,'X')}));"
    )
    r = run_node(js_g03)
    ok = (r['lax'] == 0 and r['none'] is None and r['noneSku'] is None)
    ck('G-03', '剩余不为负+无记录返回null', ok, r)
except Exception as e:
    ck('G-03', '剩余不为负+无记录返回null', False, 'EXC %s' % e)

try:
    # G-04: 页面车卡两列 + 看板/导出明细口径 + 挂接计算（随导出4表改造同步改断言）
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    ad = (BASE / 'static' / 'alloc_adapter.js').read_text(encoding='utf-8')
    car_cols = '本仓剩余' in js and '海外总剩余' in js
    detail_cols = all(k in js for k in ('调拨后本仓剩余', '本仓原始库存', '调拨后海外仓总剩余', '该SKU未满足数量'))
    board_cols = '调拨后剩余' in js and 'boardSummary' in js
    wired = 'A.computeRemainingStock(runtime.stock, allCars, demand)' in js
    fn = 'computeRemainingStock' in ad and 'lookupWhRemaining' in ad
    ck('G-04', '车卡剩余列+导出明细/看板剩余列+挂接计算',
       car_cols and detail_cols and board_cols and wired and fn,
       {'car': car_cols, 'detail': detail_cols, 'board': board_cols, 'wired': wired, 'fn': fn})
except Exception as e:
    ck('G-04', '车卡剩余列+导出明细/看板剩余列+挂接计算', False, 'EXC %s' % e)

# =====================================================================
# H 系列（2026-12-17）：入口收敛到根路径 / + 凑车去上传定位
# =====================================================================
try:
    import app as main_app
    hc = main_app.app.test_client()
    root_code = hc.get('/').status_code                 # 未登录 → 302 登录
    clean_code = hc.get('/clean').status_code           # 看板页（未登录也渲染，API 另守卫）
    console_code = hc.get('/console').status_code       # 旧入口已关闭 → 404
    # 已登录（X-Auth-Token 视作 admin）根路径应返回工作台外壳
    import auth as _auth
    admin_code = hc.get('/', headers={'X-Auth-Token': _auth.AUTH_TOKEN}).status_code
    admin_body = hc.get('/', headers={'X-Auth-Token': _auth.AUTH_TOKEN}).get_data(as_text=True)
    workbench_ok = (admin_code == 200 and 'data-view="alloc"' in admin_body
                    and 'data-src="/clean?embed=1' in admin_body)
    route_ok = (root_code == 302 and console_code == 404 and clean_code == 200 and workbench_ok)
    ck('H-01', '根路径工作台/console关闭404/clean看板',
       route_ok, {'root': root_code, 'console': console_code, 'clean': clean_code,
                  'adminRoot': admin_code, 'workbench': workbench_ok})
except Exception as e:
    ck('H-01', '根路径工作台/console关闭404/clean看板', False, 'EXC %s' % e)

try:
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    html = (BASE / 'templates' / 'console_index.html').read_text(encoding='utf-8')
    na = (BASE / 'templates' / 'na_index.html').read_text(encoding='utf-8')
    py = (BASE / 'app.py').read_text(encoding='utf-8')
    login = (BASE / 'templates' / 'login.html').read_text(encoding='utf-8')
    no_top = 'target="_top"' not in js
    src_map = all(k in js for k in ("demand: 'alloc_demand'", "stock: 'inventory'", "dims: 'sku_dims'"))
    goto_post = ('na-console-nav' in js and 'focusSource' in js and 'window.gotoSource' in js)
    parent_ok = ('notifyFocus' in html and 'na-focus-source' in html and 'focusSource' in html)
    child_ok = ('focusSourceCard' in na and 'na-focus-source' in na and "sourceGrid" in na)
    login_root = "location.href = '/'" in login
    console_closed = 'def console_closed' in py and '404' in py
    ck('H-02', '去上传postMessage+卡片定位+登录跳根+console关闭',
       no_top and src_map and goto_post and parent_ok and child_ok and login_root and console_closed,
       {'noTop': no_top, 'srcMap': src_map, 'goto': goto_post, 'parent': parent_ok,
        'child': child_ok, 'loginRoot': login_root, 'consoleClosed': console_closed})
except Exception as e:
    ck('H-02', '去上传postMessage+卡片定位+登录跳根+console关闭', False, 'EXC %s' % e)

# =====================================================================
# J 系列（2026-12-17）：优先凑满选仓（开关 preferFill）
# =====================================================================
try:
    js_j01 = (
        "console.log(JSON.stringify({"
        "complete:A.fillScore(70,5),grow:A.fillScore(20,5),"
        "newFull:A.fillScore(0,80),newPartial:A.fillScore(0,10),onFull:A.fillScore(80,10)}));"
    )
    r = run_node(js_j01)
    ok = (r['complete'] > r['grow'] > r['newFull'] > r['newPartial'] > r['onFull']
          and r['complete'] > 9e5 and r['grow'] > 5e5)
    ck('J-01', '凑车打分分档：补满>续填>空仓整车>空仓不足>已达标',
       ok, r)
except Exception as e:
    ck('J-01', '凑车打分分档：补满>续填>空仓整车>空仓不足>已达标', False, 'EXC %s' % e)

# J-02：用户场景复现 —— A(10件,10方) 原被派到 WH-HOU 凑不满；B(70件,70方) 在 WH-LA。
# 开启时 B 先落 WH-LA(70方)，A 应改派 WH-LA 补满到 80 方；关闭时保持旧逻辑 A→WH-HOU。
try:
    setup = (
        "var demand=[{sku:'A',demand_qty:10},{sku:'B',demand_qty:70}];"
        "var stock={A:[{sku:'A',warehouse_code:'WH-HOU',available_qty:100},"
        "{sku:'A',warehouse_code:'WH-LA',available_qty:100}],"
        "B:[{sku:'B',warehouse_code:'WH-LA',available_qty:100}]};"
        "var dims={A:{unit_volume_m3:1},B:{unit_volume_m3:1}};"
    )
    js_j02 = (
        setup +
        "var on=A.selectWarehouse(demand,stock,{},dims,{preferFill:true});"
        "var off=A.selectWarehouse(demand,stock,{},dims,{preferFill:false});"
        "var pick=function(ls,s){var x=(ls||[]).filter(function(l){return l.sku===s&&l.final_qty>0;});"
        "return x.length?x[0].warehouse_code:'';};"
        "console.log(JSON.stringify({onA:pick(on,'A'),onB:pick(on,'B'),"
        "offA:pick(off,'A'),offB:pick(off,'B'),"
        "onTotalQty:on.reduce(function(s,l){return s+l.final_qty;},0),"
        "offTotalQty:off.reduce(function(s,l){return s+l.final_qty;},0)}));"
    )
    r = run_node(js_j02)
    ok = (r['onA'] == 'WH-LA' and r['onB'] == 'WH-LA'
          and r['offA'] == 'WH-HOU' and r['offB'] == 'WH-LA'
          and r['onTotalQty'] == 80 and r['offTotalQty'] == 80)
    ck('J-02', '凑满优先：A改派WH-LA成整车；关闭则回旧选仓', ok, r)
except Exception as e:
    ck('J-02', '凑满优先：A改派WH-LA成整车；关闭则回旧选仓', False, 'EXC %s' % e)

# J-03：特殊需求指定仓仍是硬约束（即便另一仓能凑满也不换仓）
try:
    js_j03 = (
        "var demand=[{sku:'A',demand_qty:10},{sku:'B',demand_qty:70}];"
        "var stock={A:[{sku:'A',warehouse_code:'WH-HOU',available_qty:100},"
        "{sku:'A',warehouse_code:'WH-LA',available_qty:100}],"
        "B:[{sku:'B',warehouse_code:'WH-LA',available_qty:100}]};"
        "var dims={A:{unit_volume_m3:1},B:{unit_volume_m3:1}};"
        "var sp={A:['WH-HOU']};"
        "var ls=A.selectWarehouse(demand,stock,sp,dims,{preferFill:true});"
        "var a=(ls||[]).filter(function(l){return l.sku==='A'&&l.final_qty>0;});"
        "console.log(JSON.stringify({wh:a.length?a[0].warehouse_code:'',"
        "restricted:a.length?a[0].special_restricted:false,"
        "restrictedWh:a.length?a[0].special_warehouses:[]}));"
    )
    r = run_node(js_j03)
    ok = (r['wh'] == 'WH-HOU' and r['restricted'] is True and r['restrictedWh'] == ['WH-HOU'])
    ck('J-03', '指定仓硬约束：能凑满也不换到未指定仓', ok, r)
except Exception as e:
    ck('J-03', '指定仓硬约束：能凑满也不换到未指定仓', False, 'EXC %s' % e)

# J-04：开关已接线（默认值/UI/计算传入/快照/导出/上报）
try:
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    ad = (BASE / 'static' / 'alloc_adapter.js').read_text(encoding='utf-8')
    html = (BASE / 'alloc_app' / 'index.html').read_text(encoding='utf-8')
    default_on = 'prefer_fill_truck: true' in js
    ui = 'id="preferFill"' in html and "$('#preferFill')" in js
    wired = ('preferFill: state.params.prefer_fill_truck !== false' in js and
             '{ preferFill: preferFill }' in js and
             'A.selectWarehouse(demand, stockBySku, specialMap, dimBySku' in js)
    snap = ('优先凑满选仓' in js and 'prefer_fill_truck: res.params.prefer_fill_truck !== false' in js)
    lib = ('function fillScore' in ad and 'function unitVolOf' in ad and 'whLoad' in ad)
    ck('J-04', '凑满开关默认开+UI/计算/快照/导出链路接通',
       default_on and ui and wired and snap and lib,
       {'default': default_on, 'ui': ui, 'wired': wired, 'snap': snap, 'lib': lib})
except Exception as e:
    ck('J-04', '凑满开关默认开+UI/计算/快照/导出链路接通', False, 'EXC %s' % e)

# =====================================================================
# K 系列（2026-12-17）：缺口诊断重写 + 可编辑调拨看板 + 异常页/导出精简
# =====================================================================
try:
    # K-01: 特殊指定仓无库存要能指明「该SKU实际有货的仓」；SKU/仓库大小写空格容错
    js_k01 = (
        "var stock=[{sku:'CHAY1684-IVY',warehouse_code:'KH-LA-JD05',available_qty:20},"
        "{sku:'CHAY1684-IVY',warehouse_code:'KH-Houston-4PX',available_qty:10}];"
        "var sm=A.buildSpecialMap([{sku:' chay1684-ivy ',warehouses:[' KH-LA-DC ']}]);"
        "var sb=A.buildStockBySku(stock);"
        "var lines=A.selectWarehouse([{sku:'CHAY1684-IVY',demand_qty:10,special_warehouses:['KH-LA-DC']}],sb,sm);"
        "var gaps=A.collectGaps([{sku:'CHAY1684-IVY',demand_qty:10,special_warehouses:['KH-LA-DC']}],lines,[],sb,sm);"
        "console.log(JSON.stringify({code:lines[0].reason_code,reason:lines[0].reason,"
        "dist:lines[0].stock_dist,gap:gaps.stockGap[0],nGaps:gaps.stockGap.length}));"
    )
    r = run_node(js_k01)
    g = r['gap']
    ok = (r['code'] == 'special_no_stock' and r['reason'] == '特殊需求指定仓无库存'
          and r['nGaps'] == 1 and g['reason_code'] == 'special_no_stock'
          and g['allocated_qty'] == 0 and g['gap_qty'] == 10
          and len(g['stock_dist']) == 2
          and ('KH-LA-JD05 20件' in g['reason_text'])
          and ('该SKU实际有库存的仓' in g['reason_text'])
          and ('不在库存表的仓库列表' in g['reason_text']))
    ck('K-01', '特殊指定仓无库存->写明实际有货仓+拼写提示', ok,
       {'code': r['code'], 'nGaps': r['nGaps'], 'text': g['reason_text'][:120]})
except Exception as e:
    ck('K-01', '特殊指定仓无库存->写明实际有货仓+拼写提示', False, 'EXC %s' % e)

try:
    # K-02: collectGaps 按 SKU 汇总——一个 SKU 一行、不重复；各种原因分类正确
    js_k02 = (
        "var demand=[{sku:'OK1',demand_qty:10},{sku:'SAFE',demand_qty:10},"
        "{sku:'SP',demand_qty:10},{sku:'FULL',demand_qty:10}];"
        "var stock=[{sku:'OK1',warehouse_code:'LAX',available_qty:20},"
        "{sku:'SAFE',warehouse_code:'LAX',available_qty:3},"
        "{sku:'SP',warehouse_code:'LAX',available_qty:20},"
        "{sku:'FULL',warehouse_code:'LAX',available_qty:20}];"
        "var sb=A.buildStockBySku(stock);"
        "var sm=A.buildSpecialMap([{sku:'SP',warehouses:['SFO']}]);"
        "var d2=demand.map(function(d){var ws=sm[d.sku]||[];return Object.assign({},d,{special_warehouses:ws});});"
        "var lines=A.selectWarehouse(d2,sb,sm);"
        "var gaps=A.collectGaps(d2,lines,[],sb,sm);"
        "console.log(JSON.stringify({n:gaps.stockGap.length,"
        "skus:gaps.stockGap.map(function(x){return x.sku;}),"
        "by:gaps.stockGap.reduce(function(m,x){m[x.sku]={code:x.reason_code,gap:x.gap_qty,alloc:x.allocated_qty};return m;},{})}));"
    )
    r = run_node(js_k02)
    b = r['by']
    ok = (r['n'] == 2 and sorted(r['skus']) == ['SAFE', 'SP']
          and b['SAFE']['code'] == 'safety_blocked' and b['SAFE']['gap'] == 10 and b['SAFE']['alloc'] == 0
          and b['SP']['code'] == 'special_no_stock' and b['SP']['gap'] == 10
          and 'OK1' not in b and 'FULL' not in b)
    ck('K-02', 'collectGaps按SKU汇总不重复+原因分类', ok, r)
except Exception as e:
    ck('K-02', 'collectGaps按SKU汇总不重复+原因分类', False, 'EXC %s' % e)

try:
    # K-03: 看板模型/校验/转 lines——特殊仓锁定、无库存锁定、超需求标overDemand(允许)、超库存overStock(阻断)、未满足行
    js_k03 = (
        "var demand=[{sku:'S1',demand_qty:10},{sku:'S2',demand_qty:5}];"
        "var stock=[{sku:'S1',warehouse_code:'KH-LA-JD05',available_qty:20},"
        "{sku:'S1',warehouse_code:'KH-Houston-4PX',available_qty:10},"
        "{sku:'S2',warehouse_code:'KH-LA-JD05',available_qty:30},"
        "{sku:'S2',warehouse_code:'KH-Houston-4PX',available_qty:50}];"
        "var sm=A.buildSpecialMap([{sku:'S2',warehouses:['KH-LA-JD05']}]);"
        "var dims={'S1':{unit_volume_m3:1},'S2':{unit_volume_m3:2}};"
        "var d2=demand.map(function(d){var ws=sm[d.sku]||[];return Object.assign({},d,{special_warehouses:ws});});"
        "var model=A.buildBoardModel(d2,[],stock,sm,dims);"
        "var draft={S1:{'KH-LA-JD05':8,'KH-Houston-4PX':5},S2:{}};"
        "var sum=A.boardSummary(model,draft);"
        "var overDraft={S1:{'KH-LA-JD05':16},S2:{}};"
        "var sumOver=A.boardSummary(model,overDraft);"
        "var lockDraft={S1:{},S2:{'KH-Houston-4PX':3}};"
        "var sumLock=A.boardSummary(model,lockDraft);"
        "var okDraft={S1:{'KH-LA-JD05':8,'KH-Houston-4PX':2},S2:{}};"
        "var lines=A.boardToLines(d2,model,okDraft);"
        "var s2=sum.rows['S2'];"
        "console.log(JSON.stringify({rows:model.rows.map(function(r){return r.sku;}),"
        "whs:model.warehouses,s1:sum.rows['S1'],t:sum.totals,"
        "overCells:sumOver.totals.overStockCells,overOk:sumOver.ok,"
        "lockCells:sumLock.totals.lockedCells,lockOk:sumLock.ok,s2cell:sumLock.rows['S2'].cells['KH-Houston-4PX'],"
        "lines:lines.map(function(l){return {sku:l.sku,wh:l.warehouse_code,q:l.final_qty,rc:l.reason_code||''};}),"
        "s2cells:s2.cells}));"
    )
    r = run_node(js_k03)
    s1 = r['s1']
    ok = (r['rows'] == ['S1', 'S2']
          and set(r['whs']) == {'KH-LA-JD05', 'KH-Houston-4PX'}
          and s1['demand'] == 10 and s1['alloc'] == 13 and s1['excess'] == 3 and s1['gap'] == 0
          and s1['cell_status']['KH-LA-JD05'] == 'overDemand'
          and r['overCells'] == 1 and r['overOk'] is False
          and r['lockCells'] == 1 and r['lockOk'] is False
          and r['s2cell']['locked'] is True and r['s2cell']['qty'] == 0
          and len(r['lines']) == 3
          and any(x['wh'] == 'KH-LA-JD05' and x['q'] == 8 for x in r['lines'])
          and any(x['rc'] == 'manual_short' and x['q'] == 0 for x in r['lines'])
          and 'KH-Houston-4PX' in r['s2cells'] and r['s2cells']['KH-Houston-4PX']['locked'] is True)
    ck('K-03', '看板模型/特殊仓锁定/超需求标红/超库存阻断/转lines', ok,
       {'t': r['t'], 'overCells': r['overCells'], 'lockCells': r['lockCells'],
        'lineQtySum': sum(x['q'] for x in r['lines'])})
except Exception as e:
    ck('K-03', '看板模型/特殊仓锁定/超需求标红/超库存阻断/转lines', False, 'EXC %s' % e)

try:
    # K-04: 前端看板 UI / 异常页 / 特殊清单核对 / 导出接线 静态契约
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    html = (BASE / 'alloc_app' / 'index.html').read_text(encoding='utf-8')
    tab = 'data-tab="board"' in html and 'id="pane-board"' in html and 'id="boardHost"' in html
    board_ui = all(k in js for k in ('function renderBoard', 'function bindBoardEvents',
                                     'function onBoardInput', 'function recomputeFromBoard',
                                     'btnBoardRecompute', 'data-rest-wh'))
    lock_ui = ('class="bc-cell locked"' in js and '特殊需求指定仓：只能从' in js and '🔒' in js)
    red_ui = ("'overDemand'" in js and "input.over" in html and "input.bad" in html
              and '超出需求' in js)
    gap_ui = ('function renderGaps' in js and '原因（大白话）' in js and 'reason_text' in js
              and '装车异常（几何/载重装不下' in js)
    special_diag = ('function renderSpecialDiag' in js and 'id="specialDiag"' in html)
    dirty_guard = ('runtime.board && runtime.board.dirty' in js and '请先点「按看板重算凑车」再导出' in js
                   and '按看板重算凑车' in js)
    ecs = (BASE / 'ecs_step4_update.sh').read_text(encoding='utf-8')
    ecs_046 = '4.46' in ecs
    ok = tab and board_ui and lock_ui and red_ui and gap_ui and special_diag and dirty_guard and ecs_046
    ck('K-04', '看板UI(锁定/超额标红/重算)+异常页+特殊核对+导出护栏+4.46', ok,
       {'tab': tab, 'board': board_ui, 'lock': lock_ui, 'red': red_ui, 'gap': gap_ui,
        'specialDiag': special_diag, 'dirtyGuard': dirty_guard, 'ecs446': ecs_046})
except Exception as e:
    ck('K-04', '看板UI(锁定/超额标红/重算)+异常页+特殊核对+导出护栏+4.46', False, 'EXC %s' % e)

# =====================================================================
# L 系列（2026-12-17）：线下凑车表导入（SKU，仓库1，调拨数量，仓库2，调拨数量…）
# =====================================================================
try:
    # L-01: 解析器核心——表头识别/成对列解析/仓库编码与名称匹配/特殊仓忽略/无库存忽略/未知仓与未知SKU/重复累加/超库存报告按累加后口径/超需求
    js_l01 = (
        "var demand=[{sku:'S1',demand_qty:10},{sku:'S2',demand_qty:5},{sku:'S3',demand_qty:8}];"
        "var stock=["
        "{sku:'S1',warehouse_code:'KH-LA-JD05',warehouse_name:'LA JD',available_qty:20},"
        "{sku:'S1',warehouse_code:'KH-HOU-4PX',warehouse_name:'HOU 4PX',available_qty:10},"
        "{sku:'S2',warehouse_code:'KH-LA-JD05',warehouse_name:'LA JD',available_qty:30},"
        "{sku:'S2',warehouse_code:'KH-HOU-4PX',warehouse_name:'HOU 4PX',available_qty:50},"
        "{sku:'S3',warehouse_code:'KH-LA-JD05',warehouse_name:'LA JD',available_qty:12}];"
        "var sm=A.buildSpecialMap([{sku:'S2',warehouses:['KH-LA-JD05']}]);"
        "var d2=demand.map(function(d){var ws=sm[d.sku]||[];return Object.assign({},d,{special_warehouses:ws});});"
        "var model=A.buildBoardModel(d2,[],stock,sm,{S1:{unit_volume_m3:1},S2:{unit_volume_m3:2},S3:{unit_volume_m3:1}});"
        "var rows=[['SKU','仓库1','调拨数量','仓库2','调拨数量'],"
        "['S1','KH-LA-JD05',8,'KH-HOU-4PX',5],"
        "['s2','LA JD',3,'HOU 4PX',9],"
        "['S1','KH-LA-JD05',18,'XX-BAD',4],"
        "['NOPE','KH-LA-JD05',3],"
        "['S3','KH-HOU-4PX',5],"
        "['合计','','','','']];"
        "var r=A.parseOfflineBoardRows(rows,model);"
        "var sum=A.boardSummary(model,r.draft);"
        "var lines=A.boardToLines(d2,model,r.draft);"
        "console.log(JSON.stringify({draft:r.draft,rep:r.report,totals:sum.totals,"
        "lines:lines.map(function(l){return [l.sku,l.warehouse_code,l.final_qty,l.reason_code||''];})}));"
    )
    r = run_node(js_l01)
    d = r['draft']; rep = r['rep']
    ok = (d.get('S1', {}).get('KH-LA-JD05') == 26 and d.get('S1', {}).get('KH-HOU-4PX') == 5
          and d.get('S2', {}).get('KH-LA-JD05') == 3 and 'KH-HOU-4PX' not in d.get('S2', {})
          and rep['dataRows'] == 5 and rep['matchedRows'] == 4 and rep['cells'] == 4
          and rep['duplicateCells'] == 1 and rep['zeroIgnored'] == 0
          and rep['unknownSkus'] == ['NOPE'] and rep['unknownWarehouses'] == ['XX-BAD']
          and len(rep['noStockCells']) == 1 and rep['noStockCells'][0]['sku'] == 'S3'
          and len(rep['lockedCells']) == 1 and rep['lockedCells'][0]['sku'] == 'S2'
          and rep['lockedCells'][0]['wh'] == 'KH-HOU-4PX'
          and len(rep['overStockCells']) == 1 and rep['overStockCells'][0]['sku'] == 'S1'
          and rep['overStockCells'][0]['wh'] == 'KH-LA-JD05'
          and rep['overStockCells'][0]['qty'] == 26 and rep['overStockCells'][0]['hard'] == 15
          and len(rep['overDemandSkus']) == 1 and rep['overDemandSkus'][0]['sku'] == 'S1'
          and rep['overDemandSkus'][0]['excess'] == 21
          and r['totals']['overStockCells'] == 1 and r['totals']['lockedCells'] == 0
          and len(r['lines']) == 5
          and any(x[0] == 'S1' and x[1] == 'KH-LA-JD05' and x[2] == 26 for x in r['lines'])
          and any(x[3] == 'manual_short' for x in r['lines']))
    ck('L-01', '导入解析器:表头/编码名称匹配/特殊仓忽略/超库存/超需求/重复累加', ok,
       {'draft': d, 'cells': rep['cells'], 'overStock': rep['overStockCells'], 'lines': len(r['lines'])})
except Exception as e:
    ck('L-01', '导入解析器:表头/编码名称匹配/特殊仓忽略/超库存/超需求/重复累加', False, 'EXC %s' % e)

try:
    # L-02: 无表头直读 + 大小写空格容错 + 0数量忽略 + 有数量无仓库记异常 + 零可调拨不超报
    js_l02 = (
        "var demand=[{sku:'S1',demand_qty:10}];"
        "var stock=[{sku:'S1',warehouse_code:'WH-A',warehouse_name:'Alpha DC',available_qty:20},"
        "{sku:'S1',warehouse_code:'WH-B',warehouse_name:'Beta DC',available_qty:10}];"
        "var sm=A.buildSpecialMap([]);"
        "var model=A.buildBoardModel(demand,[],stock,sm,{S1:{unit_volume_m3:1}});"
        "var rows=[[' S1 ',' wh-a ', ' 8 ','BETA  DC','2','','7'],['S1','WH-B','0']];"
        "var r=A.parseOfflineBoardRows(rows,model);"
        "var sum=A.boardSummary(model,r.draft);"
        "console.log(JSON.stringify({draft:r.draft,rep:r.report,excess:sum.totals.excess,alloc:sum.totals.alloc}));"
    )
    r = run_node(js_l02)
    rep = r['rep']
    ok = (r['draft'].get('S1', {}).get('WH-A') == 8 and r['draft'].get('S1', {}).get('WH-B') == 2
          and rep['dataRows'] == 2 and rep['cells'] == 2 and rep['zeroIgnored'] == 1
          and len(rep['invalidCells']) == 1 and r['alloc'] == 10 and r['excess'] == 0
          and rep['overStockCells'] == [] and rep['overDemandSkus'] == [])
    ck('L-02', '导入解析器:无表头/空格大小写容错/零量忽略/异常格', ok,
       {'draft': r['draft'], 'zeroIgnored': rep['zeroIgnored'], 'invalid': len(rep['invalidCells'])})
except Exception as e:
    ck('L-02', '导入解析器:无表头/空格大小写容错/零量忽略/异常格', False, 'EXC %s' % e)

try:
    # L-03: 前端/模板/部署脚本契约——导入按钮+文件选择+报告+自动重算+超库存阻断+无结果场景+4.47自查
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    html = (BASE / 'alloc_app' / 'index.html').read_text(encoding='utf-8')
    ad = (BASE / 'static' / 'alloc_adapter.js').read_text(encoding='utf-8')
    ecs = (BASE / 'ecs_step4_update.sh').read_text(encoding='utf-8')
    entry = ('id="btnImportBoard"' in html and 'id="importBoardFile"' in html
             and 'id="importReport"' in html and 'accept=".xlsx,.xls,.csv"' in html
             and '导入线下凑车表格式' in html)
    adp = ('function parseOfflineBoardRows' in ad and 'parseOfflineBoardRows: parseOfflineBoardRows' in ad)
    flow = all(k in js for k in ('function onImportFileChosen', 'function applyOfflineImport',
                                 'function showImportReport', 'function revealBoardAfterImport',
                                 'function clearImportReport', 'function runBoardRecompute',
                                 'A.parseOfflineBoardRows(rows, model)',
                                 'runBoardRecompute({ fromImport: true })',
                                 'function recomputeFromBoard() { runBoardRecompute({ fromImport: false }); }'))
    nores = ('(res && res.demand) || decorateDemand(specialMap)' in js
             and 'renderBoard(runtime.result || {})' in js)
    csv = ('function decodeCsvText' in js and "TextDecoder('gbk')" in js
           and 'XLSX.read(' in js and 'FileReader' in js)
    ui = ('.import-report' in html and 'btnImportClose' in js
          and '导入线下凑车表' in js and '超过可调拨库存' in js)
    ecs447 = ('4.47' in ecs and 'parseOfflineBoardRows' in ecs and 'btnImportBoard' in ecs
              and 'importBoardFile' in ecs)
    ok = entry and adp and flow and nores and csv and ui and ecs447
    ck('L-03', '导入入口/CSV+XLSX/自动重算/超库存阻断/无结果场景/4.47自查', ok,
       {'entry': entry, 'adp': adp, 'flow': flow, 'nores': nores, 'csv': csv, 'ui': ui, 'ecs447': ecs447})
except Exception as e:
    ck('L-03', '导入入口/CSV+XLSX/自动重算/超库存阻断/无结果场景/4.47自查', False, 'EXC %s' % e)

# =====================================================================
# M 系列（2026-12-17）：线下凑车表两个入口——入口2「只测算账面体积 m³」
# =====================================================================
try:
    # M-01: 账面体积测算核心——按仓独立装车、≤88拆车、75达标门槛、装载率÷90、仓库按体积降序、件数守恒
    js_m01 = (
        "var demand=[{sku:'S1',demand_qty:10},{sku:'S2',demand_qty:10},{sku:'S3',demand_qty:5}];"
        "var stock=["
        "{sku:'S1',warehouse_code:'WH-A',warehouse_name:'Alpha',available_qty:20},"
        "{sku:'S2',warehouse_code:'WH-A',warehouse_name:'Alpha',available_qty:20},"
        "{sku:'S3',warehouse_code:'WH-B',warehouse_name:'Beta',available_qty:20}];"
        "var sm=A.buildSpecialMap([]);"
        "var dims={S1:{unit_volume_m3:10},S2:{unit_volume_m3:5},S3:{unit_volume_m3:4}};"
        "var model=A.buildBoardModel(demand,[],stock,sm,dims);"
        "var draft={S1:{'WH-A':8},S2:{'WH-A':4},S3:{'WH-B':3}};"
        "var est=A.estimateOfflineBookCars(draft,model);"
        "console.log(JSON.stringify(est));"
    )
    r = run_node(js_m01)
    s = r['summary']
    whs = r['warehouses']
    c0 = r['cars'][0] if r['cars'] else {}
    ok = (s['qty'] == 15 and s['volume'] == 112 and s['truckCount'] == 3
          and s['reachedTrucks'] == 1 and s['underMinTrucks'] == 2 and s['warehouseCount'] == 2
          and [w['warehouse_code'] for w in whs] == ['WH-A', 'WH-B']
          and whs[0]['name'] == 'Alpha' and whs[0]['volume'] == 100 and whs[0]['truckCount'] == 2
          and whs[1]['volume'] == 12 and whs[1]['truckCount'] == 1
          and len(r['cars']) == 3
          and c0['car_no'] == 'WH-A-01' and c0['warehouse_code'] == 'WH-A'
          and c0['book_vol'] == 85 and c0['load_rate_pct'] == 94.44 and c0['meets_min'] is True
          and c0['qty'] == 9
          and [(it['sku'], it['qty']) for it in c0['items']] == [('S1', 8), ('S2', 1)]
          and r['cars'][1]['book_vol'] == 15 and r['cars'][1]['meets_min'] is False
          and r['cars'][1]['load_rate_pct'] == 16.67
          and r['cars'][2]['car_no'] == 'WH-B-01' and r['cars'][2]['book_vol'] == 12
          and sum(c['qty'] for c in r['cars']) == 15)
    ck('M-01', '账面体积测算:按仓装车/≤88拆车/75达标/装载率÷90/件数守恒', ok,
       {'summary': s, 'cars': [(c['car_no'], c['book_vol'], c['meets_min']) for c in r['cars']]})
except Exception as e:
    ck('M-01', '账面体积测算:按仓装车/≤88拆车/75达标/装载率÷90/件数守恒', False, 'EXC %s' % e)

try:
    # M-02: 边界——单件>88方每件单独一车、恰好88整两车、0/未知忽略、空草稿、浮点0.1×880不超88
    js_m02 = (
        "var demand=[{sku:'S4',demand_qty:5},{sku:'S5',demand_qty:200},{sku:'S6',demand_qty:900}];"
        "var stock=["
        "{sku:'S4',warehouse_code:'WH-C',available_qty:10},"
        "{sku:'S5',warehouse_code:'WH-D',available_qty:300},"
        "{sku:'S6',warehouse_code:'WH-E',available_qty:1000}];"
        "var sm=A.buildSpecialMap([]);"
        "var dims={S4:{unit_volume_m3:90},S5:{unit_volume_m3:1},S6:{unit_volume_m3:0.1}};"
        "var model=A.buildBoardModel(demand,[],stock,sm,dims);"
        "var est=A.estimateOfflineBookCars({S4:{'WH-C':2},S5:{'WH-D':176},S6:{'WH-E':880},'NOPE':{'WH-C':9}},model);"
        "var empty=A.estimateOfflineBookCars({},model);"
        "console.log(JSON.stringify({est:est,empty:empty}));"
    )
    r = run_node(js_m02)
    est = r['est']
    cars = est['cars']
    c4 = [c for c in cars if c['warehouse_code'] == 'WH-C']
    c5 = [c for c in cars if c['warehouse_code'] == 'WH-D']
    c6 = [c for c in cars if c['warehouse_code'] == 'WH-E']
    ok = (len(c4) == 2 and all(c['book_vol'] == 90 and c['qty'] == 1 and c['meets_min'] for c in c4)
          and len(c5) == 2 and all(c['book_vol'] == 88 and c['meets_min'] for c in c5)
          and len(c6) == 1 and c6[0]['book_vol'] == 88 and c6[0]['qty'] == 880
          and est['summary']['qty'] == (2 + 176 + 880)
          and all(c['book_vol'] <= 88.01 for c in c5 + c6)
          and r['empty']['cars'] == [] and r['empty']['summary']['truckCount'] == 0
          and r['empty']['summary']['volume'] == 0)
    ck('M-02', '账面测算边界:单件>88单独一车/恰好88/未知SKU忽略/空草稿/浮点', ok,
       {'WH-C': [c['book_vol'] for c in c4], 'WH-D': [c['book_vol'] for c in c5],
        'WH-E': [c['book_vol'] for c in c6], 'qty': est['summary']['qty']})
except Exception as e:
    ck('M-02', '账面测算边界:单件>88单独一车/恰好88/未知SKU忽略/空草稿/浮点', False, 'EXC %s' % e)

try:
    # M-03: 前端/模板/部署契约——两个入口按钮+两个文件选择+测算报告区+导出+不改方案+4.48自查
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    html = (BASE / 'alloc_app' / 'index.html').read_text(encoding='utf-8')
    ad = (BASE / 'static' / 'alloc_adapter.js').read_text(encoding='utf-8')
    ecs = (BASE / 'ecs_step4_update.sh').read_text(encoding='utf-8')
    entry = ('id="btnImportBoard"' in html and 'id="btnMeasureBoard"' in html
             and 'id="importBoardFile"' in html and 'id="measureBoardFile"' in html
             and 'id="measureReport"' in html and '测算线下账面体积m³' in html)
    adp = ('function estimateOfflineBookCars' in ad
           and 'estimateOfflineBookCars: estimateOfflineBookCars' in ad)
    flow = all(k in js for k in ('function applyOfflineMeasure', 'function showMeasureReport',
                                 'function exportMeasureXlsx', 'function clearMeasureReport',
                                 'function bindMeasureReportEvents', 'function importWarnListHtml',
                                 "onImportFileChosen(f, 'measure')", "onImportFileChosen(f, 'apply')",
                                 'A.estimateOfflineBookCars(parsed.draft, model)',
                                 '线下凑车账面体积测算_'))
    nochange = ('runtime.measure = {' in js and '不改动当前看板/凑车方案' in js
                and '未改动当前看板与方案' in js)
    exp = ('测算汇总' in js and '按仓汇总' in js and '按车明细' in js and '忽略项' in js)
    ecs448 = ('4.48' in ecs and 'estimateOfflineBookCars' in ecs and 'btnMeasureBoard' in ecs
              and 'measureBoardFile' in ecs)
    ok = entry and adp and flow and nochange and exp and ecs448
    ck('M-03', '两个入口UI/只测算不改方案/导出4表/4.48自查', ok,
       {'entry': entry, 'adp': adp, 'flow': flow, 'nochange': nochange, 'exp': exp, 'ecs448': ecs448})
except Exception as e:
    ck('M-03', '两个入口UI/只测算不改方案/导出4表/4.48自查', False, 'EXC %s' % e)

# =====================================================================
# N 系列（2026-12-18）：线下表「宽表」兼容 —— 仓库名写在表头、数量写在同列或相邻「调拨数量」列
# =====================================================================
try:
    # N-01: 复刻用户「调拨数量汇总表」——表头仓库名(含换行)/右侧「调拨数量」标签列为空/数量写在仓库名列
    js_n01 = (
        "var demand=[{sku:'S1',demand_qty:10},{sku:'S2',demand_qty:10}];"
        "var stock=["
        "{sku:'S1',warehouse_code:'KH-Houston-4PX',available_qty:20},"
        "{sku:'S1',warehouse_code:'KH-LA-DcSelf',available_qty:20},"
        "{sku:'S1',warehouse_code:'KH-LA-GC31',available_qty:20},"
        "{sku:'S2',warehouse_code:'KH-Houston-4PX',available_qty:20},"
        "{sku:'S2',warehouse_code:'KH-LA-DcSelf',available_qty:20},"
        "{sku:'S2',warehouse_code:'KH-LA-GC31',available_qty:20}];"
        "var sm=A.buildSpecialMap([]);"
        "var model=A.buildBoardModel(demand,[],stock,sm,{S1:{unit_volume_m3:1},S2:{unit_volume_m3:2}});"
        "var rows=[['SKU','KH-\\nHouston-\\n4PX','调拨数量','KH-LA-DcSelf','调拨数量','KH-LA-GC31','调拨数量'],"
        "['S1',4,'',1,'','',''],"
        "['S2',31,'','','',19,''],"
        "['S1',0,'',72,'',6,''],"
        "['合计','','','','','','']];"
        "var r=A.parseOfflineBoardRows(rows,model);"
        "console.log(JSON.stringify({draft:r.draft,rep:r.report}));"
    )
    r = run_node(js_n01)
    d, rep = r['draft'], r['rep']
    ok = (rep['layout'] == 'header' and rep['warehouseCols'] == 3
          and rep['dataRows'] == 3 and rep['matchedRows'] == 3 and rep['cells'] == 6
          and rep['duplicateCells'] == 1 and rep['zeroIgnored'] == 1
          and rep['unknownWarehouses'] == []
          and d.get('S1', {}).get('KH-Houston-4PX') == 4
          and d.get('S1', {}).get('KH-LA-DcSelf') == 73
          and d.get('S1', {}).get('KH-LA-GC31') == 6
          and d.get('S2', {}).get('KH-Houston-4PX') == 31
          and d.get('S2', {}).get('KH-LA-GC31') == 19
          and any(x['sku'] == 'S1' and x['wh'] == 'KH-LA-DcSelf' and x['qty'] == 73
                  for x in rep['overStockCells']))
    ck('N-01', '宽表:表头仓库名/换行归一/数量同列/标签列为空/重复累加/超库存', ok,
       {'layout': rep['layout'], 'cols': rep['warehouseCols'], 'cells': rep['cells'], 'draft': d})
except Exception as e:
    ck('N-01', '宽表:表头仓库名/换行归一/数量同列/标签列为空/重复累加/超库存', False, 'EXC %s' % e)

try:
    # N-02: 数量写在相邻「调拨数量」列 / 表头未知仓诊断 / 行式旧版式回退不回归
    js_n02 = (
        "var demand=[{sku:'S1',demand_qty:10},{sku:'S2',demand_qty:10}];"
        "var stock=[{sku:'S1',warehouse_code:'WH-A',available_qty:20},{sku:'S1',warehouse_code:'WH-B',available_qty:20},"
        "{sku:'S2',warehouse_code:'WH-A',available_qty:20},{sku:'S2',warehouse_code:'WH-B',available_qty:20}];"
        "var sm=A.buildSpecialMap([]);"
        "var model=A.buildBoardModel(demand,[],stock,sm,{S1:{unit_volume_m3:1},S2:{unit_volume_m3:1}});"
        "var r1=A.parseOfflineBoardRows([['SKU','WH-A','调拨数量','WH-B','调拨数量','XX-UNKNOWN','调拨数量'],"
        "['S1','',3,'',5,'',7],['S2','',4,'','','',9]],model);"
        "var r2=A.parseOfflineBoardRows([['SKU','仓库1','调拨数量','仓库2','调拨数量'],"
        "['S1','WH-A',2,'WH-B',1]],model);"
        "console.log(JSON.stringify({d1:r1.draft,p1:r1.report,d2:r2.draft,p2:r2.report}));"
    )
    r = run_node(js_n02)
    d1, p1, d2, p2 = r['d1'], r['p1'], r['d2'], r['p2']
    ok = (p1['layout'] == 'header' and p1['warehouseCols'] == 3 and p1['cells'] == 3
          and d1.get('S1', {}).get('WH-A') == 3 and d1.get('S1', {}).get('WH-B') == 5
          and d1.get('S2', {}).get('WH-A') == 4
          and p1['unknownWarehouses'] == ['XX-UNKNOWN']
          and 'WH-A' in p1['knownWarehouses'] and 'WH-B' in p1['knownWarehouses']
          and p2['layout'] == 'pair' and p2['warehouseCols'] == 0 and p2['cells'] == 2
          and d2.get('S1', {}).get('WH-A') == 2 and d2.get('S1', {}).get('WH-B') == 1
          and p2['unknownWarehouses'] == [])
    ck('N-02', '宽表:数量在相邻标签列/未知仓诊断+可用仓提示/行式回退不回归', ok,
       {'p1': {k: p1[k] for k in ('layout', 'cells', 'unknownWarehouses')},
        'p2': {k: p2[k] for k in ('layout', 'cells')}, 'd1': d1, 'd2': d2})
except Exception as e:
    ck('N-02', '宽表:数量在相邻标签列/未知仓诊断+可用仓提示/行式回退不回归', False, 'EXC %s' % e)

try:
    # N-03: 前端/模板/部署契约——识别格式提示+仓库诊断+双版式说明+4.49自查
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    html = (BASE / 'alloc_app' / 'index.html').read_text(encoding='utf-8')
    ad = (BASE / 'static' / 'alloc_adapter.js').read_text(encoding='utf-8')
    ecs = (BASE / 'ecs_step4_update.sh').read_text(encoding='utf-8')
    adp = all(k in ad for k in ("report.layout = 'header'", 'c.qtyIdx = best',
                                'function isGenericWhHeader', 'function resolveWh'))
    ui = all(k in js for k in ('function importLayoutNote', 'importLayoutNote(rep)',
                               '当前可用仓库编码'))
    hint = ('导入线下凑车表格式' in html and '宽表（推荐' in html and '行式' in html)
    ecs449 = ('4.49' in ecs and "report.layout = 'header'" in ecs and '宽表' in ecs)
    ok = adp and ui and hint and ecs449
    ck('N-03', '宽表兼容:识别格式提示/仓库编码诊断/双版式说明/4.49自查', ok,
       {'adp': adp, 'ui': ui, 'hint': hint, 'ecs449': ecs449})
except Exception as e:
    ck('N-03', '宽表兼容:识别格式提示/仓库编码诊断/双版式说明/4.49自查', False, 'EXC %s' % e)

try:
    # N-04: 测算覆盖整张线下表——额外 SKU 用尺寸表体积参与装车，跳过「超需求」噪声，导入口径不变
    js_n04 = (
        "var demand=[{sku:'S1',demand_qty:10},{sku:'EXTRA',demand_qty:0}];"
        "var stock=[{sku:'S1',warehouse_code:'WH-A',available_qty:20},"
        "{sku:'S1',warehouse_code:'WH-B',available_qty:20},"
        "{sku:'EXTRA',warehouse_code:'WH-A',available_qty:20},"
        "{sku:'EXTRA',warehouse_code:'WH-B',available_qty:20}];"
        "var sm=A.buildSpecialMap([]);"
        "var dims={S1:{unit_volume_m3:1},EXTRA:{unit_volume_m3:2}};"
        "var model=A.buildBoardModel(demand,[],stock,sm,dims);"
        "var rows=[['SKU','WH-A','调拨数量','WH-B','调拨数量'],"
        "['S1',5,'',3,''],['EXTRA',10,'',4,'']];"
        "var p=A.parseOfflineBoardRows(rows,model,{skipOverDemand:true});"
        "var e=A.estimateOfflineBookCars(p.draft,model);"
        "var q=A.parseOfflineBoardRows(rows,model);"
        "console.log(JSON.stringify({draft:p.draft,rep:p.report,est:e.summary,"
        "cars:e.cars.map(function(c){return [c.warehouse_code,c.book_vol,c.qty];}),"
        "overNormal:q.report.overDemandSkus.length}));"
    )
    r = run_node(js_n04)
    d, rep, s = r['draft'], r['rep'], r['est']
    ok = (rep['layout'] == 'header' and rep['unknownSkus'] == []
          and rep['overDemandSkus'] == [] and r['overNormal'] > 0
          and d.get('S1', {}).get('WH-A') == 5 and d.get('S1', {}).get('WH-B') == 3
          and d.get('EXTRA', {}).get('WH-A') == 10 and d.get('EXTRA', {}).get('WH-B') == 4
          and s['qty'] == 22 and abs(s['volume'] - 36) < 1e-6
          and any(c[0] == 'WH-A' and abs(c[1] - 25) < 1e-6 for c in r['cars'])
          and any(c[0] == 'WH-B' and abs(c[1] - 11) < 1e-6 for c in r['cars']))
    ck('N-04', '测算全表:额外SKU取尺寸表体积参与装车/跳过超需求/导入口径不变', ok,
       {'draft': d, 'summary': s, 'cars': r['cars'], 'overNormal': r['overNormal']})
    js = (BASE / 'static' / 'alloc_app.js').read_text(encoding='utf-8')
    ad = (BASE / 'static' / 'alloc_adapter.js').read_text(encoding='utf-8')
    ecs = (BASE / 'ecs_step4_update.sh').read_text(encoding='utf-8')
    flow = all(k in js for k in ('function collectOfflineSkus', 'function buildMeasureModel',
                                 'skuScope: built.scope', "A.parseOfflineBoardRows(rows, model, { skipOverDemand: true })",
                                 '线下表 SKU 数(全部纳入测算)'))
    keep = 'A.parseOfflineBoardRows(rows, model)' in js and 'opts.skipOverDemand' in ad
    ecs449 = ('4.49' in ecs and 'buildMeasureModel' in ecs and 'opts.skipOverDemand' in ecs)
    ok2 = flow and keep and ecs449
    ck('N-04b', '测算全表:前端接线/导入入口不受影响/4.49自查', ok2,
       {'flow': flow, 'keep': keep, 'ecs449': ecs449})
except Exception as e:
    ck('N-04', '测算全表:额外SKU取尺寸表体积参与装车/跳过超需求/导入口径不变', False, 'EXC %s' % e)
    ck('N-04b', '测算全表:前端接线/导入入口不受影响/4.49自查', False, 'EXC %s' % e)

try:
    # N-05: 同一张表混用「数量在仓库名列 / 相邻调拨数量列」时每行自动回退，不丢格
    js_n05 = (
        "var demand=[{sku:'S1',demand_qty:10},{sku:'S2',demand_qty:10}];"
        "var stock=[{sku:'S1',warehouse_code:'WH-A',available_qty:20},{sku:'S2',warehouse_code:'WH-A',available_qty:20}];"
        "var model=A.buildBoardModel(demand,[],stock,A.buildSpecialMap([]),{S1:{unit_volume_m3:1},S2:{unit_volume_m3:1}});"
        "var rows=[['SKU','WH-A','调拨数量'],['S1',5,''],['S2','',7]];"
        "var r=A.parseOfflineBoardRows(rows,model);"
        "console.log(JSON.stringify({draft:r.draft,rep:r.report}));"
    )
    r = run_node(js_n05)
    ok = (r['draft'].get('S1', {}).get('WH-A') == 5 and r['draft'].get('S2', {}).get('WH-A') == 7
          and r['rep']['cells'] == 2 and r['rep']['unknownWarehouses'] == []
          and 'function pickQty' in (BASE / 'static' / 'alloc_adapter.js').read_text(encoding='utf-8')
          and 'function pickQty' in (BASE / 'ecs_step4_update.sh').read_text(encoding='utf-8'))
    ck('N-05', '宽表:数量列混用逐行回退/不丢格/4.49自查', ok,
       {'draft': r['draft'], 'cells': r['rep']['cells']})
except Exception as e:
    ck('N-05', '宽表:数量列混用逐行回退/不丢格/4.49自查', False, 'EXC %s' % e)

# =====================================================================
print('=' * 78)
print('汇总: PASS %d / FAIL %d  (合计 %d 条断言)' % (len(passes), len(fails), len(passes) + len(fails)))
if fails:
    print('失败断言: ' + ', '.join('%s(%s)' % (a, n) for a, n, _ in fails))
    print('>>> 存在 FAIL：按门禁不得放行，需实现方修复后重跑（断言口径不改）。')
else:
    print('>>> 全部断言通过。')
print('=' * 78)
sys.exit(1 if fails else 0)
