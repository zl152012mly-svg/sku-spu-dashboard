# -*- coding: utf-8 -*-
"""
auth.py —— 合并后统一鉴权（SKU&SPU 清洗看板 × 新品盘点系统）

设计（Phase 2 §3）：
- 单一登录：/api/login 校验 ACCESS_PASSWORD(admin) 或 SUB_ACCOUNTS(sub)，写 session['role']。
- 全局 before_request：凡 /api/* 默认拒绝；校验 **session 或合法 X-Auth-Token**（兼容既有前端 token 流）。
- 角色白名单：@role_required('admin'|'sub')；admin 拥有全部权限，sub 仅 new_arrival 侧接口（Step 3 接入）。
- 既有的 X-Auth-Token 客户端（无 session）一律视为 admin，保证现有看板零改动。

环境变量：
  ACCESS_PASSWORD        SKU&SPU 管理员口令（admin）
  NEW_ARRIVAL_ADMIN_PWD  new-arrival 管理员口令（admin，缺省回落 ACCESS_PASSWORD）
  SUB_ACCOUNTS           子账号，格式 "user1:pass1,user2:pass2"（可选）
  SECRET_KEY             session 签名密钥（建议强随机；缺省为开发值）
"""
import os
import json
import hashlib
import threading
from functools import wraps
from flask import session, request, jsonify, redirect

# ---------- 凭据配置 ----------
ACCESS_PASSWORD = os.environ.get('ACCESS_PASSWORD', '').strip() or 'lucie2026'
NEW_ARRIVAL_ADMIN_PWD = os.environ.get('NEW_ARRIVAL_ADMIN_PWD', ACCESS_PASSWORD).strip() or ACCESS_PASSWORD
SECRET_KEY = os.environ.get('SECRET_KEY', 'sku-spu-secret-2026').strip() or 'sku-spu-secret-2026'

_AUTH_SALT = 'sku-spu-2026'
# 与历史前端完全一致：token = sha256(ACCESS_PASSWORD + 'sku-spu-2026')，避免旧 token 失效。
AUTH_TOKEN = hashlib.sha256((ACCESS_PASSWORD + _AUTH_SALT).encode('utf-8')).hexdigest()


def _parse_sub_accounts():
    """SUB_ACCOUNTS: 'user:pass,user2:pass2' 或纯密码列表 'pass1,pass2'。"""
    raw = os.environ.get('SUB_ACCOUNTS', '').strip()
    out = {}
    if not raw:
        return out
    for part in raw.split(','):
        part = part.strip()
        if not part:
            continue
        if ':' in part:
            u, p = part.split(':', 1)
            out[u.strip()] = p.strip()
        else:
            out[part] = part
    return out


SUB_ACCOUNTS = _parse_sub_accounts()

# ---------- 云端文件子账号（系统设置界面管理，立即生效，无需重启） ----------
# 账号以「密码」为身份（沿用历史 SUB_ACCOUNTS 模型），name 仅作展示标签。
# 存于 auth.py 同目录 accounts.json；env SUB_ACCOUNTS 作为基础，文件账号覆盖同名项。
_ACCOUNTS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'accounts.json')
_accounts_lock = threading.Lock()


def load_accounts():
    """返回 {name: password}。env SUB_ACCOUNTS 作基础，文件 accounts.json 覆盖/追加。"""
    merged = {}
    for u, p in _parse_sub_accounts().items():
        merged[u] = p
    try:
        if os.path.exists(_ACCOUNTS_FILE):
            with open(_ACCOUNTS_FILE, 'r', encoding='utf-8') as f:
                data = json.load(f)
            for a in (data.get('accounts') or []):
                if not isinstance(a, dict):
                    continue
                name = (a.get('name') or '').strip()
                pwd = a.get('password') or ''
                if name:
                    merged[name] = pwd
    except Exception:
        pass
    return merged


def save_accounts(accounts_list):
    """accounts_list: [{name, password}, ...]；去空/去重后原子写 accounts.json。
    返回 {count, accounts}（清洗后的全量）。"""
    clean = []
    seen = set()
    for a in (accounts_list or []):
        if not isinstance(a, dict):
            continue
        name = (a.get('name') or '').strip()
        pwd = (a.get('password') or '')
        if not name or not pwd:
            continue
        if name in seen:
            continue
        seen.add(name)
        clean.append({'name': name, 'password': pwd})
    data = {'accounts': clean}
    tmp = _ACCOUNTS_FILE + '.tmp'
    with _accounts_lock:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, _ACCOUNTS_FILE)
    return {'count': len(clean), 'accounts': clean}


def current_role():
    """当前请求角色：session 优先；否则合法 X-Auth-Token 视为 admin（兼容旧前端）。"""
    r = session.get('role')
    if r:
        return r
    if request.headers.get('X-Auth-Token', '') == AUTH_TOKEN:
        return 'admin'
    return None


def check_request_auth():
    return current_role() is not None


