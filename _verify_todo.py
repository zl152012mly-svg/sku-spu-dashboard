# -*- coding: utf-8 -*-
"""本地验证：日常待办模块 /todo（后端 API + 可见性/权限 + 企微提醒 + 前端/部署契约）。

运行（deploy/ 目录）：
  PYTHONPATH="<flask site-packages>" python _verify_todo.py
说明：不读写真实 accounts.json / 真实待办数据（用 monkeypatch + 临时 key）。
"""
import os
import re
import sys
import json
import tempfile
import datetime
import subprocess

DEPLOY = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, DEPLOY)

import auth
import app as appmod
import todo_routes as T
import todo_notify as N

passes, fails = [], []


def chk(name, cond, detail=None):
    (passes if cond else fails).append(name)
    tag = 'PASS' if cond else 'FAIL'
    extra = ''
    if detail is not None and (not cond or os.environ.get('V_VERBOSE')):
        extra = ' -> ' + str(detail)[:200]
    print('  [%s] %s%s' % (tag, name, extra))


# ---------------------------------------------------------------------------
# 隔离：临时 board key + 假账号名单（绝不触碰 deploy/accounts.json）
# ---------------------------------------------------------------------------
TMP_KEY = 'todo/_verify_todo_tmp.json'
T._TODO_KEY = TMP_KEY
FAKE_ACCOUNTS = {'运营A': 'pass-a', '运营B': 'pass-b'}
_orig_load_accounts = auth.load_accounts
auth.load_accounts = lambda: dict(FAKE_ACCOUNTS)

import common_store
TMP_BOARD = common_store.NA_DATA_DIR / TMP_KEY
TMP_STATE = common_store.NA_DATA_DIR / 'todo_notify_state.json'

started = datetime.datetime.now()

