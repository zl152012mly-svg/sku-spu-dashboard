# -*- coding: utf-8 -*-
r"""
todo_routes.py —— 日常待办模块后端蓝图，挂载 /todo
====================================================
三类待办：跨部门协同(cross_dept) / 组内协同(group) / 个人待办(personal)
工作内容：事务项(matter) / 产品项(product: ad_plan 投广规划 | price 价格调整 | listing 上架规划)
逐条字段：待办事项(title)、待办时间(due_date 截止日期)、状态(status todo/doing/done，即「是否完成跟进」)、
      跟进备注(follow_note)、协同人员(collaborators，逗号分隔，任何人名自由填写)、创建人(owner)、创建/更新时间。
      子记录(subitems)：选填 [{id,title,status,done_at}]，可单独跟进完结（如冗余产品上架：ZBEXH0328 / CHS1043 / CHM0565）；
      有子记录时父待办状态按子记录自动汇总（全部完成=done，有人推进=doing，全未开始=todo）。

鉴权与可见性
------------
- 整个模块仅管理员（role=admin）可查看/使用：
  未登录页面跳 /login、API 401；非管理员（sub）页面返回 403 提示页、API 返回 403。
- 「个人待办」严格私有：只有创建人自己看得到、改得了；协同类管理员可见可改。
- 协同类删除限创建人或管理员；个人待办只能创建人删除。
- 提醒设置（企业微信群机器人 webhook）仅管理员可读写（模块本身已仅管理员可用）。

存储
----
复用 common_store（OSS 优先 + 本地 na_data/todo/board.json 双写），单文件 JSON + 进程内锁。
"""
import os
import re
import json
import uuid
import datetime
import threading
import urllib.request
from functools import wraps

from flask import Blueprint, request, jsonify, redirect, Response, render_template_string

import auth

try:
    from zoneinfo import ZoneInfo
    _TZ = ZoneInfo('Asia/Shanghai')
except Exception:  # pragma: no cover
    _TZ = None

bp = Blueprint('todo', __name__, url_prefix='/todo')

_BASE = os.path.dirname(os.path.abspath(__file__))
_HTML_PATH = os.path.join(_BASE, 'todo_app', 'index.html')
_TODO_KEY = 'todo/board.json'
_LOCK = threading.Lock()

TODO_TYPES = ('cross_dept', 'group', 'personal')
WORK_KINDS = ('matter', 'product')
PRODUCT_TYPES = ('ad_plan', 'price', 'listing')
STATUSES = ('todo', 'doing', 'done')
TIME_RE = re.compile(r'^([01]\d|2[0-3]):[0-5]\d$')
DATE_RE = re.compile(r'^\d{4}-\d{2}-\d{2}$')


# ============================ 时间/存储辅助 ============================
def _now():
    if _TZ is not None:
        return datetime.datetime.now(_TZ)
    return datetime.datetime.now()


def now_str():
    return _now().strftime('%Y-%m-%d %H:%M:%S')


def today_str():
    return _now().strftime('%Y-%m-%d')


def _default_board():
    return {
        'version': 1,
        'items': [],
        'settings': {'notify': {'enabled': False, 'time': '09:30', 'webhook': ''}},
        'updated_at': '',
    }


def _normalize_board(rec):
    if not isinstance(rec, dict):
        return _default_board()
    raw = rec.get('items')
    items = []
    if isinstance(raw, list):
        for it in raw:
            if isinstance(it, dict) and str(it.get('id') or '').strip():
                it = dict(it)
                it['subitems'] = _norm_subitems(it.get('subitems'))
                items.append(it)
    settings = rec.get('settings') if isinstance(rec.get('settings'), dict) else {}
    notify = settings.get('notify') if isinstance(settings.get('notify'), dict) else {}
    t = str(notify.get('time') or '09:30')
    if not TIME_RE.fullmatch(t):
        t = '09:30'
    return {
        'version': 1,
        'items': items,
        'settings': {
            'notify': {
                'enabled': bool(notify.get('enabled')),
                'time': t,
                'webhook': str(notify.get('webhook') or '').strip(),
            }
        },
        'updated_at': str(rec.get('updated_at') or ''),
    }


