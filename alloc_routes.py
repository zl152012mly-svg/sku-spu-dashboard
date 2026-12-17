# -*- coding: utf-8 -*-
r"""
alloc_routes.py —— 调拨凑车模块（第 6 模块）后端蓝图，挂载 /alloc
====================================================================
对齐 `调拨凑车模块_技术研发方案_V1.1.md` 与 PRD V1.1 终版；仅做数据下发与快照代理，
**不做任何凑车计算**（计算在浏览器 Web Worker）。

路由
----
  GET  /alloc/                         渲染 alloc_app/index.html（iframe 内嵌）
  GET  /alloc/api/bootstrap            三槽解析行数组 + ready/行数/更新时间 + 固定参数/别名
  GET  /alloc/api/transfer-groups      转单分组（union-find，master_sku 派生，含 dest_warehouse 提示）
  GET  /alloc/api/special-demand       特殊需求指定仓清单（服务端共享；需求表更新后自动清空）
  POST /alloc/api/special-demand       保存特殊需求指定仓清单（SKU→多仓）
  POST /alloc/api/snapshot             写结果快照（gzip+JSON，batch_id 幂等）
  GET  /alloc/api/snapshot/<batch_id>  读结果快照（gzip+JSON）

鉴权
----
  仅 admin：before_request 强制 auth.current_role()=='admin'。
  未登录页面跳 /login、API 403；sub 账号一律 403（无入口无数据）。
  说明：全局 before_request 只默认拒绝 /api/* 与 /na/*，/alloc/* 不在其列，
  故本蓝图内部自行做 admin 判定，避免 sub 绕过侧栏直接命中接口裸奔。

数据源
------
  2026-12-16 起三逻辑槽映射如下（均在【系统设置→数据源管理】统一上传）：
    alloc_demand → 专属卡「需调拨需求表」(xlsx, SKU/调拨需求量/目的仓)
    alloc_stock  → 共享卡「库存清单」inventory (xlsx, SKU/仓库/库存量；排除 KH-Wayfair-CG 平台仓；同仓同SKU求和)
    alloc_dims   → 共享卡「SKU尺寸信息」sku_dims (CSV, SKU/Length/Width/Height/Height(矮)/WeightOz；高边=Height、矮边=Height(矮)，单件体积按 长×宽×高边×0.0000163871 算)
  原「海外仓库存表」「产品尺寸表」两张专属卡已废弃。库存/尺寸卡 deps 见 na_routes.DATA_SOURCES used_by 含 alloc。
  本模块只读引用 na_routes.DATA_SOURCES 的 pattern，用 na_routes/na_core 现有定位助手
  找文件（本地盘或云端 ensure_data_file_local）；xlsx 用 openpyxl、csv 用 GBK 兼容文本读取，解析首表为行数组。
  转单复用现有 transfer 共享源（na_core.SHARED_SOURCES target=转单_共享.xlsx），
  分组算法复用 pipeline.load_transfer_sheets + pipeline._union_find，口径零改动。
"""
import os
import re
import json
import gzip
import datetime
from functools import wraps

from flask import Blueprint, request, jsonify, redirect, Response, render_template, render_template_string

import auth
import storage

# na_routes/na_core 为「重依赖」（na_core 依赖 pandas）：改为函数内惰性导入，
# 避免 na 子系统加载失败时连带拖垮 alloc 蓝图注册（app.py 的 try/except 仍保底）。
def _na():
    import na_routes
    import na_core
    return na_routes, na_core

bp = Blueprint('alloc', __name__, url_prefix='/alloc')

_BASE = os.path.dirname(os.path.abspath(__file__))
_HTML_PATH = os.path.join(_BASE, 'alloc_app', 'index.html')

# 固定业务参数（PRD V1.1 终版口径；前端不再手填）
ALLOC_PARAMS = {
    'nominal': 90,      # 标称容积 = 起运装载率分母
    'maxPack': 88,      # 单车 3D 实装硬上限（超出拆车）
    'minBook': 75,      # 账面起运门槛
    'safeHard': 5,      # 安全库存硬底线（不可动用）
    'safeSoft': 10,     # 安全库存软目标（优先保留）
}

