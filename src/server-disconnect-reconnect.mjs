/**
 * 服务端主动踢线后的受控重订阅。
 *
 * 企微服务端在同一机器人出现新连接时，会给旧连接发 `disconnected_event`。
 * 官方 SDK 收到后会设 `isManualClose = true` 并永久禁用自动重连，注释理由是
 * “重连也会被再次断开”。
 *
 * 那个假设只在抢占者是另一个长期连接时成立。本机真实的抢占者是 `wecom-cli`
 * 这类一次性短连接（出站群通知就走它），它退出后名额立刻释放；此时不重连
 * 会让 bridge 永久失联、静默丢弃全部入站消息 —— 进程、launchd 和端口看起来
 * 都正常，只有人工重启才恢复。
 *
 * 因此这里在 SDK 之上做一层退避重订阅，并且只接管这一种断线原因：
 * 其他断线 SDK 自己会重试，重复接管会造成双重拨号。
 */

/** SDK 在被服务端因新连接踢掉时给出的原因文本。 */
const SERVER_TAKEOVER_PATTERN = /New connection established/i;

export function isServerTakeoverDisconnect(reason) {
  return SERVER_TAKEOVER_PATTERN.test(String(reason || ""));
}

/**
 * 计算第 n 次重试的退避延迟（n 从 1 开始）。
 *
 * 指数退避并夹在上限内：基础延迟不宜太小，否则遇到真正的长期抢占者时
 * 会和对方反复互踢。
 */
export function reconnectDelayMs({ attempt, baseDelayMs, maxDelayMs }) {
  const raw = baseDelayMs * 2 ** (Math.max(1, attempt) - 1);
  return Math.min(maxDelayMs, raw);
}

/**
 * 创建重订阅控制器。
 *
 * 注入 setTimeout / clearTimeout 以便测试用假时钟，不必真的等待退避。
 */
export function createServerDisconnectReconnect({
  connect,
  baseDelayMs,
  maxDelayMs,
  logger = console,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
}) {
  let attempt = 0;
  let timer;
  let stopped = false;

  const schedule = (reason) => {
    if (stopped) return undefined;
    attempt += 1;
    const delayMs = reconnectDelayMs({ attempt, baseDelayMs, maxDelayMs });
    logger.warn?.(`服务端主动断开（${reason}），${delayMs}ms 后重新订阅：attempt=${attempt}`);
    clearTimeoutFn(timer);
    timer = setTimeoutFn(() => {
      if (stopped) return;
      try {
        // connect() 会重置 SDK 内部的 isManualClose，无需触碰其私有状态。
        connect();
      } catch (error) {
        logger.error?.("重新订阅失败", error);
        schedule("重连调用失败");
      }
    }, delayMs);
    timer?.unref?.();
    return delayMs;
  };

  return {
    /** 仅在服务端接管型断线时安排重连；返回本次延迟，未接管则返回 undefined。 */
    handleDisconnect(reason) {
      if (!isServerTakeoverDisconnect(reason)) return undefined;
      return schedule(reason);
    },
    /** 认证成功即视为恢复，重置退避阶梯。 */
    handleAuthenticated() {
      attempt = 0;
    },
    /** 进程关停：必须同时取消在途定时器，避免退出过程中又发起订阅。 */
    stop() {
      stopped = true;
      clearTimeoutFn(timer);
    },
    get attempt() {
      return attempt;
    },
  };
}