def _load():
    """OSS 优先，失败回退本地 na_data/todo/board.json（与写路径对称）。"""
    rec = None
    try:
        import common_store as cs
        rec = cs.read_json(cs.BUCKET_UPLOADS, _TODO_KEY)
    except Exception:
        rec = None
    if not isinstance(rec, dict):
        try:
            import common_store as cs
            p = cs.NA_DATA_DIR / _TODO_KEY
            rec = json.loads(p.read_text(encoding='utf-8')) if p.exists() else None
        except Exception:
            rec = None
    return _normalize_board(rec)


def _save(board):
    board['updated_at'] = now_str()
    board['version'] = 1
    ok = False
    try:
        import common_store as cs
        ok = bool(cs.write_json(cs.BUCKET_UPLOADS, _TODO_KEY, board))
    except Exception:
        ok = False
    if not ok:
        try:
            import common_store as cs
            ok = (cs.NA_DATA_DIR / _TODO_KEY).exists()
        except Exception:
            ok = False
    return ok


# ============================ 权限/字段辅助 ============================
def _visible(it, me):
    """个人待办仅创建人可见；协同类所有人可见。"""
    return it.get('todo_type') != 'personal' or it.get('owner') == me


def _users(me=''):
    try:
        names = list(auth.load_accounts().keys())
    except Exception:
        names = []
    out = ['管理员'] + [n for n in names if n and n != '管理员']
    if me and me not in out:
        out.append(me)
    return out


def _clean_collab(v):
    if isinstance(v, list):
        parts = [str(x).strip() for x in v]
    else:
        parts = re.split(r'[,，、;；/\n]+', str(v or ''))
    out = []
    for p in parts:
        p = p.strip()
        if p and p not in out:
            out.append(p)
    s = ','.join(out)
    return s[:200]


def _gen_id():
    return 't_' + _now().strftime('%Y%m%d%H%M%S') + '_' + uuid.uuid4().hex[:6]


MAX_SUBITEMS = 80
SUB_TITLE_MAX = 200


def _gen_sub_id():
    return 's_' + uuid.uuid4().hex[:10]


def _norm_subitems(raw):
    """规整子记录为 [{id,title,status,done_at}]。
    支持 list[dict]（标准）/ list[str] / 换行文本；空标题忽略；非法状态回落 todo；最多 80 条。"""
    if isinstance(raw, str):
        raw = re.split(r'[\r\n]+', raw)
    if not isinstance(raw, list):
        return []
    out = []
    seen = set()
    for x in raw:
        if isinstance(x, str):
            title, status, sid, done_at = x, 'todo', '', ''
        elif isinstance(x, dict):
            title = str(x.get('title') if x.get('title') is not None else (x.get('text') or '')).strip()
            status = str(x.get('status') or 'todo').strip()
            sid = str(x.get('id') or '').strip()
            done_at = str(x.get('done_at') or '').strip()
        else:
            continue
        if not title:
            continue
        if status not in STATUSES:
            status = 'todo'
        if not re.fullmatch(r'[A-Za-z0-9_\-]{1,40}', sid) or sid in seen:
            sid = _gen_sub_id()
            while sid in seen:
                sid = _gen_sub_id()
        seen.add(sid)
        out.append({
            'id': sid,
            'title': title[:SUB_TITLE_MAX],
            'status': status,
            'done_at': done_at if status == 'done' else '',
        })
        if len(out) >= MAX_SUBITEMS:
            break
    return out


def _derive_status(subitems, fallback='todo'):
    """有子记录时：全部完成→done；有人推进(doing/done)→doing；全未开始→todo。"""
    if not subitems:
        return fallback
    sts = [str(s.get('status') or 'todo') for s in subitems]
    if all(x == 'done' for x in sts):
        return 'done'
    if any(x in ('done', 'doing') for x in sts):
        return 'doing'
    return 'todo'