# 固定表头别名映射（F-01/F-02 实现细节；F-16 不升 P0）
# 2026-12-16 数据源变更：
#   alloc_stock 改读共享「库存清单」(inventory) — 列 SKU/仓库/库存量；排除 KH-Wayfair-CG 平台仓。
#   alloc_dims  改读共享「SKU尺寸信息」(sku_dims, CSV) — 列 SKU/Length/Width/Height/Height(矮)/WeightOz；
#              高边=Height、矮边=Height(矮)；单件体积按 长×宽×高边×0.0000163871 算(四舍五入4位)。
HEADER_ALIASES = {
    'alloc_demand': {
        'sku': ['sku', 'ns sku', 'nssku'],
        'demand_qty': ['调拨需求量', '调拨数量', '数量', '需求数量', 'demand qty', 'qty'],
        'dest_warehouse': ['目的仓', '需求仓', 'dest warehouse'],
    },
    'alloc_stock': {
        'warehouse_code': ['仓库', '仓', 'warehouse', 'warehouse code'],
        # 2026-12-17: 库存清单首列表头实际是「名称」(值为 SKU)，此前只认 sku 导致整表读成 0 行。
        'sku': ['sku', 'ns sku', 'nssku', '名称', '商品名称', '产品名称'],
        'available_qty': ['库存量', '库存', '可用量', 'available', 'available qty'],
    },
    'alloc_dims': {
        'sku': ['sku', 'ns sku', 'nssku'],
        # CSV 里 Length/Width/Height 是包装外尺寸(英寸)；Height(矮) 是矮边。
        'pkg_length_in': ['length', '包装长', '包装长度', 'pkg length'],
        'pkg_width_in': ['width', '包装宽', '包装宽度', 'pkg width'],
        'pkg_height_in': ['height', '包装高', '包装高度', 'pkg height'],
        'unit_volume_m3': ['单个汇总体积', '单件体积', '体积', 'volume'],
        # WeightOz 列名历史遗留，数值实际为磅(lb)——单位铁律勿 ÷16。
        'unit_gross_weight_lb': ['weightoz', 'weight oz', '包装毛重', '毛重', 'weight', 'gross weight'],
        'irregular_short_in': ['height(矮)', 'height矮', '矮_01', '矮边', '包装高度矮_01'],
        'irregular_long_in': ['height', '包装高度高_01', '高_01', '高边'],
    },
}

# 逻辑槽 -> DATA_SOURCES id 映射（pattern 由 na_routes.DATA_SOURCES 提供，不重复定义）
# 2026-12-16: 库存/尺寸从专属卡改为共享卡，分组键保持不变（前端无需改字段名）。
_SLOT_SOURCE_ID = {
    'alloc_demand': 'alloc_demand',
    'alloc_stock': 'inventory',   # 原 alloc_stock → 共享库存清单
    'alloc_dims': 'sku_dims',     # 原 alloc_dims → 共享 SKU尺寸信息(CSV)
}

# 平台仓：调拨凑车不取该仓库存（Wayfair CG 履约仓，不参与调拨）
_PLATFORM_WAREHOUSES = {'kh-wayfair-cg'}   # 与 _norm(wh) 一致（小写、保留连字符）

# 单件体积换算系数：1 立方英寸 = 0.0000163871 立方米
_IN3_TO_M3 = 0.0000163871

# 特殊需求指定仓清单（2026-12-16 新增）：
#   页面内可编辑、存服务端共享（OSS 优先 + 本地副本），不是数据源上传卡。
#   「需调拨需求表」文件版本变化 → 清单自动清空；一个 SKU 可指定多个仓；
#   指定仓无库存/不足只记缺口，绝不自动改从其它仓调拨。
_SPECIAL_KEY = 'alloc/special_demand.json'
_SPECIAL_VERSION = 1


# ============================ 鉴权 ============================
def _is_api():
    return request.path.startswith('/alloc/api/')