try:
    # =====================================================================
    print('=' * 78)
    print('A. 静态契约（文件 / 页面 / 部署脚本）')
    print('=' * 78)

    html_path = os.path.join(DEPLOY, 'todo_app', 'index.html')
    html = open(html_path, encoding='utf-8').read()
    for kw in ('日常待办', '跨部门协同', '组内协同', '个人待办', '事务项',
               '投广规划', '价格调整', '上架规划', '协同人员', '跟进备注', '待办时间',
               'btnExport', 'btnNotify', 'xlsx.full.min.js', 'TODO_API_BASE',
               '仅管理员可查看'):
        chk('页面含关键元素/文案: ' + kw, kw in html)

    # 三种视图（默认列表 + 可切看板/时间轴）
    for kw in ('id="viewSwitch"', 'data-view="table"', 'data-view="board"', 'data-view="timeline"',
               'function renderTable', 'function renderBoard', 'function renderTimeline',
               'bd-cols', 'tl-day', "localStorage.getItem('todo_view')", "localStorage.setItem('todo_view'"):
        chk('三种视图契约: ' + kw, kw in html)
    chk('视图切换默认选中列表', 'class="vs-btn on" data-view="table"' in html)
    chk('行内操作按 [data-id] 定位（列表/看板/时间轴通用）',
        html.count("closest('[data-id]')") >= 2 and 'var tr = t.closest' not in html)

    # 子记录（可单独跟进完结）+ 协同人员自由编辑
    for kw in ('id="edSubList"', 'id="edSubInput"', 'data-act="subdone"', 'function subsHtml',
               'function subProgHtml', 'function quickSubStatus', '/subitem', 'function deriveParentStatus',
               'id="edCollabText"', 'function collabSuggestions', '自由填写', '子记录'):
        chk('子记录/协同自由编辑契约: ' + kw, kw in html)
    chk('协同人员不再依赖逐个添加按钮（改为自由文本输入框）',
        'btnCollabAdd' not in html and 'edCollabInput' not in html and 'addCollabFromInput' not in html)
    chk('有子记录时总状态下拉禁用（由子项自动汇总）',
        'hasSubs ? \' disabled title="有子记录：总状态由子记录自动汇总"\'' in html)
    chk('导出含子记录列', "'子记录'" in html and "'子记录'" in html.split('function exportXlsx')[1][:2500])

    console_html = open(os.path.join(DEPLOY, 'templates', 'console_index.html'), encoding='utf-8').read()
    chk('console 导航含 todo', 'data-view="todo"' in console_html)
    _ai = console_html.find('{% if is_admin %}')
    _ti = console_html.find('data-view="todo"')
    _ei = console_html.find('{% endif %}', _ai) if _ai >= 0 else -1
    chk('console todo 入口仅管理员可见（收进第一个 is_admin 块内）',
        _ai >= 0 and _ai < _ti < _ei, (_ai, _ti, _ei))
    chk('console 身份显示含 user_name', 'user_name' in console_html)

    app_src = open(os.path.join(DEPLOY, 'app.py'), encoding='utf-8').read()
    chk('app.py 注册 todo 蓝图', 'from todo_routes import bp as todo_bp' in app_src)
    chk('app.py 版本号清单含 todo 页面', "'todo_app/index.html'" in app_src)
    chk('app.py console 传 user_name', 'user_name=auth.current_user()' in app_src)

    auth_src = open(os.path.join(DEPLOY, 'auth.py'), encoding='utf-8').read()
    chk('auth.py 有 attempt_login_identity', 'def attempt_login_identity' in auth_src)
    chk('auth.py 有 current_user', 'def current_user' in auth_src)
    chk('auth.py 登录写 session[\'user\']', "session['user'] = ident['user']" in auth_src)

    routes_src = open(os.path.join(DEPLOY, 'todo_routes.py'), encoding='utf-8').read()
    for kw in ("url_prefix='/todo'", '@bp.route(\'/api/board', '@bp.route(\'/api/item',
               '@bp.route(\'/api/subitem', '@bp.route(\'/api/delete', '@bp.route(\'/api/notify',
               '@bp.route(\'/api/notify/test', 'def _norm_subitems', 'def _derive_status',
               '_NO_ACCESS_HTML', '仅管理员可访问日常待办', "if role != 'admin':",
               'return Response(_NO_ACCESS_HTML'):
        chk('todo_routes.py 契约: ' + kw, kw in routes_src)

    ecs = open(os.path.join(DEPLOY, 'ecs_step4_update.sh'), encoding='utf-8').read()
    chk('ecs 拉取清单含 todo_routes.py', 'pull todo_routes.py' in ecs)
    chk('ecs 拉取清单含 todo_app/index.html', 'pull todo_app/index.html' in ecs)
    chk('ecs 拉取清单含 todo_notify.py', 'pull todo_notify.py' in ecs)
    chk('ecs 4.50 自查段存在', '4.50' in ecs and '日常待办' in ecs)
    _after_pull = ecs.split('say "1. 拉取最新代码"', 1)[1][:400] if 'say "1. 拉取最新代码"' in ecs else ''
    chk('ecs mkdir 含 todo_app', 'mkdir -p' in _after_pull and 'todo_app' in _after_pull)

    # 前端内联 JS 语法检查（提取最后一个 <script> 块，交给 node --check）
    m = re.findall(r'<script>\s*(.*?)\s*</script>', html, re.S)
    js_ok = False
    js_err = 'no inline script'
    if m:
        tmp_js = os.path.join(tempfile.gettempdir(), '_verify_todo_inline.js')
        open(tmp_js, 'w', encoding='utf-8').write(m[-1])
        try:
            p = subprocess.run(['node', '--check', tmp_js], capture_output=True, text=True, timeout=30)
            js_ok = (p.returncode == 0)
            js_err = (p.stderr or '')[:300]
        except Exception as e:
            js_err = str(e)
    chk('页面内联 JS 语法通过 node --check', js_ok, js_err)

    # =====================================================================
    print('=' * 78)
    print('B. 运行时：鉴权 / 可见性 / 权限 / 校验（Flask test_client）')
    print('=' * 78)
    c_anon = appmod.app.test_client()
    c_admin = appmod.app.test_client()
    c_a = appmod.app.test_client()
    c_b = appmod.app.test_client()

    def as_user(client, role, user):
        with client.session_transaction() as s:
            s['role'] = role
            s['user'] = user

    # 未登录
    r = c_anon.get('/todo/')
    chk('未登录 /todo/ → 302 登录页', r.status_code in (301, 302) and '/login' in (r.headers.get('Location') or ''),
        (r.status_code, r.headers.get('Location')))
    r = c_anon.get('/todo/api/board')
    chk('未登录 /todo/api/board → 401', r.status_code == 401, r.status_code)
    r = c_anon.post('/todo/api/item', json={'title': 'x'})
    chk('未登录 /todo/api/item → 401', r.status_code == 401, r.status_code)

    as_user(c_admin, 'admin', '管理员')
    as_user(c_a, 'sub', '运营A')
    as_user(c_b, 'sub', '运营B')

    # 页面鉴权：仅管理员角色可查看/使用
    r = c_admin.get('/todo/')
    body = r.get_data(as_text=True)
    chk('管理员 GET /todo/ 200', r.status_code == 200, r.status_code)
    chk('页面 ASSET_VER 已渲染（无字面量 {{ ASSET_VER }}）',
        '{{ ASSET_VER }}' not in body and 'TODO_API_BASE' in body)
    r = c_a.get('/todo/')
    _b403 = r.get_data(as_text=True)
    chk('运营 GET /todo/ → 403 仅管理员提示页',
        r.status_code == 403 and '仅管理员可查看' in _b403, r.status_code)
    r = c_a.get('/todo/api/board')
    chk('运营 GET /todo/api/board → 403', r.status_code == 403
        and (r.get_json() or {}).get('ok') is False, r.status_code)
    r = c_a.post('/todo/api/item', json={
        'title': '运营A越权新建', 'todo_type': 'group', 'work_kind': 'matter', 'due_date': '2026-12-25'})
    chk('运营 POST /todo/api/item → 403', r.status_code == 403, r.status_code)
    r = c_a.post('/todo/api/delete', json={'id': 't_x'})
    chk('运营 POST /todo/api/delete → 403', r.status_code == 403, r.status_code)
    r = c_a.post('/todo/api/subitem', json={'id': 't_x', 'sub_id': 's_x', 'status': 'done'})
    chk('运营 POST /todo/api/subitem → 403', r.status_code == 403, r.status_code)
    r = c_a.post('/todo/api/notify', json={'enabled': True, 'time': '09:30', 'webhook': 'https://qyapi.weixin.qq.com/x'})
    chk('运营 POST /todo/api/notify → 403', r.status_code == 403, r.status_code)
    r = c_a.post('/todo/api/notify/test', json={})
    chk('运营 POST /todo/api/notify/test → 403', r.status_code == 403, r.status_code)

    r = c_admin.get('/')
    chk('工作台(管理员)含「日常待办」导航', r.status_code == 200 and '日常待办' in r.get_data(as_text=True))
    r = c_a.get('/')
    _sub_body = r.get_data(as_text=True)
    chk('工作台(运营)不含「日常待办」导航 + 身份显示账号名',
        r.status_code == 200 and '日常待办' not in _sub_body and '运营A' in _sub_body)

    chk('个人待办可见性纯函数 _visible：仅 owner 可见，协同类可见',
        T._visible({'todo_type': 'personal', 'owner': '运营A'}, '运营B') is False
        and T._visible({'todo_type': 'personal', 'owner': '运营A'}, '运营A') is True
        and T._visible({'todo_type': 'group', 'owner': '运营A'}, '运营B') is True)

    # board 元信息
    r = c_admin.get('/todo/api/board')
    d = r.get_json() or {}
    chk('board 返回 me/role/users', d.get('ok') and d.get('me', {}).get('name') == '管理员'
        and d.get('me', {}).get('role') == 'admin')
    chk('board users 含 管理员 + 子账号名单',
        '管理员' in d.get('users', []) and '运营A' in d.get('users', []) and '运营B' in d.get('users', []))
    chk('board admin 可见 webhook 字段', 'webhook' in (d.get('settings', {}).get('notify') or {}))

    # 新建协同（跨部门 + 产品项 投广规划）
    r = c_admin.post('/todo/api/item', json={
        'title': '跟进 12 月投广预算审批', 'todo_type': 'cross_dept', 'work_kind': 'product',
        'product_type': 'ad_plan', 'due_date': '2026-12-25', 'status': 'todo',
        'collaborators': '运营A,运营B', 'follow_note': '等财务确认'
    })
    d = r.get_json() or {}
    cross = d.get('item') or {}
    chk('新建跨部门协同待办 200', r.status_code == 200 and d.get('ok'), d)
    chk('新待办字段正确（owner/类型/产品项/协同）',
        cross.get('owner') == '管理员' and cross.get('todo_type') == 'cross_dept'
        and cross.get('work_kind') == 'product' and cross.get('product_type') == 'ad_plan'
        and cross.get('collaborators') == '运营A,运营B' and str(cross.get('id', '')).startswith('t_'),
        cross)

    # 个人待办：管理员创建 + 自己可见
    r = c_admin.post('/todo/api/item', json={
        'title': '管理员的个人待办', 'todo_type': 'personal', 'work_kind': 'matter',
        'due_date': '2026-12-22', 'status': 'todo'
    })
    d = r.get_json() or {}
    personal = d.get('item') or {}
    chk('管理员新建个人待办 200，owner=管理员', r.status_code == 200 and personal.get('owner') == '管理员', d)
    r = c_admin.get('/todo/api/board')
    ids_admin = [x.get('id') for x in (r.get_json() or {}).get('items', [])]
    chk('管理员自己能看到自己的个人待办', personal.get('id') in ids_admin
        and cross.get('id') in ids_admin)

    # 校验
    r = c_admin.post('/todo/api/item', json={'title': '  ', 'todo_type': 'group', 'due_date': '2026-12-25'})
    chk('空标题 → 400', r.status_code == 400, r.status_code)
    r = c_admin.post('/todo/api/item', json={'title': 'x', 'todo_type': 'bad', 'due_date': '2026-12-25'})
    chk('非法待办类型 → 400', r.status_code == 400, r.status_code)
    r = c_admin.post('/todo/api/item', json={'title': 'x', 'todo_type': 'group', 'work_kind': 'product', 'due_date': '2026-12-25'})
    chk('产品项未选细分 → 400', r.status_code == 400, r.status_code)
    r = c_admin.post('/todo/api/item', json={'title': 'x', 'todo_type': 'group', 'work_kind': 'matter', 'due_date': '2026/12/25'})
    chk('待办时间格式非法 → 400', r.status_code == 400, r.status_code)

    # 事务项存 product_type 会被清空
    r = c_admin.post('/todo/api/item', json={
        'title': '组内事务：整理周报', 'todo_type': 'group', 'work_kind': 'matter',
        'product_type': 'price', 'due_date': '2026-12-23', 'status': 'todo'
    })
    d = r.get_json() or {}
    group_item = d.get('item') or {}
    chk('事务项 product_type 自动清空', r.status_code == 200 and group_item.get('product_type') == '', group_item)

    # 子记录：冗余产品上架 3 个 SKU，可单独跟进完结；父状态自动汇总
    r = c_admin.post('/todo/api/item', json={
        'title': '冗余产品上架：ZBEXH0328 / CHS1043 / CHM0565', 'todo_type': 'cross_dept',
        'work_kind': 'product', 'product_type': 'listing', 'due_date': '2026-12-24',
        'status': 'done',   # 故意传 done：有子记录时应按子项汇总覆盖为 todo
        'collaborators': '张三，外部-李四,王五',  # 自由填写（非账号人员 + 全角逗号）
        'subitems': [
            {'title': 'ZBEXH0328', 'status': 'todo'},
            {'title': 'CHS1043', 'status': 'todo'},
            {'title': 'CHM0565', 'status': 'todo'},
        ],
    })
    d = r.get_json() or {}
    sub_item = d.get('item') or {}
    subs = sub_item.get('subitems') or []
    chk('新建带子记录待办 200，3 条子记录均分配 id', r.status_code == 200 and len(subs) == 3
        and all(str(s.get('id', '')).startswith('s_') for s in subs), subs)
    chk('有子记录时父状态按子项汇总（传 done 被改为 todo，done_at 为空）',
        sub_item.get('status') == 'todo' and sub_item.get('done_at') == '', sub_item)
    chk('协同人员自由填写（任意人名 + 全角逗号规整）',
        sub_item.get('collaborators') == '张三,外部-李四,王五', sub_item.get('collaborators'))

    sub_ids = [s['id'] for s in subs]
    r = c_admin.post('/todo/api/subitem', json={'id': sub_item.get('id'), 'sub_id': sub_ids[0], 'status': 'done'})
    d = r.get_json() or {}
    si2 = d.get('item') or {}
    chk('子记录单独完结第1条 → 父状态 doing（部分完成）',
        r.status_code == 200 and si2.get('status') == 'doing'
        and (si2.get('subitems') or [{}])[0].get('status') == 'done'
        and bool((si2.get('subitems') or [{}])[0].get('done_at'))
        and si2.get('done_at') == '', si2)
    r = c_admin.post('/todo/api/subitem', json={'id': sub_item.get('id'), 'sub_id': sub_ids[1], 'status': 'doing'})
    si3 = (r.get_json() or {}).get('item') or {}
    chk('子记录可标记跟进中，父仍为 doing',
        si3.get('status') == 'doing' and (si3.get('subitems') or [{}, {}])[1].get('status') == 'doing', si3)
    c_admin.post('/todo/api/subitem', json={'id': sub_item.get('id'), 'sub_id': sub_ids[1], 'status': 'done'})
    r = c_admin.post('/todo/api/subitem', json={'id': sub_item.get('id'), 'sub_id': sub_ids[2], 'status': 'done'})
    si4 = (r.get_json() or {}).get('item') or {}
    chk('全部子记录完成 → 父自动 done 且写 done_at',
        si4.get('status') == 'done' and bool(si4.get('done_at')), si4)
    r = c_admin.post('/todo/api/subitem', json={'id': sub_item.get('id'), 'sub_id': sub_ids[0], 'status': 'todo'})
    si5 = (r.get_json() or {}).get('item') or {}
    chk('取消一条子记录完成 → 父回到 doing 且 done_at 清空',
        si5.get('status') == 'doing' and si5.get('done_at') == '', si5)

    # 保存待办未带 subitems 时保留原子记录
    r = c_admin.post('/todo/api/item', json={
        'id': sub_item.get('id'), 'title': sub_item.get('title'), 'todo_type': 'cross_dept',
        'work_kind': 'product', 'product_type': 'listing', 'due_date': '2026-12-24',
        'status': 'doing', 'collaborators': sub_item.get('collaborators')
    })
    keep = ((r.get_json() or {}).get('item') or {})
    chk('更新待办未传 subitems → 保留原 3 条子记录及状态',
        len(keep.get('subitems') or []) == 3
        and (keep['subitems'][0].get('status') == 'todo')
        and (keep['subitems'][1].get('status') == 'done'), keep.get('subitems'))

    # 子记录：字符串数组也支持；个人待办子记录可单独完结；非法状态/不存在子记录
    r = c_admin.post('/todo/api/item', json={
        'title': '字符串数组子记录待办', 'todo_type': 'personal', 'work_kind': 'matter',
        'due_date': '2026-12-22', 'subitems': ['A1', 'A2']
    })
    psub = ((r.get_json() or {}).get('item') or {})
    psubs = psub.get('subitems') or []
    chk('字符串数组子记录也支持（A1/A2）', len(psubs) == 2, psubs)
    r = c_admin.post('/todo/api/subitem', json={'id': psub.get('id'), 'sub_id': (psubs[0] if psubs else {}).get('id'), 'status': 'done'})
    psub2 = ((r.get_json() or {}).get('item') or {})
    chk('个人待办子记录可单独完结 → 父状态 doing',
        r.status_code == 200 and psub2.get('status') == 'doing'
        and (psub2.get('subitems') or [{}])[0].get('status') == 'done', psub2)
    r = c_admin.post('/todo/api/subitem', json={'id': sub_item.get('id'), 'sub_id': sub_ids[0], 'status': 'bad'})
    chk('子记录非法状态 → 400', r.status_code == 400, r.status_code)
    r = c_admin.post('/todo/api/subitem', json={'id': sub_item.get('id'), 'sub_id': 's_nope', 'status': 'done'})
    chk('子记录不存在 → 404', r.status_code == 404, r.status_code)
    r = c_admin.post('/todo/api/delete', json={'id': psub.get('id')})
    chk('创建人可删带子记录的个人待办 → 200', r.status_code == 200, r.status_code)

    # 协同待办：管理员可改状态（owner 不变）→ done 写 done_at，改回 doing 清空
    r = c_admin.post('/todo/api/item', json={
        'id': group_item.get('id'), 'title': group_item.get('title'), 'todo_type': 'group',
        'work_kind': 'matter', 'due_date': '2026-12-23', 'status': 'done', 'follow_note': '已跟进'
    })
    d = r.get_json() or {}
    gi2 = d.get('item') or {}
    chk('更新协同待办状态 → done 且写 done_at',
        r.status_code == 200 and gi2.get('status') == 'done' and bool(gi2.get('done_at'))
        and gi2.get('owner') == '管理员' and gi2.get('updated_by') == '管理员', gi2)
    r = c_admin.post('/todo/api/item', json={
        'id': group_item.get('id'), 'title': group_item.get('title'), 'todo_type': 'group',
        'work_kind': 'matter', 'due_date': '2026-12-23', 'status': 'doing'
    })
    gi3 = (r.get_json() or {}).get('item') or {}
    chk('状态从 done 改回 doing → done_at 清空', gi3.get('done_at') == '' and gi3.get('status') == 'doing', gi3)

    # 删除：管理员可删协同待办 + 创建人可删自己的个人待办
    r = c_admin.post('/todo/api/delete', json={'id': group_item.get('id')})
    chk('管理员可删协同待办 → 200', r.status_code == 200 and (r.get_json() or {}).get('ok'), r.status_code)
    r = c_admin.post('/todo/api/delete', json={'id': personal.get('id')})
    chk('创建人可删自己的个人待办 → 200', r.status_code == 200, r.status_code)

    # 协同待办改个人待办（创建人自己做）→ _visible 不再对其他账号可见
    r = c_admin.post('/todo/api/item', json={
        'id': cross.get('id'), 'title': cross.get('title'), 'todo_type': 'personal',
        'work_kind': 'product', 'product_type': 'ad_plan', 'due_date': '2026-12-25', 'status': 'todo'
    })
    chk('创建人可把协同待办改为个人待办', r.status_code == 200, r.status_code)
    _dc = ((r.get_json() or {}).get('item') or {})
    chk('改为个人待办后仅 owner 可见（_visible）',
        T._visible(_dc, '运营A') is False and T._visible(_dc, '管理员') is True)
    r = c_admin.post('/todo/api/item', json={
        'id': cross.get('id'), 'title': cross.get('title'), 'todo_type': 'cross_dept',
        'work_kind': 'product', 'product_type': 'ad_plan', 'due_date': '2026-12-25', 'status': 'todo'
    })
    chk('创建人可改回协同待办', r.status_code == 200, r.status_code)

    # 提醒设置：仅管理员（非法时间 / 非 http webhook 校验）
    r = c_admin.post('/todo/api/notify', json={'enabled': True, 'time': '25:99', 'webhook': ''})
    chk('提醒时间非法 → 400', r.status_code == 400, r.status_code)
    r = c_admin.post('/todo/api/notify', json={'enabled': True, 'time': '09:30', 'webhook': 'ftp://x'})
    chk('webhook 非 http(s) → 400', r.status_code == 400, r.status_code)
    r = c_admin.post('/todo/api/notify', json={
        'enabled': True, 'time': '09:30', 'webhook': 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=VERIFY'
    })
    d = r.get_json() or {}
    chk('管理员保存提醒设置 → 200', r.status_code == 200 and d.get('ok')
        and (d.get('settings', {}).get('notify') or {}).get('enabled') is True, d)

    # 登录身份（session 写入 user）
    c_login = appmod.app.test_client()
    r = c_login.post('/api/login', json={'password': 'pass-a'})
    d = r.get_json() or {}
    chk('/api/login 子账号返回 role=sub + user=运营A', d.get('role') == 'sub' and d.get('user') == '运营A', d)
    r = c_login.get('/todo/api/board')
    chk('子账号登录后访问待办 board → 403（仅管理员）', r.status_code == 403, r.status_code)
    c_login2 = appmod.app.test_client()
    r = c_login2.post('/api/login', json={'password': auth.ACCESS_PASSWORD})
    d = r.get_json() or {}
    chk('/api/login 管理员返回 user=管理员', d.get('role') == 'admin' and d.get('user') == '管理员', d)
    r = c_login2.get('/todo/api/board')
    d = r.get_json() or {}
    chk('管理员登录后 session 身份带进 board.me = 管理员',
        (d.get('me') or {}).get('name') == '管理员' and (d.get('me') or {}).get('role') == 'admin', d.get('me'))

    # =====================================================================
    print('=' * 78)
    print('C. 企微提醒：消息口径 / 时间窗口 / 去重（todo_notify.py）')
    print('=' * 78)
    sample_board = {
        'items': [
            {'title': '逾期的跨部门事项', 'todo_type': 'cross_dept', 'work_kind': 'product',
             'product_type': 'price', 'due_date': '2026-12-18', 'status': 'doing',
             'collaborators': '运营A,运营B', 'created_at': '2026-12-15 10:00:00',
             'subitems': [
                 {'id': 's1', 'title': 'ZBEXH0328', 'status': 'done'},
                 {'id': 's2', 'title': 'CHS1043', 'status': 'todo'},
                 {'id': 's3', 'title': 'CHM0565', 'status': 'todo'},
             ]},
            {'title': '今天到期的组内事项', 'todo_type': 'group', 'work_kind': 'matter',
             'due_date': '2026-12-22', 'status': 'todo', 'collaborators': '运营A',
             'created_at': '2026-12-20 10:00:00'},
            {'title': '已完成的跨部门事项', 'todo_type': 'cross_dept', 'work_kind': 'matter',
             'due_date': '2026-12-18', 'status': 'done'},
            {'title': '逾期的个人私事', 'todo_type': 'personal', 'work_kind': 'matter',
             'due_date': '2026-12-01', 'status': 'todo'},
            {'title': '将来的组内事项', 'todo_type': 'group', 'work_kind': 'matter',
             'due_date': '2026-12-30', 'status': 'todo'},
        ]
    }
    text, stats = N.build_message(sample_board, '2026-12-22')
    chk('提醒统计：逾期1 今日1（不含已完成/个人/未来）',
        stats == {'overdue': 1, 'today': 1, 'total': 2}, stats)
    chk('提醒文本含逾期项+逾期天数+协同人员',
        '逾期的跨部门事项' in text and '逾期4天' in text and '协同：运营A、运营B' in text, text)
    chk('提醒文本含今日到期项', '今天到期的组内事项' in text and '今天到期' in text)
    chk('提醒文本含子记录进度（子项 1/3 完成）', '子项 1/3 完成' in text, text)
    chk('提醒文本不含已完成/个人/未来待办',
        '已完成的跨部门事项' not in text and '逾期的个人私事' not in text and '将来的组内事项' not in text)
    t2, s2 = N.build_message({'items': sample_board['items'][3:]}, '2026-12-22')
    chk('只有个人/未来/已完成 → 不产生消息', t2 is None and s2['total'] == 0, s2)
    chk('parse_hhmm 解析 9:30 / 09:30', N.parse_hhmm('9:30') == 570 and N.parse_hhmm('09:30') == 570
        and N.parse_hhmm('24:00') is None)

    # main 流程：窗口内发送一次 + 当天去重 + 窗口外静默
    tmp_board = os.path.join(tempfile.gettempdir(), '_verify_todo_board.json')
    tmp_state = os.path.join(tempfile.gettempdir(), '_verify_todo_state.json')
    if os.path.exists(tmp_state):
        os.remove(tmp_state)
    json.dump({'items': sample_board['items'],
               'settings': {'notify': {'enabled': True, 'time': '09:30', 'webhook': 'https://example.invalid/hook'}}},
              open(tmp_board, 'w', encoding='utf-8'))
    calls = []
    _orig_send = N.send_wecom
    _orig_state = N.STATE_PATH
    _orig_now = N._now
    N.send_wecom = lambda wh, text, timeout=10: (calls.append(text), (True, 'ok'))[1]
    N.STATE_PATH = tmp_state
    try:
        N._now = lambda: datetime.datetime(2026, 12, 22, 9, 35)
        rc = N.main(['--board', tmp_board, '--date', '2026-12-22'])
        chk('窗口内(09:35/设定09:30) 发送 1 次', rc == 0 and len(calls) == 1, (rc, len(calls)))
        rc = N.main(['--board', tmp_board, '--date', '2026-12-22'])
        chk('当天第二次调用被去重跳过', rc == 0 and len(calls) == 1, (rc, len(calls)))
        N._now = lambda: datetime.datetime(2026, 12, 23, 10, 0)
        rc = N.main(['--board', tmp_board, '--date', '2026-12-23'])
        chk('窗口外(10:00/设定09:30) 不发送', rc == 0 and len(calls) == 1, (rc, len(calls)))
        N._now = lambda: datetime.datetime(2026, 12, 22, 9, 35)
        rc = N.main(['--board', tmp_board, '--date', '2026-12-22', '--dry-run'])
        chk('--dry-run 不发送', rc == 0 and len(calls) == 1)
    finally:
        N.send_wecom = _orig_send
        N.STATE_PATH = _orig_state
        N._now = _orig_now
        for p in (tmp_board, tmp_state):
            try:
                os.remove(p)
            except OSError:
                pass

finally:
    # 清理
    auth.load_accounts = _orig_load_accounts
    for p in (TMP_BOARD, TMP_STATE):
        try:
            if p.exists():
                p.unlink()
        except Exception:
            pass
    try:
        d = TMP_BOARD.parent
        if d.exists() and not any(d.iterdir()):
            d.rmdir()
    except Exception:
        pass

# =====================================================================
print('=' * 78)
print('汇总: PASS %d / FAIL %d  (合计 %d 条断言)' % (len(passes), len(fails), len(passes) + len(fails)))
if fails:
    print('FAILED:')
    for f in fails:
        print('  - ' + f)
    sys.exit(1)
print('>>> 全部断言通过。')
print('=' * 78)
