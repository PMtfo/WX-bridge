#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Sun-main WebSocket daemon

常驻进程，承担三件事：
  1. 与企业微信建立 WebSocket 长连接（wss://openws.work.weixin.qq.com）
  2. 启动后用 BOT_ID + SECRET 发 aibot_subscribe 完成身份校验
  3. 暴露本地 HTTP API（默认 127.0.0.1:9876）：
        POST /notify  {channel, task, original_time, status, summary[], todos[], mentions[]}
        GET  /health
        GET  /chat_id
     收到 /notify 后通过 aibot_send_msg 推送到群聊。

  4. 监听 aibot_msg_callback：
        - 解析 @Sun-main 的文本，自动回执（同样走 aibot_send_msg）
        - 自动把 chat_id 写入 state/chat_id_cache.json，供 CLI 启动前自检

退出码：
  0  = 正常收到 SIGTERM/SIGINT
  2  = 凭证缺失
  3  = 启动失败

日志写到 ~/.config/sun-agenthub/logs/sun-main-daemon.{out,err}
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import http.server
import json
import os
import queue
import re
import signal
import socketserver
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    import websockets
    from websockets.asyncio.client import connect as ws_connect
except ImportError:
    print("[sun-main-daemon] 缺少 websockets 库，请先 pip install websockets", file=sys.stderr)
    sys.exit(2)

ROOT = Path(os.environ.get("SUN_AGENTHUB_HOME") or Path.home() / ".config" / "sun-agenthub")
STATE_DIR = ROOT / "state"
LOG_DIR = ROOT / "logs"
STATE_DIR.mkdir(parents=True, exist_ok=True)
LOG_DIR.mkdir(parents=True, exist_ok=True)

WEBHOOK_ENV = ROOT / "wecom.env"
CHAT_ID_CACHE = STATE_DIR / "chat_id_cache.json"
DAEMON_STATUS = STATE_DIR / "daemon_status.json"

WS_URL = "wss://openws.work.weixin.qq.com"
PING_INTERVAL = 25  # 文档要求 <= 30s
RECONNECT_BACKOFF = (1, 3, 5, 10, 20)


def _load_env_file(path: Path) -> dict[str, str]:
    """极简 .env 解析：KEY='value' / KEY="value" / KEY=value，不支持转义。"""
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in ("'", '"'):
            v = v[1:-1]
        out[k] = v
    return out


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def log(msg: str, level: str = "info") -> None:
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"{ts} [{level.upper()}] {msg}"
    print(line, flush=True)


def write_status(extra: dict[str, Any] | None = None) -> None:
    status = {
        "ts": _now(),
        "pid": os.getpid(),
        "chat_id": get_cached_chat_id(),
        "bot_id": get_bot_id(),
        "connected": bool(global_state.get("connected")),
        "ws_subscribed": bool(global_state.get("subscribed")),
        "last_msg_at": global_state.get("last_msg_at"),
    }
    if extra:
        status.update(extra)
    DAEMON_STATUS.write_text(json.dumps(status, ensure_ascii=False, indent=2), encoding="utf-8")


def get_cached_chat_id() -> str | None:
    if not CHAT_ID_CACHE.exists():
        return None
    try:
        d = json.loads(CHAT_ID_CACHE.read_text(encoding="utf-8"))
        return d.get("chat_id")
    except Exception:  # noqa: BLE001
        return None


def set_cached_chat_id(chat_id: str) -> None:
    CHAT_ID_CACHE.write_text(
        json.dumps({"chat_id": chat_id, "ts": _now()}, ensure_ascii=False),
        encoding="utf-8",
    )


def get_bot_id() -> str | None:
    return os.environ.get("WECOM_BOT_ID") or _load_env_file(WEBHOOK_ENV).get("WECOM_BOT_ID")


def get_bot_secret() -> str | None:
    return (
        os.environ.get("WECOM_BOT_SECRET")
        or _load_env_file(WEBHOOK_ENV).get("WECOM_BOT_SECRET")
    )


# ────────────────────────────────────────────────────────────
# 状态
# ────────────────────────────────────────────────────────────

global_state: dict[str, Any] = {
    "ws": None,
    "connected": False,
    "subscribed": False,
    "last_msg_at": None,
    "outbox": asyncio.Queue() if False else queue.Queue(),  # 跨线程任务队列
    "loop": None,
    "stop_event": None,
}