@bp.before_request
def _alloc_admin_guard():
    role = auth.current_role()
    if role == 'admin':
        return None
    if _is_api():
        return jsonify({'ok': False, 'code': 403, 'msg': '无权限（仅管理员可见）'}), 403
    return redirect('/login')


# ============================ 工具 ============================
def _source_by_id(source_id):
    na_routes, _na_core = _na()
    for s in na_routes.DATA_SOURCES:
        if s.get('id') == source_id:
            return s
    return None


def _locate_slot(slot):
    """用 na_routes 助手定位三槽当前文件：返回 (本地路径 Path 或 None, 文件信息 dict)。"""
    na_routes, na_core = _na()
    src = _source_by_id(_SLOT_SOURCE_ID.get(slot, slot))
    if not src:
        return None, {'found': False, 'name': '', 'modified': '', 'error': '槽位未注册'}
    info = na_routes._source_file_info(src)      # 云端/本地统一，含 found/name/modified
    if not info.get('found'):
        return None, info
    try:
        # ensure_data_file_local 支持 pattern（云端模式会先下载到本地）
        path = na_core.cloud_store.ensure_data_file_local(src['pattern'], na_core.cloud_store.BUCKET_UPLOADS)
    except Exception as e:
        info = dict(info)
        info['error'] = '%s: %s' % (type(e).__name__, str(e)[:120])
        path = None
    return path, info


def _norm(v):
    return re.sub(r'\s+', '', str(v or '')).strip().lower()


def _read_raw_table(path, limit=None):
    """读表首张 sheet/CSV 的原始行（含表头）。xlsx 用 openpyxl，csv 用兼容编码文本读取。

    2026-12-16: SKU尺寸信息是 CSV（可能 GBK），尺寸槽改读它，故此处必须支持 csv。
    """
    low = str(path).lower()
    if low.endswith('.csv'):
        import csv as _csv
        with open(str(path), 'rb') as f:
            data = f.read()
        text = None
        for enc in ('utf-8-sig', 'utf-8', 'gbk', 'utf-16'):
            try:
                text = data.decode(enc)
                break
            except (UnicodeDecodeError, UnicodeError):
                continue
        if text is None:
            text = data.decode('gbk', errors='ignore')
        reader = _csv.reader(text.splitlines())
        raw = [tuple(r) for r in reader]
    else:
        import openpyxl
        wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
        try:
            ws = wb[wb.sheetnames[0]]
            raw = list(ws.iter_rows(values_only=True))
        finally:
            wb.close()
    if limit:
        raw = raw[:limit + 1]
    return raw


def _read_xlsx_rows(path, header_aliases, limit=None):
    """读首 sheet/CSV：按固定别名映射归一表头，返回 (rows, 原表头, 命中列数)。"""
    raw = _read_raw_table(path, limit=limit)
    if not raw:
        return [], [], 0
    header = [str(c).strip() if c is not None else '' for c in raw[0]]
    # 表头 -> 统一字段（别名精确匹配，忽略空格/大小写）
    col_map = {}
    norm_header = [_norm(h) for h in header]
    for field, aliases in header_aliases.items():
        alias_norm = [_norm(a) for a in aliases]
        for i, hn in enumerate(norm_header):
            if hn and hn in alias_norm:
                col_map[field] = i
                break
    rows = []
    for r in raw[1:]:
        if not any(c not in (None, '') for c in r):
            continue
        row = {}
        for field, i in col_map.items():
            row[field] = r[i] if i < len(r) else None
        rows.append(row)
        if limit and len(rows) >= limit:
            break
    return rows, header, len(col_map)


def _num_or(v, default=0.0):
    try:
        n = float(v)
        return n if n == n and abs(n) != float('inf') else default  # 排除 NaN/Inf
    except (TypeError, ValueError):
        return default


