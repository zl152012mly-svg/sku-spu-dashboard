# -*- coding: utf-8 -*-
"""
todo_notify.py —— 日常待办 · 企业微信到期提醒（ECS 定时脚本，每 10 分钟跑一次）
================================================================================
逻辑
----
1. 读本地 `na_data/todo/board.json`（日常待办页面保存时同时落本地 + OSS）里的 `settings.notify`：
   关闭 / 未填 webhook 直接跳过。
2. 只在「设定的提醒时间 HH:MM 起 10 分钟窗口内」发送，且当天只发一次（state 去重）。
3. 提醒范围：**跨部门协同 / 组内协同** 中「今天到期 + 已逾期」且未完成的待办。
   **个人待办不推送**（保护隐私）。
4. 发到企业微信群机器人（webhook）。

用法
----
  python3 todo_notify.py                 # 定时调用（判断时间窗口 + 去重）
  python3 todo_notify.py --dry-run       # 只打印消息，不发送、不写状态
  python3 todo_notify.py --force         # 忽略时间窗口与去重，立即发送（含无待办提示）
  python3 todo_notify.py --date 2026-12-22

crontab（部署脚本已自动写入，幂等）：
  */10 * * * * cd /opt/sku-spu && /usr/bin/python3 todo_notify.py >> /var/log/todo_notify.log 2>&1
"""
import os
import json
import argparse
import datetime
import urllib.request
from pathlib import Path

try:
    from zoneinfo import ZoneInfo
    _TZ = ZoneInfo('Asia/Shanghai')
except Exception:  # pragma: no cover
    _TZ = None

BASE = Path(__file__).resolve().parent
BOARD_PATH = BASE / 'na_data' / 'todo' / 'board.json'
STATE_PATH = BASE / 'na_data' / 'todo_notify_state.json'

TYPE_LABEL = {'cross_dept': '跨部门协同', 'group': '组内协同'}
STATUS_LABEL = {'todo': '未开始', 'doing': '跟进中', 'done': '已完成'}
PT_LABEL = {'ad_plan': '投广规划', 'price': '价格调整', 'listing': '上架规划'}


def _now():
    if _TZ is not None:
        return datetime.datetime.now(_TZ)
    return datetime.datetime.now()


def _today_str():
    return _now().strftime('%Y-%m-%d')


def _hhmm_now():
    return _now().strftime('%H:%M')


def parse_hhmm(s):
    """'9:30' / '09:30' → 分钟数；非法返回 None。"""
    try:
        parts = str(s or '').strip().split(':')
        h, m = int(parts[0]), int(parts[1])
        if 0 <= h <= 23 and 0 <= m <= 59 and len(parts) == 2:
            return h * 60 + m
    except Exception:
        pass
    return None


def load_board(path=None):
    p = Path(path) if path else Path(BOARD_PATH)
    try:
        rec = json.loads(p.read_text(encoding='utf-8'))
        return rec if isinstance(rec, dict) else {}
    except Exception:
        return {}


def load_state(path=None):
    p = Path(path) if path else Path(STATE_PATH)
    try:
        rec = json.loads(p.read_text(encoding='utf-8'))
        return rec if isinstance(rec, dict) else {}
    except Exception:
        return {}


def save_state(state, path=None):
    p = Path(path) if path else Path(STATE_PATH)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix('.tmp')
        tmp.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
        tmp.replace(p)
        return True
    except Exception:
        return False


def _work_label(it):
    if it.get('work_kind') == 'product':
        return PT_LABEL.get(it.get('product_type') or '', '产品项')
    return '事务项'


def _fmt_item(idx, it, date_obj):
    title = str(it.get('title') or '').replace('\n', ' ').strip()
    if len(title) > 70:
        title = title[:70] + '…'
    head = '[%s·%s] %s' % (TYPE_LABEL.get(it.get('todo_type'), ''), _work_label(it), title)
    due = str(it.get('due_date') or '')
    try:
        dd = datetime.date.fromisoformat(due[:10])
        diff = (date_obj - dd).days
        if diff > 0:
            due_txt = '截止 %s（逾期%d天）' % (due[5:], diff)
        else:
            due_txt = '截止 %s（今天到期）' % due[5:]
    except Exception:
        due_txt = '截止 %s' % due
    meta = [due_txt, '状态：' + STATUS_LABEL.get(it.get('status') or 'todo', str(it.get('status') or ''))]
    subs = it.get('subitems') if isinstance(it.get('subitems'), list) else []
    if subs:
        done_n = sum(1 for s in subs if isinstance(s, dict) and s.get('status') == 'done')
        meta.append('子项 %d/%d 完成' % (done_n, len(subs)))
    collab = str(it.get('collaborators') or '').strip()
    if collab:
        meta.append('协同：' + collab.replace(',', '、'))
    return '%d. %s\n   %s' % (idx, head, '｜'.join(meta))