def _send_wecom(webhook, text, timeout=8):
    """POST 文本消息到企业微信群机器人。返回 (ok, 说明)。"""
    body = json.dumps({'msgtype': 'text', 'text': {'content': text}}, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(webhook, data=body,
                                 headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            out = json.loads(resp.read().decode('utf-8'))
        if out.get('errcode') == 0:
            return True, 'ok'
        return False, 'errcode=%s errmsg=%s' % (out.get('errcode'), out.get('errmsg'))
    except Exception as e:
        return False, '%s: %s' % (type(e).__name__, e)


# ============================ 蓝图鉴权（全局守卫不管 /todo/*） ============================
_NO_ACCESS_HTML = (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    '<title>仅管理员可查看</title>'
    '<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;'
    'background:#f1f5f9;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#334155}'
    '.box{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:28px 34px;text-align:center;'
    'box-shadow:0 8px 24px rgba(15,23,42,.08)}h3{margin:0 0 8px;font-size:16px}'
    'p{margin:6px 0 14px;font-size:13px;color:#64748b}a{color:#2563eb;text-decoration:none;font-size:13px}</style>'
    '</head><body><div class="box"><h3>🔒 日常待办仅管理员可查看</h3>'
    '<p>当前账号无访问权限（仅管理员角色可用）。</p>'
    '<a href="/">← 返回工作台</a></div></body></html>'
)


@bp.before_request
def _todo_guard():
    # 全局 before_request 只默认拒绝 /api/* 与 /na/*；/todo/* 由本蓝图自己判断登录态与角色
    role = auth.current_role()
    if role is None:
        if request.path.startswith('/todo/api/'):
            return jsonify({'ok': False, 'msg': 'unauthorized', 'auth': False}), 401
        return redirect('/login')
    if role != 'admin':
        if request.path.startswith('/todo/api/'):
            return jsonify({'ok': False, 'msg': '仅管理员可访问日常待办'}), 403
        return Response(_NO_ACCESS_HTML, mimetype='text/html; charset=utf-8', status=403)
    return None


# ============================ 页面 ============================
@bp.route('/', methods=['GET'])
@bp.route('/index.html', methods=['GET'])
def todo_page():
    if not os.path.exists(_HTML_PATH):
        return Response(
            '<!doctype html><meta charset="utf-8"><h3>日常待办前端尚未部署</h3>'
            '<p>缺少 todo_app/index.html；后端接口已就绪。</p>',
            mimetype='text/html; charset=utf-8', status=200)
    with open(_HTML_PATH, encoding='utf-8') as f:
        html = f.read()
    inject = ("<script>window.TODO_API_BASE='/todo/api';"
              "window.ASSET_VER='{{ ASSET_VER }}';</script>")
    if 'window.TODO_API_BASE' not in html.split('</head>')[0]:
        html = re.sub(r'(<head[^>]*>)', lambda m: m.group(1) + '\n' + inject, html, count=1)
    html = render_template_string(html)
    return Response(html, mimetype='text/html; charset=utf-8')


# ============================ API ============================
@bp.route('/api/board', methods=['GET'])
def api_board():
    me = auth.current_user() or '未知'
    role = auth.current_role() or ''
    with _LOCK:
        board = _load()
    items = [it for it in board['items'] if _visible(it, me)]
    out = {
        'ok': True,
        'me': {'name': me, 'role': role},
        'users': _users(me),
        'items': items,
        'today': today_str(),
        'server_now': now_str(),
        'updated_at': board['updated_at'],
    }
    notify = board['settings']['notify']
    if role == 'admin':
        out['settings'] = {'notify': dict(notify)}
    else:
        out['settings'] = {'notify': {'enabled': notify['enabled'], 'time': notify['time']}}
    return jsonify(out)


@bp.route('/api/item', methods=['POST'])
def api_item_save():
    """新建 / 更新一条待办。body 带 id=更新，不带=新建。"""
    body = request.get_json(force=True, silent=True) or {}
    me = auth.current_user() or '未知'
    role = auth.current_role() or ''
    item_id = str(body.get('id') or '').strip()

    title = str(body.get('title') or '').strip()
    if not title:
        return jsonify({'ok': False, 'msg': '待办事项不能为空'}), 400
    if len(title) > 300:
        return jsonify({'ok': False, 'msg': '待办事项最多 300 字'}), 400

    ttype = str(body.get('todo_type') or '').strip()
    if ttype not in TODO_TYPES:
        return jsonify({'ok': False, 'msg': '待办类型不合法'}), 400

    kind = str(body.get('work_kind') or 'matter').strip()
    if kind not in WORK_KINDS:
        return jsonify({'ok': False, 'msg': '工作内容不合法'}), 400
    ptype = str(body.get('product_type') or '').strip()
    if kind == 'product':
        if ptype not in PRODUCT_TYPES:
            return jsonify({'ok': False, 'msg': '产品项需选择：投广规划 / 价格调整 / 上架规划'}), 400
    else:
        ptype = ''

    due = str(body.get('due_date') or '').strip()
    if due:
        if not DATE_RE.fullmatch(due):
            return jsonify({'ok': False, 'msg': '待办时间格式应为 YYYY-MM-DD'}), 400
        try:
            datetime.date.fromisoformat(due)
        except ValueError:
            return jsonify({'ok': False, 'msg': '待办时间不是有效日期'}), 400

    status = str(body.get('status') or '').strip() or ('todo' if not item_id else '')
    if status and status not in STATUSES:
        return jsonify({'ok': False, 'msg': '状态不合法'}), 400

    note = str(body.get('follow_note') or '').strip()
    if len(note) > 2000:
        return jsonify({'ok': False, 'msg': '跟进备注最多 2000 字'}), 400
    collab = _clean_collab(body.get('collaborators'))

    # 子记录：请求里带了 subitems（含空数组）才替换；未带则更新时保留原样
    sub_provided = ('subitems' in body) and (body.get('subitems') is not None)
    subitems = _norm_subitems(body.get('subitems')) if sub_provided else []

    with _LOCK:
        board = _load()
        items = board['items']
        old = None
        if item_id:
            old = next((it for it in items if it.get('id') == item_id), None)
            if old is None:
                return jsonify({'ok': False, 'msg': '待办不存在（可能已被删除）'}), 404
            if not _visible(old, me):
                return jsonify({'ok': False, 'msg': '无权操作该待办'}), 403
            # 协同待办改成「个人待办」= 藏起来，仅创建人可做
            if ttype == 'personal' and old.get('owner') != me:
                return jsonify({'ok': False, 'msg': '仅创建人可把待办设为个人待办'}), 403
            if not status:
                status = old.get('status') or 'todo'
            owner = old.get('owner') or me
            created_at = old.get('created_at') or now_str()
            done_at = old.get('done_at') or ''
            if not sub_provided:
                subitems = _norm_subitems(old.get('subitems'))
        else:
            if not status:
                status = 'todo'
            owner = me
            created_at = now_str()
            done_at = ''

        now = now_str()
        if subitems:
            # 有子记录：父待办状态按子记录汇总自动决定
            status = _derive_status(subitems, status)
            for s in subitems:
                if s.get('status') == 'done':
                    if not s.get('done_at'):
                        s['done_at'] = now
                else:
                    s['done_at'] = ''
        if status == 'done':
            if not done_at:
                done_at = now
        else:
            done_at = ''

        item = {
            'id': old['id'] if old else _gen_id(),
            'title': title,
            'todo_type': ttype,
            'work_kind': kind,
            'product_type': ptype,
            'due_date': due,
            'status': status,
            'follow_note': note,
            'collaborators': collab,
            'subitems': subitems,
            'owner': owner,
            'created_at': created_at,
            'updated_at': now,
            'updated_by': me,
            'done_at': done_at,
        }
        if old is not None:
            idx = items.index(old)
            items[idx] = item
        else:
            items.append(item)
        if not _save(board):
            return jsonify({'ok': False, 'msg': '保存失败（本地与云端均不可用）'}), 500
        vis = [it for it in items if _visible(it, me)]

    return jsonify({'ok': True, 'item': item, 'items': vis,
                    'server_now': now, 'updated_at': board['updated_at']})


@bp.route('/api/subitem', methods=['POST'])
def api_subitem_status():
    """快速更新某条子记录的状态：{id: 待办id, sub_id: 子记录id, status: todo/doing/done}。
    父待办状态按子记录自动汇总（全部完成=已完成；有人推进=跟进中；全未开始=未开始）。"""
    body = request.get_json(force=True, silent=True) or {}
    item_id = str(body.get('id') or '').strip()
    sub_id = str(body.get('sub_id') or '').strip()
    st = str(body.get('status') or '').strip()
    if not item_id or not sub_id:
        return jsonify({'ok': False, 'msg': '缺少待办 id 或子记录 id'}), 400
    if st not in STATUSES:
        return jsonify({'ok': False, 'msg': '子记录状态不合法'}), 400
    me = auth.current_user() or '未知'
    with _LOCK:
        board = _load()
        items = board['items']
        it = next((x for x in items if x.get('id') == item_id), None)
        if it is None:
            return jsonify({'ok': False, 'msg': '待办不存在（可能已被删除）'}), 404
        if not _visible(it, me):
            return jsonify({'ok': False, 'msg': '无权操作该待办'}), 403
        subs = _norm_subitems(it.get('subitems'))
        target = next((s for s in subs if s.get('id') == sub_id), None)
        if target is None:
            return jsonify({'ok': False, 'msg': '子记录不存在（可能已被删除）'}), 404
        now = now_str()
        target['status'] = st
        target['done_at'] = now if st == 'done' else ''
        old_status = it.get('status') or 'todo'
        new_status = _derive_status(subs, old_status)
        it['subitems'] = subs
        it['status'] = new_status
        if new_status == 'done':
            it['done_at'] = it.get('done_at') or now
        else:
            it['done_at'] = ''
        it['updated_at'] = now
        it['updated_by'] = me
        if not _save(board):
            return jsonify({'ok': False, 'msg': '保存失败（本地与云端均不可用）'}), 500
        vis = [x for x in items if _visible(x, me)]
    return jsonify({'ok': True, 'item': it, 'items': vis,
                    'server_now': now, 'updated_at': board['updated_at']})


@bp.route('/api/delete', methods=['POST'])
def api_item_delete():
    body = request.get_json(force=True, silent=True) or {}
    item_id = str(body.get('id') or '').strip()
    if not item_id:
        return jsonify({'ok': False, 'msg': '缺少 id'}), 400
    me = auth.current_user() or '未知'
    role = auth.current_role() or ''
    with _LOCK:
        board = _load()
        items = board['items']
        old = next((it for it in items if it.get('id') == item_id), None)
        if old is None:
            return jsonify({'ok': False, 'msg': '待办不存在（可能已被删除）'}), 404
        if not _visible(old, me):
            return jsonify({'ok': False, 'msg': '无权操作该待办'}), 403
        if old.get('todo_type') == 'personal':
            if old.get('owner') != me:
                return jsonify({'ok': False, 'msg': '个人待办只有创建人能删除'}), 403
        else:
            if old.get('owner') != me and role != 'admin':
                return jsonify({'ok': False, 'msg': '协同待办仅创建人或管理员可删除'}), 403
        items.remove(old)
        if not _save(board):
            return jsonify({'ok': False, 'msg': '保存失败（本地与云端均不可用）'}), 500
        vis = [it for it in items if _visible(it, me)]
    return jsonify({'ok': True, 'deleted': item_id, 'items': vis,
                    'updated_at': board['updated_at']})


@bp.route('/api/notify', methods=['POST'])
def api_notify_save():
    """保存企微提醒设置（仅管理员）：{enabled, time:'HH:MM', webhook}"""
    if auth.current_role() != 'admin':
        return jsonify({'ok': False, 'msg': '仅管理员可修改提醒设置'}), 403
    body = request.get_json(force=True, silent=True) or {}
    enabled = bool(body.get('enabled'))
    t = str(body.get('time') or '09:30').strip()
    if not TIME_RE.fullmatch(t):
        return jsonify({'ok': False, 'msg': '提醒时间格式应为 HH:MM（如 09:30）'}), 400
    wh = str(body.get('webhook') or '').strip()
    if wh and not (wh.startswith('http://') or wh.startswith('https://')):
        return jsonify({'ok': False, 'msg': 'webhook 需以 http:// 或 https:// 开头'}), 400
    with _LOCK:
        board = _load()
        board['settings']['notify'] = {'enabled': enabled, 'time': t, 'webhook': wh}
        if not _save(board):
            return jsonify({'ok': False, 'msg': '保存失败（本地与云端均不可用）'}), 500
    return jsonify({'ok': True, 'settings': board['settings'], 'updated_at': board['updated_at']})


@bp.route('/api/notify/test', methods=['POST'])
def api_notify_test():
    """发送一条测试消息到已保存（或请求里带的）webhook。仅管理员。"""
    if auth.current_role() != 'admin':
        return jsonify({'ok': False, 'msg': '仅管理员可发送测试'}), 403
    body = request.get_json(force=True, silent=True) or {}
    wh = str(body.get('webhook') or '').strip()
    if not wh:
        with _LOCK:
            wh = _load()['settings']['notify']['webhook']
    if not wh:
        return jsonify({'ok': False, 'msg': '请先填写并保存企业微信群机器人 webhook'}), 400
    ok, why = _send_wecom(
        wh, '【日常待办】提醒测试：企业微信群机器人已接通（来自数据运营工作台 · 日常待办）。')
    if ok:
        return jsonify({'ok': True, 'msg': '测试消息已发送，请到群里查看'})
    return jsonify({'ok': False, 'msg': '发送失败：' + str(why)[:200]}), 502