def _postprocess_rows(slot, rows):
    """按数据源语义做后处理（2026-12-16 数据源共享化）：
       - alloc_stock（读库存清单）：过滤平台仓 KH-Wayfair-CG；同仓同 SKU 合并求和。
       - alloc_dims（读SKU尺寸信息 CSV）：高边=Height、矮边=Height(矮)；
         单件体积缺省按 长×宽×高边×0.0000163871 四舍五入4位补算。
    """
    if slot == 'alloc_stock':
        merged = {}
        for r in rows:
            wh = str(r.get('warehouse_code') or '').strip()
            if not wh:
                continue
            if _norm(wh) in _PLATFORM_WAREHOUSES:
                continue
            sku = str(r.get('sku') or '').strip()
            if not sku:
                continue
            key = (wh, sku)
            if key not in merged:
                out = dict(r)
                out['warehouse_code'] = wh
                out['sku'] = sku
                out['available_qty'] = _num_or(r.get('available_qty'))
                merged[key] = out
            else:
                merged[key]['available_qty'] += _num_or(r.get('available_qty'))
        return list(merged.values())
    if slot == 'alloc_dims':
        for r in rows:
            # CSV 单元格读进来是字符串，重量/尺寸统一转数值，避免前端各消费点口径不一。
            if 'unit_gross_weight_lb' in r:
                r['unit_gross_weight_lb'] = _num_or(r.get('unit_gross_weight_lb'))
            L = _num_or(r.get('pkg_length_in'))
            W = _num_or(r.get('pkg_width_in'))
            H = _num_or(r.get('pkg_height_in'))          # Height = 高边
            short = _num_or(r.get('irregular_short_in'))  # Height(矮) = 矮边
            if short <= 0:
                short = H
            r['irregular_short_in'] = short
            r['irregular_long_in'] = H
            # 统一几何字段（引擎用 h/w/d；d=长、w=宽、h=高边）
            r['pkg_height_in'] = H
            # 体积口径(用户2026-12-16拍板): 一律按 长×宽×高边 公式算，四舍五入4位；
            # 不再取 CSV 里现成的「单个汇总体积」列(其值可能是3位近似, 如0.229)。
            # 仅当长/宽/高缺失无法计算时，才回退到表内现成体积列（兼容历史表）。
            if L > 0 and W > 0 and H > 0:
                r['unit_volume_m3'] = round(L * W * H * _IN3_TO_M3, 4)
            else:
                r['unit_volume_m3'] = _num_or(r.get('unit_volume_m3'))
        return rows
    return rows


def _slot_payload(slot, with_rows=True, row_limit=50000):
    path, info = _locate_slot(slot)
    out = {
        'ready': False,
        'rows': 0,
        'updated_at': info.get('modified', ''),
        'file': info.get('name', ''),
        'error': info.get('error', ''),
        'aliases': HEADER_ALIASES.get(slot, {}),
        'data': [],
        'diag': '',
    }
    if path is None:
        return out
    try:
        rows, header, hits = _read_xlsx_rows(path, HEADER_ALIASES[slot],
                                             limit=row_limit if with_rows else 0)
        raw_count = len(rows)
        if with_rows:
            rows = _postprocess_rows(slot, rows)
        out['ready'] = True
        out['rows'] = len(rows)
        out['header'] = header
        out['alias_hits'] = hits
        out['data'] = rows if with_rows else []
        # 0 行诊断：区分「表头没命中」与「全被平台仓/空SKU过滤」，页面可直接显示原因。
        if raw_count > 0 and len(rows) == 0:
            need = len(HEADER_ALIASES.get(slot, {}))
            if hits < need:
                out['diag'] = ('表头命中 %d/%d 列，实际表头=%s；请核对列名'
                               % (hits, need, '|'.join(str(h) for h in header)))
            elif slot == 'alloc_stock':
                out['diag'] = '解析到 %d 行，但仓库列为空或全为 KH-Wayfair-CG 平台仓，被全部过滤' % raw_count
            else:
                out['diag'] = '解析到 %d 行，但关键字段为空被全部过滤' % raw_count
        elif raw_count == 0:
            out['diag'] = '文件已定位但未解析到数据行'
        elif len(rows) < raw_count:
            out['diag'] = '原始 %d 行 → 过滤后 %d 行（平台仓/空SKU）' % (raw_count, len(rows))
    except Exception as e:
        out['error'] = '%s: %s' % (type(e).__name__, str(e)[:160])
    return out