# 启动时填充 loop（在 main() 里）
_loop: asyncio.AbstractEventLoop | None = None
_stop_event: asyncio.Event | None = None

# HTTP API 请求队列：HTTP 线程 → WS 协程
send_queue: queue.Queue = queue.Queue(maxsize=256)

# ────────────────────────────────────────────────────────────
# WebSocket 协议
# ────────────────────────────────────────────────────────────


def build_subscribe(bot_id: str, secret: str) -> str:
    return json.dumps(
        {
            "cmd": "aibot_subscribe",
            "headers": {"req_id": f"sub-{uuid.uuid4().hex[:12]}"},
            "body": {"bot_id": bot_id, "secret": secret},
        },
        ensure_ascii=False,
    )


def build_send_msg(chat_id: str, markdown_content: str, req_id: str | None = None) -> str:
    return json.dumps(
        {
            "cmd": "aibot_send_msg",
            "headers": {"req_id": req_id or f"send-{uuid.uuid4().hex[:12]}"},
            "body": {
                "chatid": chat_id,
                "chat_type": 2,  # 2=群聊
                "msgtype": "markdown",
                "markdown": {"content": markdown_content},
            },
        },
        ensure_ascii=False,
    )


def build_ping() -> str:
    return json.dumps({"cmd": "ping", "headers": {"req_id": f"ping-{uuid.uuid4().hex[:8]}"}}, ensure_ascii=False)


def parse_response(raw: str) -> dict[str, Any] | None:
    try:
        return json.loads(raw)
    except Exception:  # noqa: BLE001
        return None


def make_markdown_bubble(payload: dict[str, Any]) -> str:
    """与 sun-agenthub-notify 的 build_message 同形态，但只生成 markdown 内容。

    气泡形态 v5（2026-09-08）：
    - 完全不依赖 `<at>`、`<font>`、`**bold**`、box-drawing 横线
      （智能机器人 markdown 类型都不识别，会原样输出或乱换行）
    - 用空格 + 括号做最朴素的层级
    - mention 是字面 `@sun-main`（不会真触发 bot 响应）
    """
    channel = payload.get("channel", "?")
    status = payload.get("status", "partial-success")
    original_time = payload.get("original_time") or payload.get("task_time") or ""
    task = payload.get("task", "")
    summary = payload.get("summary") or []
    todos = payload.get("todos") or []
    mentions = payload.get("mentions") or []
    fp = payload.get("fingerprint", "") or ""

    icon = {
        "success": "🟢",
        "partial-success": "🟡",
        "failure": "🔴",
        "partial-failure": "🟠",
    }.get(status, "🟡")
    cn = {
        "success": "成功",
        "partial-success": "部分成功",
        "failure": "失败",
        "partial-failure": "部分失败",
    }.get(status, "部分成功")

    lines: list[str] = []
    head = f"{icon} {cn} [{channel}]"
    if mentions:
        head += " " + " ".join(f"@{m}" for m in mentions if (m or "").strip())
    lines.append(head)

    if original_time:
        lines.append(f"时间：{original_time}")
    if task:
        lines.append(f"任务：{task}")
    if summary:
        lines.append("")
        lines.append("任务摘要")
        for s in summary:
            s = (s or "").strip()
            if s:
                lines.append(f"- {s}")
    if todos:
        lines.append("")
        lines.append("后续 todo")
        for t in todos:
            t = (t or "").strip()
            if t:
                lines.append(f"- {t}")

    # 底部 footer：用 () 包裹
    short_time = original_time[5:16] if len(original_time) >= 16 else ""
    fp_short = fp[:8] if fp else "00000000"
    lines.append("")
    lines.append(f"({channel} {short_time} fp={fp_short})")
    return "\n".join(lines)


# ────────────────────────────────────────────────────────────
# WebSocket 主循环
# ────────────────────────────────────────────────────────────


