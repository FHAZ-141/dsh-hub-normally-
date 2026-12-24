#!/usr/bin/env python3
"""Fhaz Tasks Hub - minimal task state service (stdlib only, loopback only)."""

import hmac
import json
import re
import sqlite3
import sys
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HOST = "127.0.0.1"
PORT = 3089
DB_PATH = "/var/lib/fhaz-tasks/tasks.db"
TOKEN_PATH = "/etc/fhaz-tasks/api.token"
MAX_BODY = 2 * 1024 * 1024

TERMINAL = {
    "completed", "complete", "failed", "failure", "aborted", "canceled",
    "cancelled", "error", "timeout", "success", "succeeded", "done", "killed",
    # v3.3：被看门狗止损/用户中止，但 worker 已把检查点落盘 —— 属于终态且可续跑。
    # 必须进 TERMINAL，否则 _active_clause() 会继续把它当活动任务反复巡检，
    # 写路径锁也不会释放，queued 任务永远唤不起来。
    "partial_completed",
}

FIELDS = [
    "task_id", "target", "caller", "parent_task_id", "title", "prompt_preview", "cwd",
    "mode", "allowed_write_paths", "template", "node_requested", "attempt", "lock_waiting_for", "capabilities",
    "provider", "model", "effort", "preset", "status", "current_step", "tool_count",
    "recent_events_json", "usage_json", "context_json", "result_text", "error_text", "workspace_sync",
    "checkpoint_preview", "abort_requested", "created_at", "updated_at", "finished_at",
]

SAFE_ID = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")

INDEX_PATH = "/opt/fhaz-tasks/index.html"

DEFAULT_PRESETS = [
    # v3.3.1：hy4-flash 在 SDK 侧不接受 low/medium（initialize 直接报
    # `model "hy4-flash" does not support reasoning effort "medium"`）。
    # 原 simple 档 effort=low 经向上映射成 medium 必然初始化失败，这里统一抬到 high。
    {"id": "simple", "name": "简单", "description": "高速盘点、只读检索、日志压缩与单文件机械小改", "provider": "opencode-go", "model": "hy4-flash", "effort": "high", "enabled": True, "fallback_chain": [{"provider": "opencode-go", "model": "deepseek-v4.1-flash", "effort": "high"}]},
    {"id": "standard", "name": "标准（默认）", "description": "主力干活档：独立辅助脚本、边界单测、多文件替换、报错归因与静态交付页", "provider": "opencode-go", "model": "deepseek-v4.1-flash", "effort": "high", "enabled": True, "fallback_chain": [{"provider": "opencode-go", "model": "hy4-flash", "effort": "high"}]},
    {"id": "complex", "name": "复杂（深度评审/单测矩阵）", "description": "深度红队评审、架构大改/核心重构/安全审计、复杂单测矩阵与超长文档交叉比对", "provider": "opencode-go", "model": "glm-5.3", "effort": "high", "enabled": True, "fallback_chain": [{"provider": "opencode-go", "model": "deepseek-v4.1-flash", "effort": "high"}]},
]

DEFAULT_PROFILES = {
    "opencode-go": {
        "name": "OpenCode Go（当前主力）",
        "allowed_providers": ["opencode-go"],
        "default_preset": "standard",
        "presets": DEFAULT_PRESETS,
    },
    "command-code": {
        "name": "Command Code（预留切换模板）",
        "allowed_providers": ["command-code"],
        "default_preset": "standard",
        "presets": [
            {"id": "simple", "name": "简单", "description": "高速盘点与只读检索", "provider": "command-code", "model": "deepseek-v4.1-flash", "effort": "low", "enabled": True, "fallback_chain": []},
            {"id": "standard", "name": "标准（默认）", "description": "主力脚本与单测", "provider": "command-code", "model": "deepseek-v4.1-flash", "effort": "high", "enabled": True, "fallback_chain": []},
            {"id": "complex", "name": "复杂", "description": "深度红队评审", "provider": "command-code", "model": "glm-5.3", "effort": "high", "enabled": True, "fallback_chain": [{"provider": "command-code", "model": "deepseek-v4.1-flash", "effort": "high"}]},
        ],
    },
}

DEFAULT_SETTINGS = {
    "active_profile": "opencode-go",
    "default_preset": "standard",
    "allowed_providers": ["opencode-go"],
    "on_invalid_model": "fallback_default",
    "session_cleanup": {"enabled": True, "statuses": ["completed", "aborted"]},
    "quota_waterline": {"window_5h_pct": 0, "week_pct": 0, "month_pct": 0, "auto_downgrade_at_85": True, "updated_at": None},
    "presets": DEFAULT_PRESETS,
    "profiles": DEFAULT_PROFILES,
}

DEFAULT_CATALOG = {
    "targets": {
        "pc_dsh": {"reported_at": None, "models": []},
        "ibx_dsh": {"reported_at": None, "models": []},
    }
}

AUTHORIZED_PROVIDERS = ("opencode-go", "command-code")
EFFORT_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
MODEL_EFFORTS = {
    "claude-haiku-5-5": ["xhigh", "max"],
    "gemini-4-argon": ["medium", "high", "xhigh", "max"],
    "deepseek-v4-pro": ["high", "max"],
    "deepseek-v4.1-flash": ["low", "high", "max"],
    "glm-5.3": ["low", "high", "max"],
    "glm-5.3-flash": ["low", "high", "max"],
    "hy3": ["low", "high"],
    "hy4": ["medium", "high", "xhigh", "max"],
    "hy4-preview": ["high"],
    "iceman-contributor-free": ["medium", "high", "xhigh", "max"],
    "kimi-k3": ["max"],
    "kimi-k3.1-pro": ["medium", "high", "xhigh", "max"],
    # v3.3.1：去掉 medium —— SDK 对 hy4-flash 只接受 high/xhigh/max。
    "hy4-flash": ["high", "xhigh", "max"],
    "glm-5.4": ["medium", "high", "xhigh", "max"],
    "step-5": ["medium", "high", "xhigh", "max"],
    "beam-contributor": ["medium", "high", "xhigh", "max"],
    "gpt-5.6-luna": ["low", "medium", "high", "xhigh", "max"],
    "gpt-6-luna": ["low", "medium", "high", "xhigh", "max"],
    "grok-4.7": ["low", "medium", "high", "xhigh"],
    "muse-spark-1.2-contributor": ["minimal", "low", "medium", "high", "xhigh"],
    "muse-spark-1.3-contributor": ["minimal", "low", "medium", "high", "xhigh"],
}


def resolve_effort_upward(model, effort):
    allowed = MODEL_EFFORTS.get(str(model or "").strip())
    ef = str(effort or "high").strip().lower()
    if not allowed:
        return ef or "high"
    if ef in allowed:
        return ef
    idx = EFFORT_ORDER.index(ef) if ef in EFFORT_ORDER else 0
    for candidate in EFFORT_ORDER[idx:]:
        if candidate in allowed:
            return candidate
    return allowed[-1]
VALID_INVALID_MODEL_ACTIONS = ("fallback_default", "error", "use_default")

class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    request_queue_size = 64


_lock = threading.RLock()
_conn = sqlite3.connect(DB_PATH, timeout=15.0, check_same_thread=False)
_conn.row_factory = sqlite3.Row


def _safe_rollback():
    """回滚任何可能在共享连接上悬挂的事务（异常路径兜底，幂等）。"""
    try:
        if _conn.in_transaction:
            _conn.rollback()
    except Exception:
        pass


def _begin_immediate():
    """开启写事务前先清掉悬挂事务再 BEGIN IMMEDIATE。

    共享连接一旦残留未提交事务（例如只读 handler 里顺手写了库却忘了 commit），
    下一次 BEGIN IMMEDIATE 会直接抛 "cannot start a transaction within a
    transaction"，表现为整条写链路 500。这里做统一入口。
    """
    if _conn.in_transaction:
        _conn.rollback()
    _conn.execute("BEGIN IMMEDIATE")


def _is_lock_error(exc):
    msg = str(exc).lower()
    return "locked" in msg or "busy" in msg


class _write_tx:
    """隐式写事务保护：进入前清理悬挂事务，正常退出 commit，异常 rollback。"""

    def __enter__(self):
        if _conn.in_transaction:
            _conn.rollback()
        return _conn

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            _conn.commit()
        else:
            _safe_rollback()
        return False