# ============================ 特殊需求指定仓清单 ============================
def _special_store():
    """拿到新版 common_store 门面（云 OSS 优先，本地兜底）。"""
    _n, na_core = _na()
    return na_core.cloud_store


def _demand_signature():
    """需求表版本签名：文件名 + 修改时间 + 体积 + 行数。
    包含行数是为了兜住「同分钟覆盖、体积四舍五入相同」的上传；读一次表头级解析即可。
    需求表缺失时返回空串（不触发清空，避免误删人工维护的特殊需求）。
    """
    na_routes, _na_core = _na()
    src = _source_by_id('alloc_demand')
    if not src:
        return ''
    info = na_routes._source_file_info(src)
    if not info.get('found'):
        return ''
    rows = 0
    try:
        path, _unused = _locate_slot('alloc_demand')
        if path:
            parsed, _header, _hits = _read_xlsx_rows(path, HEADER_ALIASES['alloc_demand'])
            rows = len(parsed)
    except Exception:
        rows = 0
    return '%s|%s|%s|%d' % (str(info.get('name') or ''), str(info.get('modified') or ''),
                            str(info.get('size_mb') or ''), rows)


def _special_load():
    """读服务端共享清单；OSS 读失败时回退本地副本（与写路径对称）。"""
    cs = _special_store()
    rec = None
    try:
        rec = cs.read_json(cs.BUCKET_UPLOADS, _SPECIAL_KEY)
    except Exception:
        rec = None
    if not isinstance(rec, dict):
        try:
            import common_store
            p = common_store.NA_DATA_DIR / _SPECIAL_KEY
            rec = json.loads(p.read_text(encoding='utf-8')) if p.exists() else None
        except Exception:
            rec = None
    if not isinstance(rec, dict):
        rec = {}
    raw_items = rec.get('items')
    if not isinstance(raw_items, list):
        raw_items = []
    items = []
    for it in raw_items:
        if not isinstance(it, dict):
            continue
        sku = str(it.get('sku') or '').strip()
        whs = it.get('warehouses')
        if isinstance(whs, str):
            whs = [whs]
        if not isinstance(whs, list):
            whs = []
        whs = [str(w).strip() for w in whs if str(w or '').strip()]
        if not sku or not whs:
            continue
        items.append({'sku': sku, 'warehouses': whs, 'note': str(it.get('note') or '')})
    rec['items'] = items
    return rec


def _special_save(rec):
    cs = _special_store()
    ok = False
    try:
        ok = bool(cs.write_json(cs.BUCKET_UPLOADS, _SPECIAL_KEY, rec))
    except Exception:
        ok = False
    if not ok:
        # write_json 先写本地再传 OSS；OSS 失败仍算可用（ECS 单机本地副本共享）
        try:
            import common_store
            ok = (common_store.NA_DATA_DIR / _SPECIAL_KEY).exists()
        except Exception:
            ok = False
    return ok


def _special_state():
    """GET 语义：必要时自动清空，并返回当前清单 + 版本留痕。"""
    rec = _special_load()
    sig = _demand_signature()
    now = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    cleared = False
    if sig and rec.get('demand_sig') and str(rec['demand_sig']) != sig:
        # 需求表更新：清单默认清空，等管理员重新维护特殊品。
        rec = {'version': _SPECIAL_VERSION, 'demand_sig': sig, 'items': [],
               'updated_at': now, 'cleared_at': now, 'clear_reason': '需调拨需求表已更新'}
        _special_save(rec)
        cleared = True
    elif sig and not rec.get('demand_sig'):
        rec['demand_sig'] = sig
        rec.setdefault('version', _SPECIAL_VERSION)
        rec.setdefault('updated_at', now)
        _special_save(rec)
    rec.setdefault('version', _SPECIAL_VERSION)
    rec.setdefault('updated_at', '')
    return {
        'ok': True,
        'items': rec.get('items') or [],
        'count': len(rec.get('items') or []),
        'demand_sig': rec.get('demand_sig', ''),
        'cleared': cleared,
        'cleared_at': rec.get('cleared_at', ''),
        'clear_reason': rec.get('clear_reason', ''),
        'updated_at': rec.get('updated_at', ''),
        'rule': '需求表更新后自动清空；一个 SKU 可指定多仓；指定仓不足只记缺口、不换仓'
    }


