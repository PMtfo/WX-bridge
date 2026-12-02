#!/Users/sunjingjun/.workbuddy/binaries/python/versions/3.13.12/bin/python3
"""回归测试：任一 WS 子任务结束后，主循环必须取消其余任务并退出连接态。"""
import asyncio
import importlib.util
from pathlib import Path

SOURCE = Path(__file__).resolve().parents[1] / "tools" / "sun-agenthub" / "sun-main-daemon.py"
spec = importlib.util.spec_from_file_location("sun_agenthub_daemon", SOURCE)
assert spec and spec.loader
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)


class FakeWebSocket:
    async def send(self, _payload):
        return None

    async def recv(self):
        return '{"errcode": 0, "errmsg": "ok"}'


class FakeConnect:
    def __init__(self):
        self.entered = False
        self.exited = False

    async def __aenter__(self):
        self.entered = True
        return FakeWebSocket()

    async def __aexit__(self, *_args):
        self.exited = True


async def main():
    connector = FakeConnect()
    mod.ws_connect = lambda *_args, **_kwargs: connector
    mod.write_status = lambda *_args, **_kwargs: None
    mod.log = lambda *_args, **_kwargs: None
    mod._stop_event = asyncio.Event()
    mod.global_state.update(ws=None, connected=False, subscribed=False)

    async def ends_connection(_ws):
        mod._stop_event.set()

    async def blocks_forever(_ws):
        await asyncio.Event().wait()

    async def fast_sleep(_seconds):
        return None

    mod._pinger = ends_connection
    mod._receiver = blocks_forever
    mod._sender = blocks_forever
    original_sleep = mod.asyncio.sleep
    mod.asyncio.sleep = fast_sleep
    try:
        await asyncio.wait_for(mod.ws_run("test-bot", "test-secret"), timeout=1)
    finally:
        mod.asyncio.sleep = original_sleep

    assert connector.entered and connector.exited, "连接上下文没有正常退出"
    assert mod.global_state["ws"] is None, "断线后残留旧 WebSocket"
    assert mod.global_state["connected"] is False, "断线后仍被错误标记为 connected"
    assert mod.global_state["subscribed"] is False, "断线后仍被错误标记为 subscribed"
    print("PASS: completed WS task cancels blocked siblings and clears connection state")


asyncio.run(main())