with _lock:
    _conn.execute("PRAGMA journal_mode=WAL")
    _conn.execute("PRAGMA synchronous=NORMAL")
    _conn.execute("PRAGMA busy_timeout=15000")
    _conn.execute(
        """
        CREATE TABLE IF NOT EXISTS tasks (
            task_id            TEXT PRIMARY KEY,
            target             TEXT,
            caller             TEXT,
            parent_task_id     TEXT,
            title              TEXT,
            prompt_preview     TEXT,
            cwd                TEXT,
            provider           TEXT,
            model              TEXT,
            effort             TEXT,
            preset             TEXT DEFAULT 'standard',
            status             TEXT,
            current_step       TEXT,
            tool_count         INTEGER DEFAULT 0,
            recent_events_json TEXT DEFAULT '[]',
            usage_json         TEXT DEFAULT '{}',
            context_json       TEXT DEFAULT '{}',
            result_text        TEXT,
            error_text         TEXT,
            workspace_sync     TEXT,
            abort_requested    INTEGER DEFAULT 0,
            created_at         TEXT,
            updated_at         TEXT,
            finished_at        TEXT
        )
        """
    )
    _conn.execute(
        """
        CREATE TABLE IF NOT EXISTS kv_store (
            k          TEXT PRIMARY KEY,
            v          TEXT NOT NULL,
            updated_at TEXT
        )
        """
    )
    try:
        _conn.execute("ALTER TABLE tasks ADD COLUMN preset TEXT DEFAULT 'standard'")
    except sqlite3.OperationalError:
        pass  # 旧库已存在该列，忽略
    try:
        _conn.execute("ALTER TABLE tasks ADD COLUMN usage_json TEXT DEFAULT '{}'")
    except sqlite3.OperationalError:
        pass  # 旧库已存在该列，忽略
    try:
        _conn.execute("ALTER TABLE tasks ADD COLUMN context_json TEXT DEFAULT '{}'")
    except sqlite3.OperationalError:
        pass  # 旧库已存在该列，忽略
    try:
        _conn.execute("ALTER TABLE tasks ADD COLUMN parent_task_id TEXT")
    except sqlite3.OperationalError:
        pass  # 旧库已存在该列，忽略
    for _col_sql in (
        "ALTER TABLE tasks ADD COLUMN mode TEXT",
        "ALTER TABLE tasks ADD COLUMN allowed_write_paths TEXT",
        "ALTER TABLE tasks ADD COLUMN template TEXT",
        "ALTER TABLE tasks ADD COLUMN node_requested TEXT",
        "ALTER TABLE tasks ADD COLUMN attempt INTEGER DEFAULT 1",
        "ALTER TABLE tasks ADD COLUMN lock_waiting_for TEXT",
        "ALTER TABLE tasks ADD COLUMN capabilities TEXT",
        "ALTER TABLE tasks ADD COLUMN checkpoint_preview TEXT",
    ):
        try:
            _conn.execute(_col_sql)
        except sqlite3.OperationalError:
            pass
    _conn.execute(
        """
        CREATE TABLE IF NOT EXISTS active_write_locks (
            lock_key    TEXT PRIMARY KEY,
            task_id     TEXT NOT NULL,
            path_prefix TEXT NOT NULL,
            acquired_at TEXT,
            expires_at  TEXT
        )
        """
    )
    _conn.execute("CREATE INDEX IF NOT EXISTS idx_locks_expires ON active_write_locks(expires_at)")
    _conn.execute("CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id)")
    _conn.execute("CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status)")
    _conn.commit()


def _json_value(v):
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False)
    return v


def _usage_json_value(v):
    """usage_json 统一存 JSON 文本；非法输入退化为 '{}'，绝不抛错。"""
    if v is None:
        return "{}"
    if isinstance(v, dict):
        try:
            return json.dumps(v, ensure_ascii=False)
        except (TypeError, ValueError):
            return "{}"
    if isinstance(v, str):
        s = v.strip()
        if not s:
            return "{}"
        try:
            parsed = json.loads(s)
        except (ValueError, TypeError):
            return "{}"
        if not isinstance(parsed, dict):
            return "{}"
        try:
            return json.dumps(parsed, ensure_ascii=False)
        except (TypeError, ValueError):
            return "{}"
    return "{}"


def _context_json_value(v):
    """context_json 统一存 JSON 文本；非法输入退化为 '{}'，绝不抛错。"""
    if v is None:
        return "{}"
    if isinstance(v, dict):
        try:
            return json.dumps(v, ensure_ascii=False)
        except (TypeError, ValueError):
            return "{}"
    if isinstance(v, str):
        s = v.strip()
        if not s:
            return "{}"
        try:
            parsed = json.loads(s)
        except (ValueError, TypeError):
            return "{}"
        if not isinstance(parsed, dict):
            return "{}"
        try:
            return json.dumps(parsed, ensure_ascii=False)
        except (TypeError, ValueError):
            return "{}"
    return "{}"


def _loads_dict(raw):
    """把库里的 JSON 文本安全解析成 dict；失败一律 {}。"""
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except (ValueError, TypeError):
            return {}
    return {}


def _as_int(v, default=0):
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def _as_float(v, default=0.0):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default

def normalize_payload(data):
    """Normalize inbound payload before any DB write (never logs credentials)."""
    if not isinstance(data, dict):
        return {}
    out = {}
    for key, val in data.items():
        if key == "recent_events":
            key = "recent_events_json"
        elif key == "usage":
            key = "usage_json"  # 入参别名，兼容 caller 直接传 usage 对象
        elif key == "context":
            key = "context_json"  # 入参别名，兼容 caller 直接传 context 对象
        if key not in FIELDS and key != "task_id":
            continue
        if key == "usage_json":
            val = _usage_json_value(val)
        elif key == "context_json":
            val = _context_json_value(val)
        elif key in ("tool_count", "abort_requested", "attempt"):
            try:
                val = int(val)
            except (TypeError, ValueError):
                val = 1 if key == "attempt" else 0
            if key == "abort_requested":
                val = 1 if val else 0
        else:
            val = _json_value(val)
        out[key] = val
    return out


def now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def kv_get(k, default=None):
    with _lock:
        cur = _conn.execute("SELECT v FROM kv_store WHERE k = ?", (k,))
        row = cur.fetchone()
    if not row:
        return default
    try:
        return json.loads(row["v"])
    except (ValueError, TypeError):
        return default


def kv_set(k, value):
    ts = now()
    with _lock:
        _conn.execute(
            "INSERT INTO kv_store (k, v, updated_at) VALUES (?, ?, ?) "
            "ON CONFLICT(k) DO UPDATE SET v=excluded.v, updated_at=excluded.updated_at",
            (k, json.dumps(value, ensure_ascii=False), ts),
        )
        _conn.commit()
    return ts


# ---------- 僵尸任务看门狗 ----------
# 背景（2026-12-06 事故）：worker 被父任务 taskkill /T 连杀后无法写终态，DB 里长期
# 停在 running；而 /api/tasks/<id>/abort 只写标记、由 worker 消费，worker 死了就
# 永远不生效，页面表现为「无结果且无法终止」。这里补三件事：
#   1) 已请求中止且超过宽限期仍无心跳 -> 直接置 aborted（不需要 worker 也能停）
#   2) 心跳超过 stale_seconds -> 置 failed(worker_lost)
#   3) 父任务非正常终止 -> 级联把后代置 aborted（不依赖杀进程树，嵌套任务不再僵死）
WD_DEFAULTS = {
    "enabled": True,
    "interval_seconds": 30,
    "abort_grace_seconds": 120,
    "stale_seconds": 3600,
    # v3.3：step 上限退居防爆底线。0 / None = 不全局覆盖，由 worker 按 preset/mode 分档
    # 决定（simple=80 / standard=180 / complex=250，readonly 不低于 180）。
    "max_steps": 0,
    # 语义兜圈看门狗的窗口与阈值，宿主侧可覆盖（改完无需重启）。
    "noop_window": 10,
    "noop_repeat": 3,
}
# 父任务以这些终态结束时级联收尾后代；completed/success 不动子任务（可能是故意的后台派发）。
CASCADE_PARENT_STATUS = {
    "aborted", "abort", "cancelled", "canceled", "killed", "timeout",
    "failed", "failure", "error",
}


def _future_ts(seconds):
    from datetime import timedelta
    return (datetime.now(timezone.utc) + timedelta(seconds=seconds)).strftime("%Y-%m-%dT%H:%M:%SZ")


def normalize_cwd_for_target(cwd, target):
    """v3.4: cross-platform cwd normalization (same semantics as PC watchdog)."""
    raw = str(cwd or "").strip()
    t = str(target or "").strip().lower()
    if t == "ibx_dsh":
        default = "/data/home/workspace"
        if not raw:
            return default
        s = raw.replace("\\", "/")
        low = s.lower()
        prefix = "e:/deepseek workspace"
        if low == prefix or low.startswith(prefix + "/"):
            rest = s[len(prefix):].strip("/")
            return (default + "/" + rest) if rest else default
        if re.match(r"^[A-Za-z]:/", s) or not s.startswith("/"):
            return default
        return raw
    if t == "pc_dsh":
        default = "E:\\Deepseek Workspace"
        if not raw:
            return default
        s = raw.replace("\\", "/")
        low = s.lower()
        prefix = "/data/home/workspace"
        if low == prefix or low.startswith(prefix + "/"):
            rest = s[len(prefix):].strip("/")
            return (default + "\\" + rest.replace("/", "\\")) if rest else default
        if s.startswith("/"):
            return default
        return raw
    return raw


def _norm_path_prefix(p):
    s = str(p or "").strip().replace("\\", "/")
    if not s:
        return ""
    parts = []
    for seg in s.split("/"):
        if not seg or seg == ".":
            continue
        if seg == ".." and parts and parts[-1] != "..":
            parts.pop()
            continue
        parts.append(seg)
    norm = "/".join(parts)
    if s.startswith("//"):
        norm = "//" + norm
    elif s.startswith("/"):
        norm = "/" + norm
    if re.match(r"^[A-Za-z]:(/|$)", norm) or norm.startswith("//"):
        norm = norm.lower()
    return norm.rstrip("/") or norm


def _parse_write_paths(val):
    if not val:
        return []
    if isinstance(val, str):
        try:
            val = json.loads(val)
        except Exception:
            val = [val]
    if not isinstance(val, list):
        return []
    out = []
    for x in val:
        np = _norm_path_prefix(x)
        if np and np not in out:
            out.append(np)
    return out


def _paths_overlap(p1, p2):
    if not p1 or not p2:
        return False
    return p1 == p2 or p1.startswith(p2 + "/") or p2.startswith(p1 + "/")


def _reap_expired_locks_locked():
    ts = now()
    _conn.execute("DELETE FROM active_write_locks WHERE expires_at IS NOT NULL AND expires_at < ?", (ts,))
    marks = ",".join("?" * len(TERMINAL))
    _conn.execute(
        f"DELETE FROM active_write_locks WHERE task_id NOT IN (SELECT task_id FROM tasks) "
        f"OR task_id IN (SELECT task_id FROM tasks WHERE LOWER(COALESCE(status,'')) IN ({marks}))",
        sorted(TERMINAL),
    )