def _batch_id_valid(bid):
    return bool(re.fullmatch(r'[A-Za-z0-9_-]{1,64}', str(bid or '')))


# ============================ 路由 ============================
@bp.route('/', methods=['GET'])
@bp.route('/index.html', methods=['GET'])
def alloc_page():
    """模块主页（iframe 内嵌）。文件由前端交付在 deploy/alloc_app/index.html。"""
    if not os.path.exists(_HTML_PATH):
        return Response(
            '<!doctype html><meta charset="utf-8"><h3>调拨凑车前端尚未部署</h3>'
            '<p>缺少 alloc_app/index.html；后端接口已就绪。</p>',
            mimetype='text/html; charset=utf-8', status=200)
    with open(_HTML_PATH, encoding='utf-8') as f:
        html = f.read()
    # 注入 REST 配置（与 redline 同风格）：接口前缀 + 固定参数 + 角色 + ASSET_VER 实值。
    # 注意 inject 里的 {{ ASSET_VER }} 会在下面 render_template_string 时一并渲染为实值，
    # 与页面内 7 处 ?v={{ ASSET_VER }} 保持同一版本号，避免静态资源版本号机制失效。
    inject = (
        "<script>window.ALLOC_API_BASE='/alloc/api';"
        "window.ALLOC_PARAMS=" + json.dumps(ALLOC_PARAMS) + ";"
        "window.ALLOC_ROLE='admin';"
        "window.ASSET_VER='{{ ASSET_VER }}';</script>"
    )
    if 'ALLOC_API_BASE' not in html.split('</head>')[0]:
        html = re.sub(r'(<head[^>]*>)', lambda m: m.group(1) + '\n' + inject, html, count=1)
    # 关键修复：必须走 Jinja 渲染，把 {{ ASSET_VER }} 全部替换为实值后再下发，
    # 否则浏览器拿到字面量 "{{ ASSET_VER }}"，静态资源缓存版本号失效。
    html = render_template_string(html)
    return Response(html, mimetype='text/html; charset=utf-8')


@bp.route('/api/bootstrap', methods=['GET'])
def api_bootstrap():
    """下发三槽解析行数组 + ready/行数/更新时间 + 固定参数；不做计算。"""
    with_rows = request.args.get('rows', '1') not in ('0', 'false', 'no')
    try:
        row_limit = int(request.args.get('limit', '50000'))
    except (TypeError, ValueError):
        row_limit = 50000
    sources = {slot: _slot_payload(slot, with_rows=with_rows, row_limit=row_limit)
               for slot in ('alloc_demand', 'alloc_stock', 'alloc_dims')}

    # 前端 alloc_app.js 的 pickRows(b, ['demand','alloc_demand','demand_rows']) 只认顶层键，
    # sourceStatus 需要 {ready,count,rows,updated_at}。故在保留 sources 的同时补顶层三对象。
    def _top(slot):
        s = sources[slot]
        return {
            'ready': s['ready'],
            'count': s['rows'],          # 前端要 count=行数
            'rows': s['data'],           # 前端要 rows=解析行数组
            'updated_at': s['updated_at'],
            'file': s['file'],
            'error': s['error'],
            'diag': s.get('diag', ''),
        }

    now = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    # 特殊需求清单随 bootstrap 一起下发：GET 语义内含「需求表更新→自动清空」。
    special = _special_state()
    return jsonify({
        'ok': True,
        'isAdmin': True,
        'params': ALLOC_PARAMS,
        'aliases': HEADER_ALIASES,
        'special': special,              # 服务端共享的特殊需求指定仓清单
        'sources': sources,              # 保留原结构（兼容其它潜在消费者）
        # 顶层契约（前端 pickRows/sourceStatus 读这里）
        'demand': _top('alloc_demand'),
        'stock': _top('alloc_stock'),
        'dims': _top('alloc_dims'),
        'calc_at': now,                  # 数据下发时间，前端参数快照留痕
        'server_time': now,
    })