async def ws_run(bot_id: str, secret: str) -> None:
    backoff = iter(RECONNECT_BACKOFF)
    while not _stop_event.is_set():
        try:
            log(f"连接 {WS_URL} …")
            async with ws_connect(
                WS_URL,
                proxy=None,  # 企微 wss 国内直连；系统 Clash 代理会触发 socks 探测（缺 python-socks）
                ping_interval=None,  # 我们手写
                ping_timeout=None,
                close_timeout=5,
                max_size=2**20,
            ) as ws:
                global_state["ws"] = ws
                global_state["connected"] = True
                backoff = iter(RECONNECT_BACKOFF)
                write_status()

                # 订阅
                await ws.send(build_subscribe(bot_id, secret))
                log("已发送 aibot_subscribe，等待确认…")
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=10)
                except asyncio.TimeoutError:
                    log("订阅超时未收到响应，10s 后重连", "warn")
                    continue
                resp = parse_response(raw) or {}
                if resp.get("errcode") not in (0, None):
                    log(f"订阅失败: {resp}", "error")
                    await asyncio.sleep(5)
                    continue
                global_state["subscribed"] = True
                write_status({"last_subscribe_resp": resp})
                log("✅ aibot_subscribe 成功，开始监听消息")

                # 三条连接任务中任意一条因断线退出时，不能继续 await 其余任务。
                # 尤其 _sender 可能正阻塞于队列读取；若用 gather()，主循环会卡住，
                # finally 无法清理状态，也永远无法重新订阅。
                connection_tasks = [
                    asyncio.create_task(_pinger(ws), name="wecom-pinger"),
                    asyncio.create_task(_receiver(ws), name="wecom-receiver"),
                    asyncio.create_task(_sender(ws), name="wecom-sender"),
                ]
                done, pending = await asyncio.wait(
                    connection_tasks,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                # 回收被取消任务，避免 dangling task / warning。取消是预期的断线
                # 收敛路径，必须作为结果回收而不能向上传播 CancelledError。
                results = await asyncio.gather(*connection_tasks, return_exceptions=True)
                for task, result in zip(connection_tasks, results):
                    if isinstance(result, BaseException) and not isinstance(result, asyncio.CancelledError):
                        log(f"WS 任务异常 {task.get_name()}: {result!r}", "warn")
                finished = ", ".join(task.get_name() for task in done)
                log(f"WS 连接任务已退出（{finished}），准备重连", "warn")

        except websockets.ConnectionClosed as e:
            log(f"连接断开：{e}，准备重连", "warn")
        except Exception as e:  # noqa: BLE001
            log(f"WS 异常：{e!r}，准备重连", "error")
        finally:
            global_state["ws"] = None
            global_state["connected"] = False
            global_state["subscribed"] = False
            write_status()
        try:
            wait = next(backoff)
        except StopIteration:
            wait = 30
        await asyncio.sleep(wait)


async def _pinger(ws) -> None:
    while not _stop_event.is_set():
        try:
            await asyncio.sleep(PING_INTERVAL)
            await ws.send(build_ping())
        except Exception as e:  # noqa: BLE001
            log(f"ping 失败：{e!r}", "warn")
            return


async def _receiver(ws) -> None:
    while not _stop_event.is_set():
        try:
            raw = await ws.recv()
        except websockets.ConnectionClosed:
            return
        except Exception as e:  # noqa: BLE001
            log(f"recv 异常：{e!r}", "warn")
            return
        msg = parse_response(raw)
        if not msg:
            continue
        cmd = msg.get("cmd")
        if cmd == "pong":
            continue
        if cmd == "aibot_msg_callback":
            await _handle_msg_callback(msg)
            continue
        if cmd == "aibot_event_callback":
            # 入会话事件，备用
            log(f"event_callback: {msg.get('body', {}).get('eventtype')}", "debug")
            continue
        # 其它命令：仅 debug
        log(f"未处理命令 {cmd}: {msg}", "debug")


async def _handle_msg_callback(msg: dict[str, Any]) -> None:
    body = msg.get("body") or {}
    chat_id = body.get("chatid") or ""
    chat_type = body.get("chattype") or ""
    text = ((body.get("text") or {}).get("content") or "").strip()
    if not text:
        return
    if chat_id:
        set_cached_chat_id(chat_id)
    log(f"收到消息 [{chat_type}/{chat_id}]: {text[:120]}")
    # 自动回执条件：文本里包含 @Sun-main 或 sun-main（不区分大小写）
    if "sun-main" not in text.lower():
        return
    chat_id = chat_id or get_cached_chat_id()
    if not chat_id:
        log("无法回执：缺 chat_id", "warn")
        return

    # 去掉 @Sun-main 前缀，便于意图识别
    raw = re.sub(r"@?sun-main[　\s]*", "", text, flags=re.I).strip() or text
    short_raw = raw[:60] + ("…" if len(raw) > 60 else "")
    intent = classify_intent(raw)
    ack = render_ack(intent=intent, raw=raw, short_raw=short_raw, chat_type=chat_type)
    log(f"ack intent={intent} → {ack[:80]!r}")

    send_queue.put_nowait(
        {
            "chat_id": chat_id,
            "content": ack,
        }
    )


def classify_intent(text: str) -> str:
    """轻量意图识别（不调 LLM，本地启发式）。"""
    t = (text or "").strip().lower()
    if not t:
        return "blank"
    # 单纯打招呼（先匹配，避免被"吗"等吞掉）
    if re.fullmatch(r"(hi|hey|hello|你好|您好|在吗|哈[喽啰]|呦|yo|sup)[!！。.,,~～ ]*", t):
        return "greeting"
    # 感谢
    if any(k in t for k in ("谢", "辛苦", "thanks", "thx", "thank")):
        return "thanks"
    # 状态通知：含 完成 / 已 / done / 成功（优先于 task，因为"已修好"是状态不是命令）
    if any(k in t for k in (
        "完成", "搞定", "已修", "已好", "成功", "失败", "阻塞",
        "done", "succeeded", "completed", "failed", "ok ", "✓", "✗", "❌",
    )):
        return "notice"
    # 命令/请求：含动作动词（注意：中文无 \b 概念，去掉 word boundary）
    action_kw = (
        "做", "改", "跑", "调", "修", "查", "运行", "执行", "删除", "重启",
        "启动", "同步", "部署", "上传", "生成", "build", "run", "do", "fix",
        "delete", "restart", "start", "deploy", "看下", "看看", "搞一下",
    )
    if any(k in t for k in action_kw):
        return "task"
    # 问句：含 ? / ？ / "怎么" / "如何" / "why" / "how" / "能不能"
    if (
        "?" in t or "？" in t
        or "怎么" in t or "如何" in t or "为什么" in t
        or "能不能" in t or "可以吗" in t
        or t.startswith(("what", "how", "why", "when", "where", "who", "can"))
    ):
        return "question"
    return "generic"


def render_ack(intent: str, raw: str, short_raw: str, chat_type: str) -> str:
    """按意图渲染不刻板的回执。

    设计要点：
    - 永远先回应用户的"动作/情绪"，再谈系统
    - 不重复"会话：group"这种 debug 信息
    - footer 用灰色小字说明来源渠道（让用户能区分 bot / 单聊）
    """
    location = "群里" if chat_type == "group" else "这里"
    location_note = (
        f"<font color=\"comment\">via {location} · {short_raw}</font>"
    )

    if intent == "greeting":
        return (
            f"👋 嗨～ {location_note}\n"
            "我是 Sun-main，本群的任务中转站。需要我同步什么吗？"
        )
    if intent == "thanks":
        return (
            f"不客气～ {location_note}\n"
            "下次直接 @ 我，不用客气。"
        )
    if intent == "question":
        return (
            f"🤔 收到你的问题 {location_note}\n"
            f"> {raw[:200]}\n"
            "这类问题我会转给 codex / hermes / workbuddy 中最合适的那个，"
            "有结论后我会回 @ 你。要催进度就再 @ 一次。"
        )
    if intent == "task":
        return (
            f"📝 已记为待办 {location_note}\n"
            f"> {raw[:200]}\n"
            "我现在去调度对应的 agent。完成后我会在群里同步，"
            "如果 10 分钟内没动静，再 @ 我催一下。"
        )
    if intent == "notice":
        return (
            f"👌 看到了 {location_note}\n"
            f"> {raw[:200]}\n"
            "我会同步给群里其他 bot。要把它正式归档成任务吗？"
        )
    if intent == "blank":
        return (
            f"📭 收到了个空消息 {location_note}\n"
            "想说什么就直接发～"
        )
    # generic
    return (
        f"📬 已收到 {location_note}\n"
        f"> {raw[:200]}\n"
        "要追问就再 @ 我。"
    )


async def _sender(ws) -> None:
    while not _stop_event.is_set():
        try:
            item = await asyncio.get_running_loop().run_in_executor(None, send_queue.get, True, 5)
        except queue.Empty:
            continue
        except Exception as e:  # noqa: BLE001
            log(f"出队异常：{e!r}", "warn")
            continue
        chat_id = item.get("chat_id")
        content = item.get("content") or ""
        if not chat_id or not content:
            continue
        try:
            await ws.send(build_send_msg(chat_id, content))
            log(f"sent → chat={chat_id} bytes={len(content)}")
        except Exception as e:  # noqa: BLE001
            log(f"发送失败：{e!r}", "error")


# ────────────────────────────────────────────────────────────
# 本地 HTTP API
# ────────────────────────────────────────────────────────────


class _HttpHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):  # noqa: A003
        # 静默默认 access log，daemon 自己的 stdout 已经够看
        return

    def _json(self, code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            return self._json(
                200,
                {
                    "ok": True,
                    "pid": os.getpid(),
                    "connected": global_state["connected"],
                    "subscribed": global_state["subscribed"],
                    "chat_id": get_cached_chat_id(),
                    "bot_id": get_bot_id(),
                    "queue_size": send_queue.qsize(),
                    "ts": _now(),
                },
            )
        if self.path == "/chat_id":
            cid = get_cached_chat_id()
            if cid:
                return self._json(200, {"chat_id": cid})
            return self._json(404, {"error": "chat_id not yet cached; @Sun-main once in the group to capture"})
        return self._json(404, {"error": "not found"})

    def do_POST(self):  # noqa: N802
        if self.path != "/notify":
            return self._json(404, {"error": "not found"})
        length = int(self.headers.get("Content-Length") or 0)
        try:
            raw = self.rfile.read(length) if length else b""
            payload = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception as e:  # noqa: BLE001
            return self._json(400, {"error": f"invalid json: {e!r}"})

        channel = (payload.get("channel") or "").strip()
        if not channel:
            return self._json(400, {"error": "channel required"})
        chat_id = (payload.get("chat_id") or "").strip() or get_cached_chat_id()
        if not chat_id:
            return self._json(
                503,
                {
                    "error": "chat_id not available; @Sun-main once in the group first",
                    "hint": "GET /chat_id to see cached value",
                },
            )

        content = make_markdown_bubble(payload)
        if not content.strip():
            return self._json(400, {"error": "empty markdown after rendering"})

        try:
            send_queue.put_nowait({"chat_id": chat_id, "content": content})
        except queue.Full:
            return self._json(503, {"error": "send queue full"})

        return self._json(
            202,
            {
                "ok": True,
                "queued": True,
                "chat_id": chat_id,
                "bytes": len(content),
            },
        )


class _ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_http_server(host: str, port: int) -> _ThreadedHTTPServer:
    server = _ThreadedHTTPServer((host, port), _HttpHandler)
    t = threading.Thread(target=server.serve_forever, name="http-api", daemon=True)
    t.start()
    log(f"HTTP API 已启动：http://{host}:{port} (/notify, /health, /chat_id)")
    return server


# ────────────────────────────────────────────────────────────
# 入口
# ────────────────────────────────────────────────────────────


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default=os.environ.get("SUN_MAIN_DAEMON_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("SUN_MAIN_DAEMON_PORT", "9876")))
    ap.add_argument("--once", action="store_true", help="前台运行（默认）")
    args = ap.parse_args()

    bot_id = get_bot_id()
    secret = get_bot_secret()
    if not bot_id or not secret:
        sys.stderr.write(
            "[sun-main-daemon] WECOM_BOT_ID / WECOM_BOT_SECRET 缺失，请在 wecom.env 或环境中设置\n"
        )
        return 2

    global _loop, _stop_event
    _loop = asyncio.new_event_loop()
    _stop_event = asyncio.Event()

    def _on_signal(*_):
        log(f"收到信号 {_}，准备关闭")
        if _stop_event is not None:
            _stop_event.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, _on_signal)

    asyncio.set_event_loop(_loop)
    server = start_http_server(args.host, args.port)
    write_status({"started_at": _now(), "host": args.host, "port": args.port})
    log(f"启动 daemon pid={os.getpid()} bot_id={bot_id[:8]}*** host={args.host}:{args.port}")

    try:
        _loop.run_until_complete(ws_run(bot_id, secret))
    finally:
        server.shutdown()
        server.server_close()
        write_status({"stopped_at": _now()})
        log("daemon 已退出")
    return 0


if __name__ == "__main__":
    sys.exit(main())