def build_message(board, date_str, max_each=15):
    """返回 (text or None, stats)。只含协同类未完成、已逾期/今日到期的待办。"""
    try:
        date_obj = datetime.date.fromisoformat(str(date_str)[:10])
    except ValueError:
        date_obj = datetime.date.today()
    items = board.get('items') if isinstance(board.get('items'), list) else []
    overdue, today_due = [], []
    for it in items:
        if not isinstance(it, dict):
            continue
        if it.get('todo_type') not in TYPE_LABEL:
            continue  # 个人待办不推送
        if it.get('status') == 'done':
            continue
        due = str(it.get('due_date') or '').strip()
        if not due or due > date_str:
            continue
        (overdue if due < date_str else today_due).append(it)
    key = lambda x: (str(x.get('due_date') or ''), str(x.get('created_at') or ''))
    overdue.sort(key=key)
    today_due.sort(key=key)
    stats = {'overdue': len(overdue), 'today': len(today_due), 'total': len(overdue) + len(today_due)}
    if not overdue and not today_due:
        return None, stats

    lines = ['【日常待办提醒】%s' % date_str,
             '今日到期 %d 项 · 已逾期 %d 项（仅推协同待办，个人待办请到工作台查看）'
             % (len(today_due), len(overdue))]
    if overdue:
        lines.append('')
        lines.append('⚠️ 已逾期（%d）' % len(overdue))
        for i, it in enumerate(overdue[:max_each], 1):
            lines.append(_fmt_item(i, it, date_obj))
        if len(overdue) > max_each:
            lines.append('…另有 %d 项已逾期，请到工作台查看' % (len(overdue) - max_each))
    if today_due:
        lines.append('')
        lines.append('⏰ 今日到期（%d）' % len(today_due))
        for i, it in enumerate(today_due[:max_each], 1):
            lines.append(_fmt_item(i, it, date_obj))
        if len(today_due) > max_each:
            lines.append('…另有 %d 项今日到期，请到工作台查看' % (len(today_due) - max_each))
    return '\n'.join(lines), stats


def send_wecom(webhook, text, timeout=10):
    """POST 文本消息到企业微信群机器人。返回 (ok, 说明)。"""
    body = json.dumps({'msgtype': 'text', 'text': {'content': text}}, ensure_ascii=False).encode('utf-8')
    req = urllib.request.Request(webhook, data=body, headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            out = json.loads(resp.read().decode('utf-8'))
        if out.get('errcode') == 0:
            return True, 'ok'
        return False, 'errcode=%s errmsg=%s' % (out.get('errcode'), out.get('errmsg'))
    except Exception as e:
        return False, '%s: %s' % (type(e).__name__, e)


def main(argv=None):
    ap = argparse.ArgumentParser(description='日常待办 · 企业微信到期提醒')
    ap.add_argument('--date', help='指定日期 YYYY-MM-DD（默认今天 Asia/Shanghai）')
    ap.add_argument('--dry-run', action='store_true', help='只打印消息，不发送、不写状态')
    ap.add_argument('--force', action='store_true', help='忽略时间窗口与当天去重，立即发送')
    ap.add_argument('--window', type=int, default=10, help='提醒时间后的发送窗口（分钟，默认10）')
    ap.add_argument('--board', help='待办数据文件路径（默认 na_data/todo/board.json）')
    args = ap.parse_args(argv)

    board = load_board(args.board)
    notify = ((board.get('settings') or {}).get('notify') or {})
    enabled = bool(notify.get('enabled'))
    webhook = str(notify.get('webhook') or '').strip()
    t_str = str(notify.get('time') or '09:30')
    date_str = args.date or _today_str()

    if not enabled or not webhook:
        print('[todo_notify] 未启用提醒或未配置 webhook，跳过（%s）' % date_str)
        return 0

    # 时间窗口 + 当天去重（--force 跳过；--dry-run 只看消息，不做窗口/去重判断）
    if not args.force and not args.dry_run:
        t_min = parse_hhmm(t_str)
        now = _now()
        if t_min is None:
            print('[todo_notify] 提醒时间非法（%s），跳过' % t_str)
            return 0
        now_min = now.hour * 60 + now.minute
        if not (t_min <= now_min < t_min + max(1, int(args.window))):
            return 0  # 不在窗口内：安静跳过（cron 每 10 分钟一次，不刷日志）
        state = load_state()
        if state.get('last_date') == date_str:
            print('[todo_notify] %s 已发送过，跳过' % date_str)
            return 0

    text, stats = build_message(board, date_str)
    if text is None:
        if args.force:
            text = '【日常待办提醒】%s\n今天没有到期或逾期的协同待办 🎉' % date_str
        else:
            print('[todo_notify] %s 无到期/逾期协同待办，无需提醒' % date_str)
            return 0

    if args.dry_run:
        print('----- DRY RUN（不发送）-----')
        print(text)
        print('----- stats: %s -----' % json.dumps(stats, ensure_ascii=False))
        return 0

    ok, why = send_wecom(webhook, text)
    if ok:
        print('[todo_notify] %s 发送成功 stats=%s' % (date_str, json.dumps(stats, ensure_ascii=False)))
        save_state({'last_date': date_str,
                    'last_at': _now().strftime('%Y-%m-%d %H:%M:%S'),
                    'stats': stats})
        return 0
    print('[todo_notify] 发送失败: %s' % why)
    return 1


if __name__ == '__main__':
    raise SystemExit(main())