def _promote_queued_tasks_locked():
    cur_locks = [dict(r) for r in _conn.execute("SELECT task_id, path_prefix FROM active_write_locks").fetchall()]
    q_rows = _conn.execute(
        "SELECT task_id, allowed_write_paths FROM tasks WHERE status = 'queued' AND lock_waiting_for IS NOT NULL "
        "ORDER BY created_at ASC, rowid ASC LIMIT 50"
    ).fetchall()
    ts = now()
    exp = _future_ts(180)
    promoted = []
    for qr in q_rows:
        tid = qr["task_id"]
        paths = _parse_write_paths(qr["allowed_write_paths"])
        conflict = None
        for p in paths:
            for lk in cur_locks:
                if lk["task_id"] != tid and _paths_overlap(p, lk["path_prefix"]):
                    conflict = lk["task_id"]
                    break
            if conflict:
                break
        if conflict:
            continue
        for idx, p in enumerate(paths):
            _conn.execute(
                "INSERT OR REPLACE INTO active_write_locks (lock_key, task_id, path_prefix, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
                (f"{tid}:{idx}", tid, p, ts, exp),
            )
            cur_locks.append({"task_id": tid, "path_prefix": p})
        _conn.execute(
            "UPDATE tasks SET status = 'running', lock_waiting_for = NULL, current_step = '写路径锁已释放，准备启动', updated_at = ? WHERE task_id = ? AND status = 'queued'",
            (ts, tid),
        )
        promoted.append(tid)
    return promoted


def _release_and_promote_locked(task_id):
    _conn.execute("DELETE FROM active_write_locks WHERE task_id = ?", (task_id,))
    _reap_expired_locks_locked()
    return _promote_queued_tasks_locked()


def watchdog_cfg():
    """看门狗参数：kv_store['watchdog'] 可覆盖默认值，改完无需重启。"""
    cfg = dict(WD_DEFAULTS)
    stored = kv_get("watchdog", None)
    if isinstance(stored, dict):
        for key, default in WD_DEFAULTS.items():
            if key not in stored or stored[key] is None:
                continue
            try:
                cfg[key] = type(default)(stored[key])
            except (TypeError, ValueError):
                pass
    return cfg