def _transfer_file():
    """定位现有 transfer 共享源，返回本地路径或 None。"""
    na_routes, na_core = _na()
    src = _source_by_id('transfer')
    if not src:
        return None
    info = na_routes._source_file_info(src)
    if not info.get('found'):
        return None
    try:
        return na_core.cloud_store.ensure_data_file_local(src['pattern'],
                                                          na_core.cloud_store.BUCKET_UPLOADS)
    except Exception:
        return None


def _demand_qty_map():
    """从 alloc_demand 槽读取 sku -> demand_qty（用于 master_sku 派生：需求数量降序）。"""
    path, _ = _locate_slot('alloc_demand')
    qty = {}
    if not path:
        return qty
    try:
        rows, _, _ = _read_xlsx_rows(path, HEADER_ALIASES['alloc_demand'])
        for r in rows:
            sku = str(r.get('sku') or '').strip()
            if not sku:
                continue
            try:
                n = int(float(r.get('demand_qty') or 0))
            except (TypeError, ValueError):
                n = 0
            qty[sku] = qty.get(sku, 0) + max(n, 0)
    except Exception:
        pass
    return qty


@bp.route('/api/transfer-groups', methods=['GET'])
def api_transfer_groups():
    """只读转单分组：复用 pipeline union-find；master_sku 缺失时按需求数量降序/SKU升序派生。"""
    path = _transfer_file()
    if not path:
        return jsonify({'ok': True, 'available': False, 'groups': [],
                        'msg': '转单表未就绪，按无转单关系逐 SKU 独立凑车'})
    try:
        import pipeline
        _per_sheet, all_rows = pipeline.load_transfer_sheets(str(path))
        groups, _mem2rep = pipeline._union_find(all_rows)
    except Exception as e:
        return jsonify({'ok': True, 'available': False, 'groups': [],
                        'msg': '转单表解析失败：%s；按无转单关系处理' % (type(e).__name__)})
    qty = _demand_qty_map()
    out = []
    for rep, members in groups.items():
        skus = sorted(set(str(s).strip() for s in members if str(s).strip()))
        if not skus:
            continue
        # 派生主 SKU：组内需求数量降序、SKU 升序取首个（团长裁定⑤终版口径）
        master = sorted(skus, key=lambda s: (-qty.get(s, 0), s))[0]
        out.append({
            'group_id': 'G%04d' % (len(out) + 1),
            'skus': skus,
            'members': skus,    # 前端 adapter 只读 members（与 skus 同值）
            'master_sku': master,
            'derived': True,         # 权威 master 字段本就不存在，按需求降序/SKU升序派生
            'master_derived': True,  # 前端据此标「派生主SKU·待确认」
        })
    return jsonify({'ok': True, 'available': True, 'groups': out, 'count': len(out)})


@bp.route('/api/special-demand', methods=['GET'])
def api_special_get():
    """读特殊需求清单；需求表版本变了就自动清空并留痕。"""
    return jsonify(_special_state())


