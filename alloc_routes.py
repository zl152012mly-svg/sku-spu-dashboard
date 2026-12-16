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
  三槽（alloc_demand/alloc_stock/alloc_dims）在【系统设置→数据源管理】统一上传；
  本模块只读引用 na_routes.DATA_SOURCES 的 pattern，用 na_routes/na_core 现有定位助手
  找文件（本地盘或云端 ensure_data_file_local），用 openpyxl 解析首 sheet 为行数组。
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
HEADER_ALIASES = {
    'alloc_demand': {
        'sku': ['sku', 'ns sku', 'nssku'],
        'demand_qty': ['数量', '需求数量', 'demand qty', 'qty'],
        'dest_warehouse': ['目的仓', '需求仓', 'dest warehouse'],
    },
    'alloc_stock': {
        'warehouse_code': ['仓库', '仓', 'warehouse', 'warehouse code'],
        'sku': ['sku', 'ns sku', 'nssku'],
        'available_qty': ['可用量', '库存', 'available', 'available qty'],
    },
    'alloc_dims': {
        'sku': ['sku', 'ns sku', 'nssku'],
        'pkg_length_in': ['包装长', '包装长度', 'length', 'pkg length'],
        'pkg_width_in': ['包装宽', '包装宽度', 'width', 'pkg width'],
        'pkg_height_in': ['包装高', '包装高度', 'height', 'pkg height'],
        'unit_volume_m3': ['单件体积', '体积', 'volume'],
        'unit_gross_weight_lb': ['包装毛重', '毛重', '包装毛重（磅）', 'weight', 'gross weight'],
        'irregular_short_in': ['矮_01', '矮边', '包装高度矮_01'],
        'irregular_long_in': ['高_01', '高边', '包装高度高_01'],
    },
}

# 三槽 -> DATA_SOURCES id 映射（pattern 由 na_routes.DATA_SOURCES 提供，不重复定义）
_SLOT_SOURCE_ID = {
    'alloc_demand': 'alloc_demand',
    'alloc_stock': 'alloc_stock',
    'alloc_dims': 'alloc_dims',
}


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


def _read_xlsx_rows(path, header_aliases, limit=None):
    """读首 sheet：按固定别名映射归一表头，返回 (rows, 原表头, 命中列数)。"""
    import openpyxl
    wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
    try:
        ws = wb[wb.sheetnames[0]]
        raw = list(ws.iter_rows(values_only=True))
    finally:
        wb.close()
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


def _slot_payload(slot, with_rows=True, row_limit=5000):
    path, info = _locate_slot(slot)
    out = {
        'ready': False,
        'rows': 0,
        'updated_at': info.get('modified', ''),
        'file': info.get('name', ''),
        'error': info.get('error', ''),
        'aliases': HEADER_ALIASES.get(slot, {}),
        'data': [],
    }
    if path is None:
        return out
    try:
        rows, header, hits = _read_xlsx_rows(path, HEADER_ALIASES[slot],
                                             limit=row_limit if with_rows else 0)
        out['ready'] = True
        out['rows'] = len(rows)
        out['header'] = header
        out['alias_hits'] = hits
        out['data'] = rows if with_rows else []
    except Exception as e:
        out['error'] = '%s: %s' % (type(e).__name__, str(e)[:160])
    return out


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
        row_limit = int(request.args.get('limit', '5000'))
    except (TypeError, ValueError):
        row_limit = 5000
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
        }

    now = datetime.datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    return jsonify({
        'ok': True,
        'isAdmin': True,
        'params': ALLOC_PARAMS,
        'aliases': HEADER_ALIASES,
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