def _parse_ts(value):
    try:
        return datetime.strptime(str(value), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except (TypeError, ValueError):
        return None


def _active_clause():
    return "status IS NOT NULL AND status != '' AND lower(status) NOT IN (%s)" % (
        ", ".join(["?"] * len(TERMINAL)))


def _close_task(task_id, status, message):
    """把仍在活动状态的任务强制置终态；已是终态的不覆盖。返回是否真的改到。"""
    ts = now()
    params = [status, message, ts, ts, task_id] + sorted(TERMINAL)
    with _lock:
        with _write_tx():
            cur = _conn.execute(
                "UPDATE tasks SET status = ?, "
                "error_text = COALESCE(NULLIF(error_text, ''), ?), "
                "abort_requested = 1, updated_at = ?, finished_at = COALESCE(finished_at, ?) "
                "WHERE task_id = ? AND " + _active_clause(),
                params,
            )
            if cur.rowcount > 0:
                _release_and_promote_locked(task_id)
        return cur.rowcount > 0


def _cascade_abort(parent_id, reason):
    """父任务终止后把仍在活动的后代逐个置 aborted（广度优先，防环）。"""
    closed = []
    queue = [parent_id]
    seen = {parent_id}
    while queue:
        pid = queue.pop(0)
        with _lock:
            cur = _conn.execute(
                "SELECT task_id FROM tasks WHERE parent_task_id = ?", (pid,))
            kids = [row["task_id"] for row in cur.fetchall()]
        for kid in kids:
            if not kid or kid in seen:
                continue
            seen.add(kid)
            queue.append(kid)
            if _close_task(kid, "aborted", reason):
                closed.append(kid)
    return closed


def _reap_once():
    """执行一轮巡检；返回被收尾的 [(task_id, status)]。"""
    cfg = watchdog_cfg()
    if not cfg.get("enabled"):
        return []
    grace = max(0, int(cfg.get("abort_grace_seconds") or 120))
    stale = max(60, int(cfg.get("stale_seconds") or 1800))
    now_dt = datetime.now(timezone.utc)
    with _lock:
        with _write_tx():
            _reap_expired_locks_locked()
            _promote_queued_tasks_locked()
        cur = _conn.execute(
            "SELECT task_id, status, abort_requested, updated_at FROM tasks WHERE "
            + _active_clause(),
            sorted(TERMINAL),
        )
        rows = [dict(r) for r in cur.fetchall()]
    acted = []
    for row in rows:
        updated = _parse_ts(row.get("updated_at"))
        age = (now_dt - updated).total_seconds() if updated else None
        if row.get("abort_requested") and (age is None or age >= grace):
            if _close_task(row["task_id"], "aborted",
                           "中止已请求且 worker 无心跳（进程已丢失），由 hub 看门狗强制收尾"):
                acted.append((row["task_id"], "aborted"))
            continue
        if age is not None and age >= stale:
            if _close_task(row["task_id"], "failed",
                           "worker_lost：超过 %d 分钟无心跳，判定执行进程已丢失" % max(1, stale // 60)):
                acted.append((row["task_id"], "failed"))
    return acted


def _watchdog_loop():
    while True:
        try:
            for task_id, status in _reap_once():
                print("[watchdog] %s -> %s" % (task_id, status), flush=True)
        except Exception as exc:  # 看门狗自身绝不能把服务带崩
            print("[watchdog] error: %r" % (exc,), flush=True)
        try:
            interval = int(watchdog_cfg().get("interval_seconds") or 30)
        except (TypeError, ValueError):
            interval = 30
        time.sleep(max(5, interval))


def read_token():
    try:
        with open(TOKEN_PATH, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return None


def row_to_dict(row):
    if row is None:
        return None
    out = dict(row)
    try:
        out["recent_events"] = json.loads(out.get("recent_events_json") or "[]")
    except (ValueError, TypeError):
        out["recent_events"] = []
    # usage_json：库里存 JSON 文本；对外同时给解析后的对象与原始文本（向后兼容）。
    raw_usage = out.get("usage_json")
    usage = {}
    if isinstance(raw_usage, dict):
        usage = raw_usage
    elif isinstance(raw_usage, str) and raw_usage.strip():
        try:
            parsed = json.loads(raw_usage)
            if isinstance(parsed, dict):
                usage = parsed
        except (ValueError, TypeError):
            usage = {}
    out["usage"] = usage
    if not isinstance(raw_usage, str):
        out["usage_json"] = json.dumps(usage, ensure_ascii=False) if usage else "{}"
    # context_json：对外给解析后的 context 对象与原始文本（旧任务为 {}）。
    raw_ctx = out.get("context_json")
    context = _loads_dict(raw_ctx)
    out["context"] = context
    if not isinstance(raw_ctx, str):
        out["context_json"] = json.dumps(context, ensure_ascii=False) if context else "{}"
    return out


def fetch_task(task_id):
    with _lock:
        cur = _conn.execute("SELECT * FROM tasks WHERE task_id = ?", (task_id,))
        return row_to_dict(cur.fetchone())


class Handler(BaseHTTPRequestHandler):
    server_version = "fhaz-tasks/1.0"
    sys_version = ""
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        # request line only, never headers or bodies (no token leakage)
        try:
            print("%s %s" % (self.address_string(), fmt % args), flush=True)
        except Exception:
            pass

    # ---------- helpers ----------

    def _send(self, code, payload, ctype="application/json; charset=utf-8", headers=None):
        if isinstance(payload, (dict, list)):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        else:
            body = payload.encode("utf-8")
            ctype = "text/html; charset=utf-8"
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, val in (headers or {}).items():
            self.send_header(key, val)
        self.end_headers()
        self.wfile.write(body)

    def _err(self, code, msg, headers=None):
        self._send(code, {"error": msg}, headers=headers)

    def _db_busy(self):
        """SQLite 瞬时锁冲突：返回 503 + Retry-After，让调用方重试而不是 500。"""
        return self._err(503, "database is busy, retry later", headers={"Retry-After": "2"})

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0:
            return {}
        if length > MAX_BODY:
            raise ValueError("body too large")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8") or "{}")
        if not isinstance(data, dict):
            raise ValueError("body must be a JSON object")
        return data

    def _auth(self):
        """Return 'ui' (nginx-injected), 'bearer', or None."""
        if (self.headers.get("X-Fhaz-Ui-Auth") or "").strip() == "1":
            return "ui"
        auth = self.headers.get("Authorization") or ""
        if auth.startswith("Bearer "):
            supplied = auth[7:].strip()
            expected = read_token()
            if expected and supplied and hmac.compare_digest(supplied, expected):
                return "bearer"
        return None

    def _route_parts(self):
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        return path, parse_qs(parsed.query)

    def _index_html(self):
        try:
            with open(INDEX_PATH, "r", encoding="utf-8") as fh:
                return fh.read()
        except OSError:
            return INDEX_HTML  # 文件缺失时的兜底

    # ---------- HTTP verbs ----------

    def _opencode_quota(self, query):
        import os, time, urllib.request, urllib.error
        token_path = "/etc/fhaz-tasks/opencode-go.token"
        key = ""
        try:
            if os.path.exists(token_path):
                with open(token_path, "r", encoding="utf-8") as tf:
                    key = tf.read().strip()
        except Exception:
            key = ""
        if not key:
            return self._send(200, {"configured": False, "error": "API key not configured"})

        force_refresh = str((query.get("refresh") or [""])[0]).strip() in ("1", "true", "yes")
        cached_obj = kv_get("opencode_go_quota", None)
        now_ts = int(time.time())
        if (not force_refresh) and isinstance(cached_obj, dict) and cached_obj.get("usage"):
            fetched_ts = int(cached_obj.get("fetched_ts") or 0)
            if now_ts - fetched_ts < 60:
                out = dict(cached_obj)
                out["cached"] = True
                return self._send(200, out)

        req = urllib.request.Request(
            "https://opencode.ai/zen/go/v1/usage",
            headers={
                "Authorization": "Bearer " + key,
                "User-Agent": "opencode/1.0",
                "Accept": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw = json.loads(resp.read().decode("utf-8"))
            usage = raw.get("usage") if isinstance(raw, dict) else {}
            payload = {
                "configured": True,
                "cached": False,
                "stale": False,
                "fetched_ts": now_ts,
                "fetched_at": now(),
                "usage": usage,
            }
            kv_set("opencode_go_quota", payload)
            return self._send(200, payload)
        except Exception as e:
            err_msg = type(e).__name__
            if isinstance(e, urllib.error.HTTPError):
                err_msg = f"HTTP {e.code}"
            if isinstance(cached_obj, dict) and cached_obj.get("usage"):
                out = dict(cached_obj)
                out["cached"] = True
                out["stale"] = True
                out["error"] = err_msg
                return self._send(200, out)
            return self._send(200, {"configured": True, "cached": False, "stale": True, "error": err_msg, "usage": None})

    def do_GET(self):
        try:
            path, query = self._route_parts()

            if path in ("/health", "/healthz"):
                return self._send(200, {"ok": True})

            if path in ("/", "/index.html"):
                return self._send(200, self._index_html(), ctype="text/html; charset=utf-8")

            if path == "/api/settings":
                if not self._auth():
                    return self._err(401, "unauthorized")
                st = kv_get("settings", DEFAULT_SETTINGS)
                if isinstance(st, dict):
                    st = dict(st)
                    st["model_efforts"] = MODEL_EFFORTS
                    # v3.3：把看门狗实际生效参数一起下发。MCP 据此拿到 max_steps，
                    # 宿主侧改 kv_store['watchdog'] 就能统一调步数底线，不用改代码。
                    st["watchdog"] = watchdog_cfg()
                return self._send(200, st)

            if path == "/api/catalog":
                if not self._auth():
                    return self._err(401, "unauthorized")
                return self._send(200, kv_get("catalog", DEFAULT_CATALOG))

            if path == "/api/catalog/refresh":
                if not self._auth():
                    return self._err(401, "unauthorized")
                return self._send(200, {"ok": True, "catalog": kv_get("catalog", DEFAULT_CATALOG)})

            if path == "/api/context-overview":
                if not self._auth():
                    return self._err(401, "unauthorized")
                return self._context_overview()

            if path == "/api/opencode-quota":
                if not self._auth():
                    return self._err(401, "unauthorized")
                return self._opencode_quota(query)

            if path == "/api/stats/7d":
                if not self._auth():
                    return self._err(401, "unauthorized")
                return self._stats_7d()

            if path == "/api/nodes/health":
                if not self._auth():
                    return self._err(401, "unauthorized")
                return self._nodes_health()

            if path == "/api/tasks":
                kind = self._auth()
                if not kind:
                    return self._err(401, "unauthorized")
                return self._list_tasks(query)

            if path.startswith("/api/tasks/"):
                kind = self._auth()
                if not kind:
                    return self._err(401, "unauthorized")
                task_id = path[len("/api/tasks/"):]
                if "/" in task_id:
                    return self._err(404, "not_found")
                task = fetch_task(task_id)
                if not task:
                    return self._err(404, "not_found")
                return self._send(200, task)

            return self._err(404, "not_found")
        except Exception as e:
            import traceback
            print("fhaz-tasks internal error in do_GET: %r" % (e,), file=sys.stderr, flush=True)
            traceback.print_exc(file=sys.stderr)
            try:
                self._send(500, {"error": "internal_error"})
            except Exception:
                pass
    def do_POST(self):
        try:
            path, _query = self._route_parts()

            if path == "/api/catalog/refresh":
                if not self._auth():
                    return self._err(401, "unauthorized")
                return self._send(200, {"ok": True, "catalog": kv_get("catalog", DEFAULT_CATALOG)})

            if path == "/api/catalog":
                if not self._auth():
                    return self._err(401, "unauthorized")
                try:
                    data = self._read_json()
                except Exception:
                    return self._err(400, "invalid_json")
                return self._update_catalog(data)

            if path == "/api/tasks":
                if self._auth() != "bearer":
                    return self._err(401, "unauthorized")
                try:
                    data = self._read_json()
                except Exception:
                    return self._err(400, "invalid_json")
                return self._create_task(data)

            if path == "/api/quota":
                if not self._auth():
                    return self._err(401, "unauthorized")
                try:
                    data = self._read_json()
                except Exception:
                    return self._err(400, "invalid_json")
                return self._update_quota_waterline(data)

            if path.startswith("/api/tasks/") and path.endswith("/retry"):
                if not self._auth():
                    return self._err(401, "unauthorized")
                task_id = path[len("/api/tasks/"):-len("/retry")]
                if not task_id or "/" in task_id:
                    return self._err(404, "not_found")
                try:
                    data = self._read_json()
                except Exception:
                    data = {}
                return self._retry_task(task_id, data)

            if path.startswith("/api/tasks/") and path.endswith("/abort"):
                if not self._auth():
                    return self._err(401, "unauthorized")
                task_id = path[len("/api/tasks/"):-len("/abort")]
                if not task_id or "/" in task_id:
                    return self._err(404, "not_found")
                return self._abort_task(task_id)

            return self._err(404, "not_found")
        except Exception as e:
            import traceback
            print("fhaz-tasks internal error in do_POST: %r" % (e,), file=sys.stderr, flush=True)
            traceback.print_exc(file=sys.stderr)
            try:
                self._send(500, {"error": "internal_error"})
            except Exception:
                pass
    def do_PUT(self):
        try:
            path, _query = self._route_parts()
            if path == "/api/settings":
                if not self._auth():
                    return self._err(401, "unauthorized")
                try:
                    data = self._read_json()
                except Exception:
                    return self._err(400, "invalid_json")
                return self._save_settings(data)
            return self._err(404, "not_found")
        except Exception as e:
            import traceback
            print("fhaz-tasks internal error in do_PUT: %r" % (e,), file=sys.stderr, flush=True)
            traceback.print_exc(file=sys.stderr)
            try:
                self._send(500, {"error": "internal_error"})
            except Exception:
                pass

    def do_PATCH(self):
        try:
            path, _query = self._route_parts()
            if path.startswith("/api/tasks/") and self._auth() == "bearer":
                task_id = path[len("/api/tasks/"):]
                if not task_id or "/" in task_id:
                    return self._err(404, "not_found")
                try:
                    data = self._read_json()
                except Exception:
                    return self._err(400, "invalid_json")
                return self._patch_task(task_id, data)
            if path.startswith("/api/tasks/"):
                return self._err(401, "unauthorized")
            return self._err(404, "not_found")
        except Exception as e:
            import traceback
            print("fhaz-tasks internal error in do_PATCH: %r" % (e,), file=sys.stderr, flush=True)
            traceback.print_exc(file=sys.stderr)
            try:
                self._send(500, {"error": "internal_error"})
            except Exception:
                pass
    def do_DELETE(self):
        try:
            path, _query = self._route_parts()
            if path.startswith("/api/tasks/"):
                if not self._auth():
                    return self._err(401, "unauthorized")
                task_id = path[len("/api/tasks/"):]
                if not task_id or "/" in task_id:
                    return self._err(404, "not_found")
                return self._delete_task(task_id)
            return self._err(404, "not_found")
        except Exception as e:
            import traceback
            print("fhaz-tasks internal error in do_DELETE: %r" % (e,), file=sys.stderr, flush=True)
            traceback.print_exc(file=sys.stderr)
            try:
                self._send(500, {"error": "internal_error"})
            except Exception:
                pass
    # ---------- handlers ----------

    def _context_overview(self):
        """聚合带 context_json 的 agent-hub 任务（只读，最多 5000 条）。"""
        try:
            with _lock:
                cur = _conn.execute(
                    "SELECT task_id, target, caller, status, created_at, finished_at, context_json "
                    "FROM tasks WHERE context_json IS NOT NULL AND context_json != '' AND context_json != '{}' "
                    "ORDER BY created_at DESC LIMIT 5000"
                )
                rows = cur.fetchall()
        except Exception:
            rows = []

        days, models, callers, tools = {}, {}, {}, {}
        totals = {"tasks": 0, "requests": 0, "tokens": 0, "cost_usd": 0.0}

        for r in rows:
            try:
                ctx = _loads_dict(r["context_json"])
                if not ctx:
                    continue
                cur_ctx = _loads_dict(ctx.get("current"))
                timing = _loads_dict(ctx.get("timing"))
                counts = _loads_dict(ctx.get("counts"))
                reqs = ctx.get("requests")
                if not isinstance(reqs, list):
                    reqs = []
                current_total = _as_int(cur_ctx.get("total"))
                req_tokens = 0
                for q in reqs:
                    if isinstance(q, dict):
                        req_tokens += _as_int(q.get("total"))
                if current_total <= 0 and req_tokens <= 0:
                    continue

                totals["tasks"] += 1
                totals["requests"] += len(reqs)
                totals["tokens"] += req_tokens or current_total
                totals["cost_usd"] += _as_float(ctx.get("cost_usd"))

                day = str(r["created_at"] or "")[:10] or "unknown"
                d = days.get(day)
                if d is None:
                    d = days[day] = {"day": day, "tasks": 0, "tokens": 0,
                                     "window_sum": 0.0, "window_n": 0,
                                     "ttft_sum": 0.0, "ttft_n": 0}
                d["tasks"] += 1
                d["tokens"] += req_tokens or current_total
                cw = _as_int(ctx.get("contextWindow"))
                if cw > 0 and current_total > 0:
                    d["window_sum"] += min(100.0, current_total * 100.0 / cw)
                    d["window_n"] += 1
                ttft = _as_float(timing.get("ttftMs"))
                calls = max(1, _as_int(timing.get("calls")))
                if ttft > 0:
                    d["ttft_sum"] += ttft / calls
                    d["ttft_n"] += 1

                provider = str(ctx.get("provider") or "")
                model = str(ctx.get("model") or "")
                if model:
                    key = provider + "::" + model
                    m = models.get(key)
                    if m is None:
                        m = models[key] = {"provider": provider, "model": model, "tasks": 0,
                                           "requests": 0, "tokens": 0, "window_sum": 0.0,
                                           "window_n": 0, "out_tokens": 0, "gen_ms": 0.0}
                    m["tasks"] += 1
                    m["requests"] += len(reqs)
                    m["tokens"] += req_tokens or current_total
                    m["out_tokens"] += _as_int(timing.get("speedTokens"))
                    m["gen_ms"] += _as_float(timing.get("speedMs"))
                    if cw > 0 and current_total > 0:
                        m["window_sum"] += min(100.0, current_total * 100.0 / cw)
                        m["window_n"] += 1

                caller = str(r["caller"] or "unknown")
                c = callers.get(caller)
                if c is None:
                    c = callers[caller] = {"caller": caller, "tasks": 0, "tokens": 0}
                c["tasks"] += 1
                c["tokens"] += req_tokens or current_total

                tally = timing.get("toolTally")
                if isinstance(tally, dict):
                    for name, info in tally.items():
                        if not name:
                            continue
                        t = tools.get(name)
                        if t is None:
                            t = tools[name] = {"tool": name, "calls": 0, "ms": 0.0}
                        if isinstance(info, dict):
                            t["calls"] += _as_int(info.get("count", info.get("calls")))
                            t["ms"] += _as_float(info.get("ms"))
                        else:
                            t["calls"] += _as_int(info, 0)
            except Exception:
                continue

        day_list = []
        for d in sorted(days.values(), key=lambda x: x["day"]):
            day_list.append({
                "day": d["day"],
                "tasks": d["tasks"],
                "tokens": d["tokens"],
                "avg_window_pct": round(d["window_sum"] / d["window_n"], 1) if d["window_n"] else None,
                "avg_ttft_ms": round(d["ttft_sum"] / d["ttft_n"], 1) if d["ttft_n"] else None,
            })

        model_list = []
        for m in sorted(models.values(), key=lambda x: x["tokens"], reverse=True):
            gen_s = m["gen_ms"] / 1000.0
            model_list.append({
                "provider": m["provider"],
                "model": m["model"],
                "tasks": m["tasks"],
                "requests": m["requests"],
                "tokens": m["tokens"],
                "avg_tps": round(m["out_tokens"] / gen_s, 1) if gen_s > 0 else None,
                "avg_window_pct": round(m["window_sum"] / m["window_n"], 1) if m["window_n"] else None,
            })

        caller_list = sorted(callers.values(), key=lambda x: x["tokens"], reverse=True)
        tool_list = sorted(tools.values(), key=lambda x: (x["calls"], x["ms"]), reverse=True)
        for t in tool_list:
            t["ms"] = round(t["ms"], 1)

        totals["cost_usd"] = round(totals["cost_usd"], 6)
        return self._send(200, {
            "generated_at": now(),
            "totals": totals,
            "days": day_list,
            "models": model_list,
            "callers": caller_list,
            "tools": tool_list[:40],
        })

    def _list_tasks(self, query):
        where, params = [], []
        target = (query.get("target") or [""])[0].strip()
        status = (query.get("status") or [""])[0].strip()
        if target and target.lower() != "all":
            where.append("target = ?")
            params.append(target)
        if status and status.lower() != "all":
            where.append("status = ?")
            params.append(status)
        try:
            limit = int((query.get("limit") or ["100"])[0])
        except ValueError:
            limit = 100
        limit = max(1, min(limit, 500))

        sql = "SELECT * FROM tasks"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY created_at DESC, rowid DESC LIMIT ?"
        params.append(limit)

        with _lock:
            cur = _conn.execute(sql, params)
            rows = [row_to_dict(r) for r in cur.fetchall()]
        return self._send(200, {"tasks": rows, "count": len(rows)})

    def _create_task(self, data):
        raw_id = str(data.get("task_id") or "").strip()
        target = str(data.get("target") or "").strip()
        if not raw_id or not target:
            return self._err(400, "task_id and target are required")
        if not SAFE_ID.match(raw_id):
            return self._err(400, "invalid task_id")

        ts = now()
        values = {f: None for f in FIELDS}
        for key, val in normalize_payload(data).items():
            values[key] = val
        values["task_id"] = raw_id
        values["target"] = target
        # v3.4: normalize cwd by target before insert
        values["cwd"] = normalize_cwd_for_target(values.get("cwd"), target)
        values["status"] = values.get("status") or "queued"
        if values.get("tool_count") is None:
            values["tool_count"] = 0
        if values.get("recent_events_json") is None:
            values["recent_events_json"] = "[]"
        if values.get("usage_json") is None:
            values["usage_json"] = "{}"
        values["abort_requested"] = 1 if values.get("abort_requested") else 0
        values["created_at"] = values.get("created_at") or ts
        values["updated_at"] = ts

        cols = ", ".join(FIELDS)
        marks = ", ".join(["?"] * len(FIELDS))
        params = [values[f] for f in FIELDS]
        try:
            with _lock:
                _begin_immediate()
                _reap_expired_locks_locked()
                if values.get("mode") == "write":
                    wpaths = _parse_write_paths(values.get("allowed_write_paths"))
                    if wpaths:
                        cur_locks = [dict(r) for r in _conn.execute("SELECT task_id, path_prefix FROM active_write_locks").fetchall()]
                        blocker = None
                        for p in wpaths:
                            for lk in cur_locks:
                                if lk["task_id"] != raw_id and _paths_overlap(p, lk["path_prefix"]):
                                    blocker = lk["task_id"]
                                    break
                            if blocker:
                                break
                        if blocker:
                            values["status"] = "queued"
                            values["lock_waiting_for"] = blocker
                            values["current_step"] = f"写路径锁排队中（等待 {blocker}）"
                        else:
                            exp = _future_ts(180)
                            for idx, p in enumerate(wpaths):
                                _conn.execute(
                                    "INSERT OR REPLACE INTO active_write_locks (lock_key, task_id, path_prefix, acquired_at, expires_at) VALUES (?, ?, ?, ?, ?)",
                                    (f"{raw_id}:{idx}", raw_id, p, ts, exp),
                                )
                params = [values[f] for f in FIELDS]
                _conn.execute(
                    "INSERT INTO tasks (%s) VALUES (%s)" % (cols, marks), params
                )
                _conn.commit()
        except sqlite3.IntegrityError:
            _safe_rollback()
            return self._err(409, "task_id exists")
        except sqlite3.OperationalError as exc:
            _safe_rollback()
            if _is_lock_error(exc):
                return self._db_busy()
            raise
        except Exception:
            _safe_rollback()
            raise
        task = fetch_task(raw_id)
        return self._send(201, task)

    def _patch_task(self, task_id, data):
        if not fetch_task(task_id):
            return self._err(404, "not_found")

        updates = {}
        for key, val in normalize_payload(data).items():
            if key == "task_id":
                continue
            updates[key] = val
        if "cwd" in updates:
            _t = fetch_task(task_id)
            updates["cwd"] = normalize_cwd_for_target(updates.get("cwd"), (_t or {}).get("target"))

        ts = now()
        updates["updated_at"] = ts
        status = updates.get("status")
        if status and str(status).lower() in TERMINAL and "finished_at" not in updates:
            updates["finished_at"] = ts

        sets = ", ".join("%s = ?" % k for k in updates)
        params = list(updates.values()) + [task_id]
        try:
            with _lock:
                with _write_tx():
                    _conn.execute("UPDATE tasks SET %s WHERE task_id = ?" % sets, params)
                    if status and str(status).lower() in TERMINAL:
                        _release_and_promote_locked(task_id)
                    else:
                        _conn.execute(
                            "UPDATE active_write_locks SET expires_at = ? WHERE task_id = ?",
                            (_future_ts(180), task_id),
                        )
        except sqlite3.OperationalError as exc:
            _safe_rollback()
            if _is_lock_error(exc):
                return self._db_busy()
            raise
        if status and str(status).lower() in CASCADE_PARENT_STATUS:
            closed = _cascade_abort(
                task_id,
                "父任务 %s 已终止（%s），子任务随之收尾" % (task_id, str(status).lower()),
            )
            if closed:
                print("[cascade] %s -> %s" % (task_id, ",".join(closed)), flush=True)
        return self._send(200, fetch_task(task_id))

    def _abort_task(self, task_id):
        task = fetch_task(task_id)
        if not task:
            return self._err(404, "not_found")
        ts = now()
        try:
            with _lock:
                with _write_tx():
                    _conn.execute(
                        "UPDATE tasks SET abort_requested = 1, updated_at = ? WHERE task_id = ?",
                        (ts, task_id),
                    )
        except sqlite3.OperationalError as exc:
            _safe_rollback()
            if _is_lock_error(exc):
                return self._db_busy()
            raise
        # worker 还活着时会自己消费标记并 taskkill；但 worker 已死（父任务连杀进程树）
        # 时没人再改状态，这里按心跳宽限期直接收尾，保证页面上的中止一定生效。
        if str(task.get("status") or "").lower() not in TERMINAL:
            updated = _parse_ts(task.get("updated_at"))
            age = (datetime.now(timezone.utc) - updated).total_seconds() if updated else None
            grace = max(0, int(watchdog_cfg().get("abort_grace_seconds") or 120))
            if age is None or age >= grace:
                if _close_task(
                    task_id, "aborted",
                    "已中止：worker 无心跳（执行进程已丢失），由 hub 直接收尾",
                ):
                    print("[abort] %s 强制收尾（worker 无心跳）" % task_id, flush=True)
                    _cascade_abort(task_id, "父任务 %s 已中止，子任务随之收尾" % task_id)
        return self._send(200, fetch_task(task_id))

    def _delete_task(self, task_id):
        try:
            with _lock:
                with _write_tx():
                    cur = _conn.execute("DELETE FROM tasks WHERE task_id = ?", (task_id,))
                    changed = cur.rowcount
        except sqlite3.OperationalError as exc:
            _safe_rollback()
            if _is_lock_error(exc):
                return self._db_busy()
            raise
        if not changed:
            return self._err(404, "not_found")
        return self._send(200, {"ok": True, "deleted": task_id})

    def _save_settings(self, data):
        presets = data.get("presets")
        if not isinstance(presets, list) or not presets:
            return self._err(400, "presets must be a non-empty list")
        clean, seen = [], set()
        for p in presets:
            if not isinstance(p, dict) or not str(p.get("id") or "").strip():
                return self._err(400, "invalid preset")
            pid = str(p["id"]).strip()
            if pid in seen:
                return self._err(400, "duplicate preset id")
            seen.add(pid)
            item = dict(p)
            item["id"] = pid
            clean.append(item)
        default_preset = str(data.get("default_preset") or "").strip()
        if default_preset not in seen:
            return self._err(400, "default_preset must be one of presets")

        allowed = data.get("allowed_providers")
        if not isinstance(allowed, list) or not allowed:
            return self._err(400, "allowed_providers must be a non-empty list")
        allowed = [str(p).strip() for p in allowed if isinstance(p, str) and str(p).strip()]
        # 强制排除未授权 provider（含 preset / 回退目标）
        allowed = [p for p in allowed if p in AUTHORIZED_PROVIDERS]
        if not allowed:
            return self._err(400, "no authorized provider")
        for p in clean:
            if p.get("provider") not in allowed:
                p["provider"] = allowed[0]
            if p.get("model"):
                p["effort"] = resolve_effort_upward(p.get("model"), p.get("effort"))
        action = str(data.get("on_invalid_model") or "fallback_default").strip()
        if action not in VALID_INVALID_MODEL_ACTIONS:
            action = "fallback_default"  # 排除未授权回退
        cleanup = data.get("session_cleanup")
        if not isinstance(cleanup, dict):
            cleanup = DEFAULT_SETTINGS["session_cleanup"]
        cur_settings = kv_get("settings", DEFAULT_SETTINGS)
        active_profile = str(data.get("active_profile") or cur_settings.get("active_profile") or "opencode-go").strip()
        profiles = data.get("profiles") if isinstance(data.get("profiles"), dict) else cur_settings.get("profiles", DEFAULT_PROFILES)
        qw = data.get("quota_waterline") if isinstance(data.get("quota_waterline"), dict) else cur_settings.get("quota_waterline", DEFAULT_SETTINGS["quota_waterline"])
        settings = {
            "active_profile": active_profile,
            "default_preset": default_preset,
            "allowed_providers": allowed,
            "on_invalid_model": action,
            "session_cleanup": cleanup,
            "quota_waterline": qw,
            "presets": clean,
            "profiles": profiles,
        }
        settings["updated_at"] = kv_set("settings", settings)
        settings["model_efforts"] = MODEL_EFFORTS
        return self._send(200, settings)

    def _stats_7d(self):
        from datetime import timedelta
        cutoff = (datetime.now(timezone.utc) - timedelta(days=7)).strftime("%Y-%m-%dT%H:%M:%SZ")
        with _lock:
            rows = _conn.execute(
                "SELECT preset, target, status, usage_json, error_text, current_step FROM tasks WHERE created_at >= ?",
                (cutoff,),
            ).fetchall()
        by_preset, by_target = {}, {}
        total_input, total_cache_read = 0, 0
        error_reasons = {
            "ABORT_LOOP_NOOP": 0, "ABORT_STALLED": 0, "ABORT_LOOP_ERROR": 0,
            "ABORT_MAX_STEPS": 0, "429": 0, "Win32Error 5": 0, "other": 0,
        }
        for r in rows:
            p = str(r["preset"] or "standard")
            tg = str(r["target"] or "unknown")
            st = str(r["status"] or "").lower()
            u = _loads_dict(r["usage_json"])
            tok = _as_int(u.get("total_tokens"))
            in_tok = _as_int(u.get("input_tokens"))
            cr_tok = _as_int(u.get("cache_read_tokens"))
            total_input += in_tok
            total_cache_read += cr_tok
            for bucket, key in ((by_preset, p), (by_target, tg)):
                b = bucket.setdefault(key, {
                    "tasks": 0, "tokens": 0, "input_tokens": 0, "cache_read_tokens": 0,
                    "completed": 0, "partial_completed": 0, "failed": 0,
                })
                b["tasks"] += 1
                b["tokens"] += tok
                b["input_tokens"] += in_tok
                b["cache_read_tokens"] += cr_tok
                # v3.3：partial_completed 是「跑出东西但没跑完」，既不是完整成功也不是失败。
                # 单独计数，同时计入 completed 桶（否则成功率会被系统性低估），但不再算 failed。
                if st == "partial_completed":
                    b["partial_completed"] += 1
                    b["completed"] += 1
                elif st == "completed":
                    b["completed"] += 1
                elif st in ("failed", "aborted"):
                    b["failed"] += 1
            if st in ("failed", "aborted", "partial_completed"):
                err_hay = f"{r['error_text'] or ''} {r['current_step'] or ''}"
                if err_hay.strip():
                    matched_reason = False
                    for tag in ("ABORT_LOOP_NOOP", "ABORT_STALLED", "ABORT_LOOP_ERROR", "ABORT_MAX_STEPS"):
                        if tag in err_hay:
                            error_reasons[tag] += 1
                            matched_reason = True
                            break
                    if not matched_reason:
                        if "429" in err_hay or "rate limit" in err_hay.lower():
                            error_reasons["429"] += 1
                        elif "Win32Error 5" in err_hay or "Win32Error: 5" in err_hay or "SetNamedSecurityInfoW" in err_hay:
                            error_reasons["Win32Error 5"] += 1
                        elif st in ("failed", "aborted"):
                            error_reasons["other"] += 1
        cache_denom = total_cache_read + total_input
        cache_hit_pct = round(total_cache_read * 100.0 / cache_denom, 1) if cache_denom > 0 else 0.0
        settings = kv_get("settings", DEFAULT_SETTINGS)
        return self._send(200, {
            "days": 7,
            "total_tasks": len(rows),
            "cache_hit_pct": cache_hit_pct,
            "total_cache_read_tokens": total_cache_read,
            "total_input_tokens": total_input,
            "error_reasons": {k: v for k, v in error_reasons.items() if v > 0},
            "by_preset": by_preset,
            "by_target": by_target,
            "quota_waterline": settings.get("quota_waterline", DEFAULT_SETTINGS["quota_waterline"]),
        })

    def _nodes_health(self):
        nodes = {}
        now_dt = datetime.now(timezone.utc)
        with _lock:
            # 只读 handler：这里不写库。过期锁清理交给后台看门狗（_reap_once）负责；
            # 曾在共享连接上留下未提交事务，导致后续 BEGIN IMMEDIATE 直接 500。
            lock_rows = _conn.execute(
                "SELECT lock_key, task_id, path_prefix, acquired_at, expires_at FROM active_write_locks ORDER BY acquired_at ASC"
            ).fetchall()
            active_locks_detail = []
            for lr in lock_rows:
                exp_dt = _parse_ts(lr["expires_at"])
                rem = max(0, int((exp_dt - now_dt).total_seconds())) if exp_dt else 0
                active_locks_detail.append({
                    "task_id": lr["task_id"],
                    "path_prefix": lr["path_prefix"],
                    "acquired_at": lr["acquired_at"],
                    "expires_at": lr["expires_at"],
                    "remaining_sec": rem,
                })
            queued_rows = _conn.execute(
                "SELECT task_id, lock_waiting_for, title FROM tasks WHERE status = 'queued' AND lock_waiting_for IS NOT NULL ORDER BY created_at ASC LIMIT 20"
            ).fetchall()
            queued_waiting = [dict(r) for r in queued_rows]
            for tg in ("pc_dsh", "ibx_dsh"):
                inflight = _conn.execute(
                    "SELECT COUNT(*) AS c FROM tasks WHERE target = ? AND LOWER(COALESCE(status,'')) IN ('running','queued')",
                    (tg,),
                ).fetchone()["c"]
                last_row = _conn.execute(
                    "SELECT task_id, status, updated_at, capabilities FROM tasks WHERE target = ? ORDER BY updated_at DESC LIMIT 1",
                    (tg,),
                ).fetchone()
                ctx_row = _conn.execute(
                    "SELECT task_id, context_json FROM tasks WHERE target = ? AND context_json IS NOT NULL AND context_json != '' AND context_json != '{}' ORDER BY updated_at DESC LIMIT 1",
                    (tg,),
                ).fetchone()
                idle_health = None
                if ctx_row and ctx_row["context_json"]:
                    ctx_obj = _loads_dict(ctx_row["context_json"])
                    cur_obj = _loads_dict(ctx_obj.get("current"))
                    if cur_obj:
                        idle_health = {
                            "task_id": ctx_row["task_id"],
                            "tools_tokens": _as_int(cur_obj.get("tools")),
                            "total_tokens": _as_int(cur_obj.get("total")),
                        }
                caps = None
                if last_row and last_row["capabilities"]:
                    try:
                        caps = json.loads(last_row["capabilities"])
                    except Exception:
                        caps = last_row["capabilities"]
                nodes[tg] = {
                    "target": tg,
                    "inflight": inflight,
                    "last_task_id": last_row["task_id"] if last_row else None,
                    "last_status": last_row["status"] if last_row else None,
                    "last_heartbeat": last_row["updated_at"] if last_row else None,
                    "capabilities": caps,
                    "idle_health": idle_health,
                }
        return self._send(200, {
            "nodes": nodes,
            "active_locks": len(active_locks_detail),
            "active_locks_detail": active_locks_detail,
            "queued_waiting": queued_waiting,
        })

    def _update_quota_waterline(self, data):
        settings = kv_get("settings", DEFAULT_SETTINGS)
        if not isinstance(settings, dict):
            settings = json.loads(json.dumps(DEFAULT_SETTINGS))
        cur = dict(settings.get("quota_waterline") or DEFAULT_SETTINGS["quota_waterline"])
        for k in ("window_5h_pct", "week_pct", "month_pct"):
            if k in data:
                try:
                    cur[k] = max(0, min(100, float(data[k])))
                except (TypeError, ValueError):
                    pass
        if "auto_downgrade_at_85" in data:
            cur["auto_downgrade_at_85"] = bool(data["auto_downgrade_at_85"])
        cur["updated_at"] = now()
        settings["quota_waterline"] = cur
        kv_set("settings", settings)
        return self._send(200, {"ok": True, "quota_waterline": cur})

    def _retry_task(self, task_id, data):
        orig = fetch_task(task_id)
        if not orig:
            return self._err(404, "not_found")
        preset = str(data.get("preset") or orig.get("preset") or "standard").strip()
        if preset not in ("simple", "standard", "complex"):
            preset = "standard"
        settings = kv_get("settings", DEFAULT_SETTINGS)
        presets = settings.get("presets") or DEFAULT_PRESETS
        hit = next((p for p in presets if p.get("id") == preset), presets[0])
        import secrets
        new_id = f"{'pc-dsh' if orig.get('target') == 'pc_dsh' else 'ibx-dsh'}-{secrets.token_hex(3)}"
        ts = now()
        # v3.3 Resume：resume=true 时不是「升档重跑」而是「从检查点续跑」。
        # 两者差别只在 prompt 与 current_step：续跑必须把前序检查点路径钉在正文最前面，
        # 并按 readonly/write 给出不同的续跑铁律，否则子任务会从头再扫一遍已完成的部分。
        resume = bool(data.get("resume"))
        target_t = orig.get("target") or "pc_dsh"
        orig_mode = str(orig.get("mode") or "").strip().lower()
        ck_name = f"{task_id}.md"
        ck_path = (f"E:\\Deepseek Workspace\\scratch\\{ck_name}"
                   if target_t == "pc_dsh"
                   else f"/data/home/workspace/scratch/{ck_name}")
        new_prompt = None
        new_step = None
        if resume:
            lines = [
                "[续跑上下文]",
                f"本任务是 {task_id} 的续跑（原状态：{orig.get('status') or 'unknown'}）。",
                f"前序检查点路径：{ck_path}",
                "第一步必须先读取该检查点文件，确认哪些部分已经完成。",
            ]
            if orig_mode == "write":
                lines.append(
                    "铁律：动手前先执行 `git status` 与 `git diff` 核对磁盘上的实际修改状态"
                    "（不要相信记忆里的进度），再续做未完成部分，交付前执行自检门禁。")
            else:
                lines.append(
                    "铁律：严禁重复扫描检查点里已确认完成的项；只处理剩余项，"
                    "最后把前序结论与本次新增结论合并成一份完整报告。")
            lines += ["", "[原始任务正文]", str(orig.get("prompt_preview") or "")]
            new_prompt = "\n".join(lines)
            new_step = f"已创建检查点续跑记录，检查点：{ck_path}"
        new_data = {
            "task_id": new_id,
            "target": target_t,
            "caller": "dashboard-resume" if resume else "dashboard-retry",
            "parent_task_id": task_id,
            "title": (f"[续跑:{task_id}] {orig.get('title') or task_id}"
                      if resume else f"[重试:{preset}] {orig.get('title') or task_id}")[:80],
            "prompt_preview": orig.get("prompt_preview"),
            "cwd": normalize_cwd_for_target(orig.get("cwd"), target_t),
            "mode": orig.get("mode"),
            "allowed_write_paths": orig.get("allowed_write_paths"),
            "template": orig.get("template"),
            "attempt": _as_int(orig.get("attempt")) + 1,
            "preset": preset,
            "provider": hit.get("provider", "opencode-go"),
            "model": hit.get("model", "deepseek-v4.1-flash"),
            "effort": hit.get("effort", "high"),
            "status": "queued",
            "current_step": new_step or f"已在看板创建升档重试记录（{preset}），请在宿主端重派或等待拉起",
            "created_at": ts,
            "updated_at": ts,
        }
        # prompt 本体只走 _create_task 的 payload（FIELDS 里没有 prompt 全文字段，
        # 续跑指令通过 prompt_preview 与 current_step 传递，避免改动表结构）。
        if new_prompt:
            new_data["prompt_preview"] = new_prompt[:1600]
        return self._create_task(new_data)

    def _update_catalog(self, data):
        catalog = kv_get("catalog")
        if not isinstance(catalog, dict) or not isinstance(catalog.get("targets"), dict):
            catalog = json.loads(json.dumps(DEFAULT_CATALOG))
        targets = catalog["targets"]
        ts = now()
        if "target" in data:
            target = str(data.get("target") or "").strip()
            if target not in ("pc_dsh", "ibx_dsh"):
                return self._err(400, "invalid target")
            models = data.get("models")
            if not isinstance(models, list):
                return self._err(400, "models must be a list")
            entry = dict(targets.get(target) or {})
            entry["reported_at"] = ts
            entry["models"] = models
            targets[target] = entry
        elif "targets" in data:
            incoming = data["targets"]
            if not isinstance(incoming, dict):
                return self._err(400, "targets must be an object")
            for target, entry in incoming.items():
                if target not in ("pc_dsh", "ibx_dsh") or not isinstance(entry, dict):
                    return self._err(400, "invalid target entry")
                item = dict(entry)
                item["reported_at"] = ts
                if not isinstance(item.get("models"), list):
                    item["models"] = []
                targets[target] = item
        else:
            return self._err(400, "target or targets required")
        kv_set("catalog", catalog)
        return self._send(200, {"ok": True, "catalog": catalog})


INDEX_HTML = r"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Fhaz Tasks</title>
<script defer src="/_login_assets/status-pill.js" data-portal="tasks"></script>
<style>
  :root{
    --bg:#070a12; --fg:#e8ecf6; --muted:#8b97b0; --line:rgba(255,255,255,.10);
    --glass:rgba(255,255,255,.055); --glass2:rgba(255,255,255,.09);
    --accent:#6ea8ff; --ok:#3ddc97; --warn:#ffc857; --bad:#ff6b81; --run:#58d6ff;
  }
  *{box-sizing:border-box}
  html,body{margin:0;height:100%}
  body{
    font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans SC",Roboto,Helvetica,Arial,sans-serif;
    color:var(--fg); background:var(--bg); min-height:100%;
  }
  body::before{
    content:""; position:fixed; inset:-20%; z-index:-2;
    background:
      radial-gradient(45% 45% at 18% 12%, rgba(88,120,255,.30), transparent 60%),
      radial-gradient(40% 40% at 82% 8%, rgba(0,220,190,.18), transparent 60%),
      radial-gradient(55% 55% at 70% 90%, rgba(160,80,255,.20), transparent 65%),
      linear-gradient(160deg,#070a12,#0a0f1c 55%,#06080f);
    filter:saturate(1.1);
  }
  body::after{
    content:""; position:fixed; inset:0; z-index:-1; pointer-events:none;
    background-image:radial-gradient(rgba(255,255,255,.045) 1px, transparent 1px);
    background-size:3px 3px; opacity:.55;
  }
  .wrap{max-width:1080px;margin:0 auto;padding:26px 18px 64px}
  header.top{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-bottom:18px}
  h1{font-size:20px;margin:0;letter-spacing:.2px;font-weight:650}
  h1 span{color:var(--muted);font-weight:500;font-size:13px;margin-left:8px}
  .pill{
    padding:5px 11px;border-radius:999px;font-size:12px;color:var(--muted);
    border:1px solid var(--line);background:var(--glass);backdrop-filter:blur(10px)
  }
  nav.links{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 20px}
  nav.links a{
    text-decoration:none;color:var(--fg);font-size:12.5px;padding:6px 12px;border-radius:10px;
    border:1px solid var(--line);background:var(--glass);backdrop-filter:blur(10px);
    transition:.18s transform,.18s background
  }
  nav.links a:hover{background:var(--glass2);transform:translateY(-1px)}
  .panel{
    background:var(--glass);border:1px solid var(--line);border-radius:16px;
    backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);
    box-shadow:0 10px 30px rgba(0,0,0,.28)
  }
  .toolbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:12px 14px;margin-bottom:14px}
  .toolbar label{font-size:12px;color:var(--muted)}
  select,button{
    font:inherit;color:var(--fg);background:rgba(255,255,255,.06);
    border:1px solid var(--line);border-radius:10px;padding:7px 10px;outline:none
  }
  select{cursor:pointer}
  button{cursor:pointer;transition:.16s background,.16s border-color}
  button:hover{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.22)}
  .spacer{flex:1}
  .dot{width:8px;height:8px;border-radius:50%;display:inline-block;background:var(--muted);flex:0 0 auto}
  .s-running,.s-queued,.s-starting{background:var(--run)}
  .s-completed,.s-success,.s-succeeded,.s-done{background:var(--ok)}
  .s-failed,.s-error,.s-timeout{background:var(--bad)}
  .s-aborted,.s-cancelled,.s-canceled{background:var(--warn)}
  .s-partial_completed{background:#b45309;box-shadow:0 0 0 1px #b45309 inset}
  .live{display:flex;align-items:center;gap:7px;font-size:12px;color:var(--muted)}
  .live .dot{background:var(--ok);animation:pulse 2s infinite}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}
  .card{padding:13px 15px;margin-bottom:10px;cursor:pointer;transition:.16s border-color,.16s background}
  .card:hover{border-color:rgba(255,255,255,.22);background:rgba(255,255,255,.075)}
  .row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .title{font-weight:600;font-size:14px;max-width:100%;overflow-wrap:anywhere}
  .badge{
    font-size:11px;padding:2px 8px;border-radius:7px;color:var(--muted);
    border:1px solid var(--line);background:rgba(255,255,255,.04);white-space:nowrap
  }
  .muted{color:var(--muted);font-size:12px}
  .meta{margin-top:6px;font-size:12px;color:var(--muted);overflow-wrap:anywhere}
  .btn-abort{font-size:12px;padding:5px 10px;border-color:rgba(255,107,129,.35);color:#ffb3bf}
  .btn-abort:hover{background:rgba(255,107,129,.14)}
  .detail{display:none;margin-top:11px;padding-top:11px;border-top:1px dashed var(--line)}
  .card.open .detail{display:block}
  .kv{display:grid;grid-template-columns:110px 1fr;gap:4px 10px;font-size:12.5px;margin-bottom:10px}
  .kv dt{color:var(--muted)}
  .kv dd{margin:0;overflow-wrap:anywhere}
  pre.box{
    margin:0 0 10px;padding:10px 12px;border-radius:10px;background:rgba(0,0,0,.30);
    border:1px solid var(--line);font-size:12px;line-height:1.5;white-space:pre-wrap;
    word-break:break-word;max-height:320px;overflow:auto
  }
  .sec-label{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:0 0 5px}
  ol.timeline{list-style:none;margin:0 0 10px;padding:0 0 0 14px;border-left:1px solid var(--line)}
  ol.timeline li{position:relative;padding:0 0 9px 12px;font-size:12.5px;color:var(--fg)}
  ol.timeline li::before{
    content:"";position:absolute;left:-19px;top:5px;width:7px;height:7px;border-radius:50%;
    background:var(--accent);box-shadow:0 0 0 3px rgba(110,168,255,.15)
  }
  ol.timeline li .t{color:var(--muted);font-size:11px;margin-right:6px}
  .empty{padding:44px 16px;text-align:center;color:var(--muted)}
  .err{color:var(--bad)}
  @media(max-width:560px){.kv{grid-template-columns:1fr}.kv dt{margin-top:6px}}
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <h1>Fhaz Tasks <span>任务看板</span></h1>
    <span class="pill" id="counter">—</span>
    <span class="spacer"></span>
    <span class="live"><span class="dot"></span><span id="refreshNote">5s 自动刷新</span></span>
  </header>

  <nav class="links" id="links"></nav>

  <div class="panel toolbar">
    <label for="fTarget">目标</label>
    <select id="fTarget">
      <option value="all">全部</option>
      <option value="pc_dsh">pc_dsh</option>
      <option value="ibx_dsh">ibx_dsh</option>
    </select>
    <label for="fStatus">状态</label>
    <select id="fStatus">
      <option value="all">全部</option>
      <option value="queued">queued</option>
      <option value="running">running</option>
      <option value="completed">completed</option>
      <option value="failed">failed</option>
      <option value="aborted">aborted</option>
    </select>
    <span class="spacer"></span>
    <button id="btnRefresh" type="button">立即刷新</button>
  </div>

  <div id="list"></div>
</div>

<script>
(function () {
  "use strict";
  var API = "/ui-api/tasks";
  var TERMINAL = ["completed","complete","failed","failure","aborted","canceled","cancelled","error","timeout","success","succeeded","done","killed","partial_completed"];
  var open = Object.create(null);
  var tasks = [];
  var timer = null;

  function $(id) { return document.getElementById(id); }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function isTerminal(s) {
    return TERMINAL.indexOf(String(s || "").toLowerCase()) >= 0;
  }

  function fmtTime(v) {
    if (!v) return "—";
    var d = new Date(v);
    if (isNaN(d.getTime())) return String(v);
    var p = function (n) { return n < 10 ? "0" + n : "" + n; };
    return (d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  function evText(e) {
    if (e == null) return "";
    if (typeof e === "string") return e;
    if (typeof e !== "object") return String(e);
    return e.text || e.message || e.msg || e.event || e.step || JSON.stringify(e);
  }
  function evTs(e) {
    if (e && typeof e === "object") return e.ts || e.time || e.at || e.timestamp || "";
    return "";
  }

  function buildLinks() {
    var host = location.hostname || "";
    var parts = host.split(".");
    var nav = $("links");
    if (parts.length < 3 || /^\d+$/.test(parts[0])) { nav.hidden = true; return; }
    var base = parts.slice(1).join(".");
    var defs = [
      ["agy", "agy."], ["pc", "pc."], ["dsh", "dsh."], ["vnc", "vnc."], ["files", "files."]
    ];
    nav.innerHTML = defs.map(function (d) {
      return '<a href="https://' + esc(d[0] + "." + base) + '/" target="_blank" rel="noopener">' + esc(d[1]) + '</a>';
    }).join("");
  }

  function render() {
    var host = $("list");
    if (!tasks.length) {
      host.innerHTML = '<div class="panel empty">暂无任务</div>';
      $("counter").textContent = "0 个任务";
      return;
    }
    $("counter").textContent = tasks.length + " 个任务";
    host.innerHTML = tasks.map(function (t) {
      var id = t.task_id;
      var isOpen = !!open[id];
      var status = t.status || "unknown";
      var events = Array.isArray(t.recent_events) ? t.recent_events : [];
      var timeline = events.length
        ? '<ol class="timeline">' + events.map(function (e) {
            var ts = evTs(e);
            return '<li>' + (ts ? '<span class="t">' + esc(fmtTime(ts)) + '</span>' : '') + esc(evText(e)) + '</li>';
          }).join("") + '</ol>'
        : '<p class="muted">暂无事件</p>';

      var detail = '<div class="detail">' +
        '<dl class="kv">' +
          '<dt>task_id</dt><dd>' + esc(id) + '</dd>' +
          '<dt>caller</dt><dd>' + esc(t.caller || "—") + '</dd>' +
          '<dt>cwd</dt><dd>' + esc(t.cwd || "—") + '</dd>' +
          '<dt>provider / model</dt><dd>' + esc(t.provider || "—") + ' / ' + esc(t.model || "—") + '</dd>' +
          '<dt>effort</dt><dd>' + esc(t.effort || "—") + '</dd>' +
          '<dt>workspace_sync</dt><dd>' + esc(t.workspace_sync || "—") + '</dd>' +
          '<dt>created / updated</dt><dd>' + esc(fmtTime(t.created_at)) + ' → ' + esc(fmtTime(t.updated_at)) + '</dd>' +
          '<dt>finished_at</dt><dd>' + esc(fmtTime(t.finished_at)) + '</dd>' +
          '<dt>abort_requested</dt><dd>' + (t.abort_requested ? "是" : "否") + '</dd>' +
        '</dl>' +
        (t.prompt_preview ? '<p class="sec-label">Prompt</p><pre class="box">' + esc(t.prompt_preview) + '</pre>' : '') +
        '<p class="sec-label">进度时间线</p>' + timeline +
        (t.result_text ? '<p class="sec-label">结果</p><pre class="box">' + esc(t.result_text) + '</pre>' : '') +
        (t.error_text ? '<p class="sec-label">错误</p><pre class="box err">' + esc(t.error_text) + '</pre>' : '') +
        '</div>';

      var abortBtn = isTerminal(status) ? "" :
        '<button class="btn-abort" type="button" data-abort="' + esc(id) + '">中止任务</button>';

      return '<div class="panel card' + (isOpen ? " open" : "") + '" data-id="' + esc(id) + '">' +
        '<div class="row">' +
          '<span class="dot s-' + esc(status) + '"></span>' +
          '<span class="title">' + esc(t.title || id) + '</span>' +
          '<span class="badge">' + esc(t.target || "—") + '</span>' +
          '<span class="badge">' + esc(status) + '</span>' +
          (t.model ? '<span class="badge">' + esc(t.model) + '</span>' : '') +
          '<span class="spacer"></span>' +
          '<span class="muted">' + esc(fmtTime(t.updated_at)) + '</span>' +
          abortBtn +
        '</div>' +
        '<div class="meta">' + esc(t.current_step || "—") + ' · 工具 ' + (t.tool_count || 0) + ' 次' +
          (t.caller ? ' · ' + esc(t.caller) : '') + '</div>' +
        detail +
      '</div>';
    }).join("");
  }

  function load() {
    var q = "?limit=200";
    var tg = $("fTarget").value;
    var st = $("fStatus").value;
    if (tg && tg !== "all") q += "&target=" + encodeURIComponent(tg);
    if (st && st !== "all") q += "&status=" + encodeURIComponent(st);
    return fetch(API + q, { credentials: "same-origin", headers: { "Accept": "application/json" } })
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (data) {
        tasks = (data && data.tasks) || [];
        $("refreshNote").textContent = "已更新 " + new Date().toLocaleTimeString();
        render();
      })
      .catch(function (e) {
        $("refreshNote").textContent = "刷新失败: " + e.message;
      });
  }

  function abortTask(id) {
    fetch(API + "/" + encodeURIComponent(id) + "/abort", {
      method: "POST", credentials: "same-origin", headers: { "Accept": "application/json" }
    }).then(function () { return load(); });
  }

  $("list").addEventListener("click", function (ev) {
    var btn = ev.target.closest("[data-abort]");
    if (btn) {
      ev.stopPropagation();
      var id = btn.getAttribute("data-abort");
      if (window.confirm("确认中止任务 " + id + " ？")) abortTask(id);
      return;
    }
    var card = ev.target.closest(".card");
    if (!card) return;
    var tid = card.getAttribute("data-id");
    open[tid] = !open[tid];
    card.classList.toggle("open", !!open[tid]);
  });

  $("fTarget").addEventListener("change", load);
  $("fStatus").addEventListener("change", load);
  $("btnRefresh").addEventListener("click", load);

  document.addEventListener("visibilitychange", function () {
    if (document.hidden) { if (timer) { clearInterval(timer); timer = null; } }
    else { if (!timer) timer = setInterval(load, 5000); load(); }
  });

  buildLinks();
  load();
  timer = setInterval(load, 5000);
})();
</script>
</body>
</html>
"""


def main():
    httpd = ReusableThreadingHTTPServer((HOST, PORT), Handler)
    httpd.daemon_threads = True
    threading.Thread(target=_watchdog_loop, name="fhaz-watchdog", daemon=True).start()
    print("fhaz-tasks listening on %s:%d (watchdog on)" % (HOST, PORT), flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