@bp.route('/api/special-demand', methods=['POST'])
def api_special_put():
    """保存特殊需求清单：items=[{sku, warehouses:[仓1,仓2], note?}]，SKU 唯一（重复行合并仓）。"""
    body = request.get_json(force=True, silent=True) or {}
    items = body.get('items')
    if not isinstance(items, list):
        return jsonify({'ok': False, 'msg': 'items 必须是数组'}), 400
    if len(items) > 2000:
        return jsonify({'ok': False, 'msg': '特殊需求清单最多 2000 行'}), 400

    merged = {}
    order = []
    for it in items:
        if not isinstance(it, dict):
            continue
        sku = str(it.get('sku') or '').strip()
        if not sku:
            return jsonify({'ok': False, 'msg': '存在 SKU 为空的行'}), 400
        whs = it.get('warehouses')
        if isinstance(whs, str):
            whs = [whs]
        if not isinstance(whs, list):
            whs = []
        whs = [str(w).strip() for w in whs if str(w or '').strip()]
        if not whs:
            return jsonify({'ok': False, 'msg': 'SKU ' + sku + ' 未指定任何仓库'}), 400
        for w in whs:
            if _norm(w) in _PLATFORM_WAREHOUSES:
                return jsonify({'ok': False, 'msg': 'SKU ' + sku + ' 指定了平台仓 ' + w + '（不参与调拨）'}), 400
        key = sku.upper()
        if key not in merged:
            merged[key] = {'sku': sku, 'warehouses': [], 'note': str(it.get('note') or '')}
            order.append(key)
        for w in whs:
            if w not in merged[key]['warehouses']:
                merged[key]['warehouses'].append(w)
    clean = [merged[k] for k in order]

    # 防止页面停留期间后台换了需求表：若版本变了先让管理员刷新，避免把旧清单写回新版本。
    rec = _special_load()
    sig = _demand_signature()
    if sig and rec.get('demand_sig') and str(rec['demand_sig']) != sig:
        return jsonify({'ok': False, 'code': 409,
                        'msg': '需调拨需求表已更新，特殊需求清单已清空，请刷新页面后重新维护'}), 409

    now = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    new_rec = {'version': _SPECIAL_VERSION, 'demand_sig': sig, 'items': clean,
               'updated_at': now}
    if not _special_save(new_rec):
        return jsonify({'ok': False, 'msg': '特殊需求清单写入失败（本地与云端均不可用）'}), 500
    return jsonify({'ok': True, 'items': clean, 'count': len(clean),
                    'demand_sig': sig, 'updated_at': now, 'cleared': False})


@bp.route('/api/snapshot', methods=['POST'])
def api_snapshot_put():
    """写结果快照：gzip+JSON，batch_id 幂等（同 id 覆盖）。"""
    body = request.get_json(force=True, silent=True) or {}
    bid = str(body.get('batch_id') or '')
    if not _batch_id_valid(bid):
        return jsonify({'ok': False, 'msg': 'batch_id 非法（允许字母数字/下划线/连字符，≤64）'}), 400
    payload = body.get('payload')
    if not isinstance(payload, dict):
        return jsonify({'ok': False, 'msg': 'payload 必须是对象'}), 400
    name = 'alloc_' + bid
    raw = json.dumps({'batch_id': bid, 'params': body.get('params') or ALLOC_PARAMS,
                      'payload': payload,
                      'created_at': datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')},
                     ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    gz = gzip.compress(raw, compresslevel=6)
    fp = str(body.get('fp') or hashlib_md5(raw))
    ok = storage.page_snapshot_put(name, fp, gz)
    if not ok:
        return jsonify({'ok': False, 'msg': '快照写入失败（本地与云端均不可用）'}), 500
    return jsonify({'ok': True, 'batch_id': bid, 'fp': fp})


@bp.route('/api/snapshot/<batch_id>', methods=['GET'])
def api_snapshot_get(batch_id):
    """读结果快照：gzip+JSON 直出。"""
    if not _batch_id_valid(batch_id):
        return jsonify({'ok': False, 'msg': 'batch_id 非法'}), 400
    rec = storage.page_snapshot_get('alloc_' + batch_id)
    if not rec or not rec.get('gz'):
        return jsonify({'ok': False, 'msg': '快照不存在'}), 404
    resp = Response(rec['gz'], mimetype='application/json')
    resp.headers['Content-Encoding'] = 'gzip'
    resp.headers['ETag'] = '"%s"' % rec.get('fp', '')
    resp.headers['Cache-Control'] = 'no-cache'
    resp.headers.add('Vary', 'Accept-Encoding')
    return resp


def hashlib_md5(data):
    import hashlib
    return hashlib.md5(data).hexdigest()[:16]
