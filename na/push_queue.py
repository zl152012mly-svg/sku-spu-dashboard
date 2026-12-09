# -*- coding: utf-8 -*-
"""共享数据源 → SKU&SPU 清洗看板的异步同步队列（落盘 + 启动补做）。

背景（2026-12-09）
------------------
原 /na/upload 在请求里同步调用 bridge_main.push_to_main()，
对大文件做完整 pandas 解析校验 + 二次传 OSS，占住 gunicorn 唯一 worker 的线程数分钟，
导致上传慢、其他人页面请求排队。此模块把这段重活移到后台线程：

  * upload 请求只做「存文件 + 瘦身 + 传云端」（快），然后落一个队列任务就返回；
  * 后台 daemon 线程逐个执行 push_to_main；
  * 任务状态落盘（JSON），服务重启后 import 本模块时扫描未完成队列自动补做，
    避免 restart 丢失在途同步。

数据安全性
----------
* 队列任务在 push_to_main 成功（ok=True）后才标记 done；失败保留为 failed 供重试/排查。
* 上传的文件本身已存本地 + 云端，即使同步失败，新品侧数据不丢，只是清洗看板滞后。
* push_to_main 幂等（覆盖写 latest_* + meta + OSS），重复执行安全。
"""
import os
import json
import time
import threading
from pathlib import Path

# 队列目录：与 na_data 同级，放隐藏目录，不干扰数据源 glob
_QDIR = None
_LOCK = threading.Lock()
_STARTED = False


def _queue_dir():
    global _QDIR
    if _QDIR is None:
        # __file__ = system/na/push_queue.py；父目录 system，其下 na_data
        base = Path(__file__).resolve().parent.parent
        _QDIR = base / 'na_data' / '_pushq'
        try:
            _QDIR.mkdir(parents=True, exist_ok=True)
        except OSError:
            pass
    return _QDIR


def _task_path(token):
    # token 安全化：只保留字母数字下划线连字符
    safe = ''.join(c for c in str(token) if c.isalnum() or c in '_-')[:120]
    return _queue_dir() / (safe + '.json')


def _now():
    return time.strftime('%Y-%m-%d %H:%M:%S')


def submit(source_id, src_path, original_name):
    """落盘一个同步任务并触发后台处理。返回状态 dict。"""
    token = '%s_%d' % (source_id, int(time.time() * 1000))
    task = {
        'token': token,
        'source_id': source_id,
        'src_path': str(src_path),
        'original_name': original_name or '',
        'state': 'pending',
        'created_at': _now(),
        'updated_at': _now(),
        'summary': None,
        'error': '',
    }
    try:
        with _LOCK:
            _task_path(token).write_text(
                json.dumps(task, ensure_ascii=False, indent=1), encoding='utf-8')
    except Exception as e:
        # 落盘失败：退回同步语义也不现实（请求已返回），记录但不阻塞
        return {'state': 'queue_error', 'error': str(e), 'source_id': source_id}
    _kick()
    return task


def latest(source_id):
    """取某数据源最近一次同步任务状态（供前端轮询）。"""
    try:
        qdir = _queue_dir()
        files = sorted(qdir.glob('%s_*.json' % source_id), key=lambda p: p.stat().st_mtime)
        if not files:
            return None
        return json.loads(files[-1].read_text(encoding='utf-8'))
    except Exception:
        return None


def all_status():
    """列出所有任务状态（排查用）。"""
    out = []
    try:
        for p in sorted(_queue_dir().glob('*.json'), key=lambda x: x.stat().st_mtime):
            try:
                out.append(json.loads(p.read_text(encoding='utf-8')))
            except Exception:
                pass
    except Exception:
        pass
    return out


def _update(task_path, **kw):
    try:
        data = json.loads(task_path.read_text(encoding='utf-8'))
        data.update(kw)
        data['updated_at'] = _now()
        with _LOCK:
            task_path.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding='utf-8')
    except Exception:
        pass


def _run_task(task_path):
    try:
        task = json.loads(task_path.read_text(encoding='utf-8'))
    except Exception:
        return
    # done=已完成、failed=已失败（保留供排查），都不自动重试；
    # 只有 pending 或上次进程死掉的 running 才补做。避免失败任务无限重跑。
    if task.get('state') in ('done', 'failed'):
        return
    _update(task_path, state='running')
    try:
        import bridge_main
        res = bridge_main.push_to_main(
            task['source_id'], task['src_path'], task.get('original_name', ''))
        if res.get('ok'):
            _update(task_path, state='done', summary=res.get('summary'),
                    error=res.get('cloud_error') or '')
        else:
            _update(task_path, state='failed',
                    error=res.get('error') or res.get('cloud_error') or '同步失败')
    except Exception as e:
        _update(task_path, state='failed', error='%s: %s' % (type(e).__name__, e))


def _worker():
    """后台线程：串行处理所有 pending / 上次中断的 running 任务。"""
    try:
        for task_path in sorted(_queue_dir().glob('*.json'), key=lambda p: p.stat().st_mtime):
            try:
                t = json.loads(task_path.read_text(encoding='utf-8'))
            except Exception:
                continue
            # pending 或上次进程死掉的 running 都补做；done 跳过；failed 不自动重试（避免死循环）
            if t.get('state') in ('pending', 'running'):
                _run_task(task_path)
    finally:
        global _STARTED
        with _LOCK:
            _STARTED = False


def _kick():
    """启动后台线程（串行，避免并发写冲突）。"""
    global _STARTED
    with _LOCK:
        if _STARTED:
            return
        _STARTED = True
    t = threading.Thread(target=_worker, name='na-pushq', daemon=True)
    t.start()


def resume_pending():
    """服务启动时调用：补做所有未完成队列任务。"""
    try:
        has_pending = False
        for p in _queue_dir().glob('*.json'):
            try:
                t = json.loads(p.read_text(encoding='utf-8'))
                if t.get('state') in ('pending', 'running'):
                    has_pending = True
                    break
            except Exception:
                continue
        if has_pending:
            _kick()
            return True
    except Exception:
        pass
    return False
