# Sun Agenthub 通知 daemon：断线重连修复

这个子模块服务于本机的 **任务完成通知 → 企业微信智能机器人** 通路；它不改变本仓库现有的“企业微信入站消息 → Codex”主桥。

## 本次故障与根因

`SunMainBot` 的 WebSocket 会在企业微信服务端关闭连接后抛出 `ConnectionClosed`。旧实现将 `await asyncio.gather(ws_run, status_run)` 视为一个永不返回的任务组：只要 WebSocket 协程正常返回，`gather()` 就会继续等待 15 秒状态日志协程，因而不会进入外层重连循环。

表现为：进程、HTTP 状态接口和 `launchd` 仍正常，但机器人不再订阅消息；只有人工重启才会恢复。

## 修复机制

`sun-main-daemon.py` 现在使用 `asyncio.wait(..., return_when=FIRST_COMPLETED)`：

1. WebSocket 协程结束时立即取消 status 协程；
2. 回收两个任务，避免 pending task 泄漏；
3. 将异常写入 `logs/sun_main_daemon_reconnect.log`；
4. 记录 `ws_reconnect` 事件并按指数退避重新订阅；
5. status 协程先完成时也会关闭 WebSocket 任务并返回，保持任务生命周期对称。

## 依赖与本地验证

```text
python3 -m venv .venv
.venv/bin/pip install -r tools/sun-agenthub/requirements.txt
.venv/bin/python test/sun-agenthub-reconnect.test.py
```

测试完全离线：以 mock WebSocket 协程复现“连接协程正常返回但 status 协程持续运行”的旧死锁条件，并断言修复后会取消阻塞的 sibling task、退出连接上下文并清理连接状态。

## launchd 安装

`launchd/com.sun.agenthub.sun-main-daemon.plist.example` 使用两个占位符：

- `__HOME__`：当前 macOS 用户目录；
- `__PYTHON3__`：安装了 `websockets` 的 Python 绝对路径。

复制前先替换占位符，再创建 `__HOME__/.config/sun-agenthub/wecom.env`。该 env 文件含机器人凭据，必须权限 `0600`，不得提交 Git。

```text
mkdir -p __HOME__/.config/sun-agenthub/logs
cp launchd/com.sun.agenthub.sun-main-daemon.plist.example \
  __HOME__/Library/LaunchAgents/com.sun.agenthub.sun-main-daemon.plist
launchctl bootstrap gui/$(id -u) \
  __HOME__/Library/LaunchAgents/com.sun.agenthub.sun-main-daemon.plist
```

## 回滚

代码回滚只需切回修复前 commit 并重新 bootstrap 对应 plist。不要以“手工重启 daemon”替代该修复：重启只能暂时恢复订阅，不能避免下一次服务端关闭连接后再次掉线。