def attempt_login_identity(password):
    """校验口令，返回 {'role': 'admin'|'sub', 'user': 显示名} 或 None。

    管理员 = ACCESS_PASSWORD / NEW_ARRIVAL_ADMIN_PWD（显示名固定「管理员」）；
    子账号 = env SUB_ACCOUNTS 或云端文件 accounts.json 中的任一密码（按密码匹配，显示名=账号名）。
    """
    if password == ACCESS_PASSWORD or password == NEW_ARRIVAL_ADMIN_PWD:
        return {'role': 'admin', 'user': '管理员'}
    for _user, pwd in load_accounts().items():
        if pwd and password == pwd:
            return {'role': 'sub', 'user': _user}
    return None


def attempt_login(password):
    """校验口令，返回角色字符串或 None（兼容旧调用）。"""
    ident = attempt_login_identity(password)
    return ident['role'] if ident else None


def current_role():
    """当前请求角色：session 优先；否则合法 X-Auth-Token 视为 admin（兼容旧前端）。"""
    r = session.get('role')
    if r:
        return r
    if request.headers.get('X-Auth-Token', '') == AUTH_TOKEN:
        return 'admin'
    return None


def current_user():
    """当前登录者显示名（日常待办「个人待办」归属用）。

    session['user'] 由登录接口写入；旧 session / 只带 X-Auth-Token 的请求回退到角色默认名。
    """
    u = session.get('user')
    if u:
        return u
    r = current_role()
    if r == 'admin':
        return '管理员'
    if r == 'sub':
        return '运营'
    return ''


def role_required(role):
    """装饰器：要求当前角色满足 role。admin 可访问一切；role='sub' 允许 admin+sub。"""
    def deco(f):
        @wraps(f)
        def w(*args, **kwargs):
            r = current_role()
            if r is None:
                if request.path.startswith('/api/'):
                    return jsonify({'ok': False, 'msg': 'unauthorized', 'auth': False}), 401
                return redirect('/login')
            if role == 'admin' and r != 'admin':
                return jsonify({'ok': False, 'msg': 'forbidden'}), 403
            if role == 'sub' and r not in ('admin', 'sub'):
                return jsonify({'ok': False, 'msg': 'forbidden'}), 403
            return f(*args, **kwargs)
        return w
    return deco


def init_app(app):
    """把统一鉴权挂到 Flask app：session 签名 + 全局 before_request + 登录/探测/登出接口。"""
    app.secret_key = SECRET_KEY

    @app.before_request
    def _guard():
        p = request.path
        if p.startswith('/static/'):
            return None
        # 兼容「只带 X-Auth-Token 请求头、没有 session」的老客户端：
        # 主站页面每次取数都带该头（所以看板能用），但点击链接跳转不会带请求头，
        # 导致 /na/ 被判定为未登录而弹回主站（表现为「点了没反应」）。
        # 这里在鉴权通过时顺手把角色写进 session，使后续页面跳转也带得上登录态。
        if not session.get('role') and request.headers.get('X-Auth-Token', '') == AUTH_TOKEN:
            session['role'] = 'admin'
            session['user'] = '管理员'
            session.permanent = True
        # 白名单：登录/探测/登出本身无需已登录态（它们是「未登录」时唯一能调的接口）
        if p in ('/api/login', '/api/ping', '/logout'):
            return None
        if check_request_auth():
            return None
        # 新品盘点子系统（/na/*）：整站需登录。页面重定向回主站（主站会弹口令框），
        # 接口返回 401 JSON——与 SKU&SPU 侧保持同一种「默认拒绝」口径。
        # ⚠ 新品盘点原实现里 9/12 的 /api/* 是裸奔的，合并后这里补上了。
        if p.startswith('/na/'):
            if p.startswith('/na/api/') or p.startswith('/na/download/') \
                    or p in ('/na/upload', '/na/process'):
                return jsonify({'ok': False, 'msg': 'unauthorized', 'auth': False}), 401
            return redirect('/login')
        # 默认拒绝：/api/* 返回 401（前端据此弹出口令框）；非 /api 页面当前保持公开（合并后改 /login）
        if p.startswith('/api/'):
            return jsonify({'ok': False, 'msg': 'unauthorized', 'auth': False}), 401
        return None

    @app.route('/api/ping')
    def auth_ping():
        return jsonify({'ok': True, 'auth': check_request_auth(), 'role': current_role()})

    @app.route('/api/login', methods=['POST'])
    def auth_login():
        """校验访问口令，通过则写 session['role']/session['user'] 并返回 auth token。body: {password}"""
        body = request.get_json(force=True, silent=True) or {}
        pwd = str(body.get('password', ''))
        ident = attempt_login_identity(pwd)
        if not ident:
            return jsonify({'ok': False, 'msg': '口令错误'}), 401
        session['role'] = ident['role']
        session['user'] = ident['user']
        # 不设 permanent: session cookie 随浏览器关闭失效 → 每次重新打开浏览器都需登录
        # (退出登录 /logout 会立即清空; 同一浏览器会话内页面间跳转保持登录态)
        return jsonify({'ok': True, 'token': AUTH_TOKEN, 'role': ident['role'],
                        'user': ident['user']})

    @app.route('/logout')
    def auth_logout():
        session.clear()
        return jsonify({'ok': True})
