import assert from "node:assert/strict";
import test from "node:test";
import {
  createServerDisconnectReconnect,
  isServerTakeoverDisconnect,
  reconnectDelayMs,
} from "../src/server-disconnect-reconnect.mjs";

/** 假时钟：立刻记录回调，由测试决定何时触发，避免真实等待退避。 */
function fakeClock() {
  const scheduled = [];
  return {
    setTimeoutFn(callback, delayMs) {
      const entry = { callback, delayMs, cancelled: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimeoutFn(entry) {
      if (entry) entry.cancelled = true;
    },
    /** 触发最后一个未取消的定时器。 */
    fireLatest() {
      const entry = [...scheduled].reverse().find((item) => !item.cancelled);
      assert.ok(entry, "没有待触发的定时器");
      entry.callback();
      return entry;
    },
    scheduled,
  };
}

const silent = { warn() {}, error() {} };

test("只把服务端接管型断线判为需要接管重连", () => {
  assert.equal(isServerTakeoverDisconnect("New connection established, server disconnected this connection"), true);
  assert.equal(isServerTakeoverDisconnect("code: 1006"), false);
  assert.equal(isServerTakeoverDisconnect("getaddrinfo ENOTFOUND"), false);
  assert.equal(isServerTakeoverDisconnect(""), false);
  assert.equal(isServerTakeoverDisconnect(undefined), false);
});

test("退避按指数增长并夹在上限内", () => {
  const args = { baseDelayMs: 3_000, maxDelayMs: 60_000 };
  assert.equal(reconnectDelayMs({ attempt: 1, ...args }), 3_000);
  assert.equal(reconnectDelayMs({ attempt: 2, ...args }), 6_000);
  assert.equal(reconnectDelayMs({ attempt: 3, ...args }), 12_000);
  assert.equal(reconnectDelayMs({ attempt: 10, ...args }), 60_000, "必须夹在上限");
});

test("普通断线不触发接管重连，避免与 SDK 自带重试双重拨号", () => {
  const clock = fakeClock();
  let connects = 0;
  const reconnector = createServerDisconnectReconnect({
    connect: () => { connects += 1; },
    baseDelayMs: 3_000,
    maxDelayMs: 60_000,
    logger: silent,
    ...clock,
  });
  assert.equal(reconnector.handleDisconnect("code: 1006"), undefined);
  assert.equal(clock.scheduled.length, 0);
  assert.equal(connects, 0);
});

test("服务端踢线后按退避重新订阅", () => {
  const clock = fakeClock();
  let connects = 0;
  const reconnector = createServerDisconnectReconnect({
    connect: () => { connects += 1; },
    baseDelayMs: 3_000,
    maxDelayMs: 60_000,
    logger: silent,
    ...clock,
  });
  const delay = reconnector.handleDisconnect("New connection established, server disconnected this connection");
  assert.equal(delay, 3_000);
  assert.equal(connects, 0, "必须等到退避到期才重连");
  clock.fireLatest();
  assert.equal(connects, 1);
});

test("认证成功后重置退避阶梯", () => {
  const clock = fakeClock();
  const reconnector = createServerDisconnectReconnect({
    connect() {},
    baseDelayMs: 3_000,
    maxDelayMs: 60_000,
    logger: silent,
    ...clock,
  });
  const takeover = "New connection established, server disconnected this connection";
  assert.equal(reconnector.handleDisconnect(takeover), 3_000);
  assert.equal(reconnector.handleDisconnect(takeover), 6_000);
  reconnector.handleAuthenticated();
  assert.equal(reconnector.attempt, 0);
  assert.equal(reconnector.handleDisconnect(takeover), 3_000, "恢复后应从基础延迟重新开始");
});

test("connect 抛错时继续退避重试而不是永久放弃", () => {
  const clock = fakeClock();
  let attempts = 0;
  const reconnector = createServerDisconnectReconnect({
    connect: () => { attempts += 1; throw new Error("socket 仍不可用"); },
    baseDelayMs: 3_000,
    maxDelayMs: 60_000,
    logger: silent,
    ...clock,
  });
  reconnector.handleDisconnect("New connection established, server disconnected this connection");
  clock.fireLatest();
  assert.equal(attempts, 1);
  // 失败后必须又排了一个新的定时器，否则 bridge 会永久失联。
  const pending = clock.scheduled.filter((item) => !item.cancelled);
  assert.equal(pending.length, 1);
  clock.fireLatest();
  assert.equal(attempts, 2);
});

test("stop 之后不再重连，避免关停过程中又发起订阅", () => {
  const clock = fakeClock();
  let connects = 0;
  const reconnector = createServerDisconnectReconnect({
    connect: () => { connects += 1; },
    baseDelayMs: 3_000,
    maxDelayMs: 60_000,
    logger: silent,
    ...clock,
  });
  reconnector.handleDisconnect("New connection established, server disconnected this connection");
  const entry = clock.scheduled.at(-1);
  reconnector.stop();
  assert.equal(entry.cancelled, true, "在途定时器必须被取消");
  // 即使定时器已经被触发过一次也不应重连。
  entry.callback();
  assert.equal(connects, 0);
  assert.equal(reconnector.handleDisconnect("New connection established, server disconnected this connection"), undefined);
});
