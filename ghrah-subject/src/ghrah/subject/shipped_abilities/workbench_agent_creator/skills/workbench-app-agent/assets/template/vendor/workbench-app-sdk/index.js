/**
 * @ghrah/workbench-app-sdk
 *
 * 应用型 Workbench Agent 的前端 SDK。一个 Vue 项目用它做三件事：
 * 1. 在 Workbench 里运行时，通过 MessagePort 发送会话动作（聊天仍在 Workbench 聊天栏）；
 * 2. 独立打开时，直接连本机 Subject，走同一套 `agent.sendTurn` 接口；
 * 3. 接收宿主转来的应用路由（Agent 回复里的 `ghrah-app-route:` 链接被点击时）。
 *
 * 宿主模式不注入脚本，也不要求构建成单文件；项目按普通 Vite 产物发布即可。
 */

export const APP_PROTOCOL = "ghrah.workbench-app/1";

function queryParam(name) {
  try {
    return new URL(window.location.href).searchParams.get(name) ?? "";
  } catch {
    return "";
  }
}

function pendingRequest(port, pending, type, payload, timeout) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Object.assign(new Error("宿主没有在限定时间内响应。"), { code: "TIMEOUT" }));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
    try {
      port.postMessage({ type, id, ...payload });
    } catch (cause) {
      clearTimeout(timer);
      pending.delete(id);
      reject(cause);
    }
  });
}

function attachHost(port, { projectId, protocol, timeout }) {
  const pending = new Map();
  const routeListeners = new Set();
  const cleanups = [];
  let currentRoute = null;
  port.onmessage = ({ data }) => {
    if (data?.type === "host.route") {
      currentRoute = { route: String(data.route ?? ""), nonce: Number(data.nonce ?? 0) };
      for (const listener of routeListeners) {
        try {
          listener(currentRoute);
        } catch {
          /* 页面监听器异常不应打断宿主消息 */
        }
      }
      return;
    }
    if (data?.type !== "host.receipt" || typeof data.id !== "string") return;
    const request = pending.get(data.id);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(data.id);
    if (data.error) {
      request.reject(
        Object.assign(new Error(data.error.message ?? String(data.error)), {
          code: data.error.code ?? "HOST_ERROR",
        }),
      );
    } else {
      request.resolve(data.value ?? data.receipt ?? null);
    }
  };
  port.start();
  return {
    mode: "host",
    protocol,
    projectId,
    agent: {
      sendTurn(event) {
        return pendingRequest(port, pending, "agent.turn", { event }, timeout);
      },
      reportEvent(event) {
        return pendingRequest(port, pending, "agent.event", { event }, timeout);
      },
    },
    surface: {
      openFile(path) {
        return pendingRequest(port, pending, "surface.openFile", { path }, timeout);
      },
      showApp(route, state) {
        return pendingRequest(port, pending, "surface.showApp", { route, state }, timeout);
      },
      back() {
        return pendingRequest(port, pending, "surface.back", {}, timeout);
      },
    },
    onTeardown(listener) {
      if (typeof listener === "function") cleanups.push(listener);
    },
    /** 宿主转来的应用路由；注册时若已有路由会立即回调一次，避免错过首帧。 */
    onRoute(listener) {
      if (typeof listener !== "function") return () => {};
      routeListeners.add(listener);
      if (currentRoute) {
        try {
          listener(currentRoute);
        } catch {
          /* 页面监听器异常不应影响注册 */
        }
      }
      return () => routeListeners.delete(listener);
    },
    /** 最近一次宿主路由；没有时返回 null。 */
    currentRoute() {
      return currentRoute?.route ?? null;
    },
    close() {
      for (const cleanup of cleanups.splice(0)) {
        try {
          cleanup();
        } catch {
          /* 关闭清理不应影响页面 */
        }
      }
      routeListeners.clear();
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.reject(Object.assign(new Error("宿主已断开。"), { code: "DISCONNECTED" }));
      }
      pending.clear();
      port.close();
    },
  };
}

/**
 * 宿主模式：等待 Workbench 的 `ghrah:init`（带 MessagePort）。
 * 超时后抛错，不静默降级成“看起来能用”。
 */
export function connectHost({ timeout = 40000, initTimeout = 10000 } = {}) {
  const protocol = queryParam("__ghrah_protocol") || APP_PROTOCOL;
  const nonce = queryParam("__ghrah_nonce");
  const projectId = queryParam("__ghrah_project");
  if (!nonce || !projectId)
    return Promise.reject(
      Object.assign(new Error("当前不是 Workbench 宿主环境（缺少握手参数）。"), {
        code: "NOT_HOSTED",
      }),
    );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      window.removeEventListener("message", onInit);
      reject(Object.assign(new Error("宿主握手超时。"), { code: "HANDSHAKE_TIMEOUT" }));
    }, initTimeout);
    function onInit(event) {
      if (
        event.source !== window.parent ||
        event.data?.type !== "ghrah:init" ||
        event.data.protocol !== protocol ||
        event.data.nonce !== nonce ||
        !event.ports?.[0]
      )
        return;
      clearTimeout(timer);
      window.removeEventListener("message", onInit);
      resolve(attachHost(event.ports[0], { projectId, protocol, timeout }));
    }
    window.addEventListener("message", onInit);
    window.parent.postMessage({ type: "ghrah:ready", protocol, nonce }, "*");
  });
}

/**
 * 独立模式：直接连本机 Subject（与 Workbench 同一个实例、同一个房间）。
 *
 * `@ghrah/protocol` 是可选 peer 依赖，只在独立模式下动态加载；
 * 未安装时给出明确指引，不假装发送成功。
 */
export async function connectSubject({
  endpoint,
  projectId,
  roomId,
  target = "",
  timeout = 30000,
}) {
  if (!endpoint || !projectId || !roomId)
    throw Object.assign(new Error("独立模式需要 endpoint、projectId 和 roomId。"), {
      code: "INVALID_ARGUMENTS",
    });
  let protocol;
  try {
    protocol = await import("@ghrah/protocol");
  } catch {
    throw Object.assign(new Error("独立模式需要安装 @ghrah/protocol：pnpm add @ghrah/protocol"), {
      code: "PROTOCOL_MISSING",
    });
  }
  const { ServerClient, ClientType, CommandType, createCommand } = protocol;
  const client = new ServerClient(endpoint, ClientType.OBSERVER);
  await client.connect();
  const ROOM_LOG_EVENT = "room_log_appended";
  await client
    .request(createCommand(CommandType.SUBSCRIBE, { event_types: [ROOM_LOG_EVENT] }))
    .catch(() => {});
  const logListeners = new Set();
  client.on(ROOM_LOG_EVENT, (message) => {
    if (message?.payload?.room_id && message.payload.room_id !== roomId) return;
    for (const listener of logListeners) {
      try {
        listener(message.payload ?? message);
      } catch {
        /* 页面监听器异常不应打断连接 */
      }
    }
  });
  return {
    mode: "standalone",
    protocol: APP_PROTOCOL,
    projectId,
    roomId,
    agent: {
      async sendTurn(event) {
        const text = String(event?.message ?? event?.reason ?? event?.name ?? "").trim();
        if (!text)
          throw Object.assign(new Error("发送内容不能为空。"), { code: "INVALID_ARGUMENTS" });
        return client.request(
          createCommand(CommandType.ROOM_SEND, {
            room_id: roomId,
            author: "user",
            author_type: "human",
            data: {
              message: text,
              ...(target ? { targets: [target] } : {}),
              chat_action: event,
            },
          }),
          timeout,
        );
      },
      onRoomLog(listener) {
        logListeners.add(listener);
        return () => logListeners.delete(listener);
      },
    },
    surface: {
      openFile() {
        return Promise.reject(
          Object.assign(new Error("独立模式没有 Workbench 文件预览。"), { code: "UNAVAILABLE" }),
        );
      },
      showApp() {
        return Promise.reject(
          Object.assign(new Error("独立模式没有 Workbench 应用导航。"), { code: "UNAVAILABLE" }),
        );
      },
      back() {
        return Promise.reject(
          Object.assign(new Error("独立模式没有 Workbench 返回栈。"), { code: "UNAVAILABLE" }),
        );
      },
    },
    /** 独立模式没有宿主路由：注册即空操作，便于同一份页面代码复用。 */
    onRoute() {
      return () => {};
    },
    currentRoute() {
      return null;
    },
    async close() {
      await client.disconnect();
    },
  };
}

/**
 * 推荐入口：在 Workbench 里用宿主模式，独立打开时返回 null 由应用自行决定
 * （通常是 `connectSubject` 并让用户选择 Subject 地址与任务）。
 */
export async function connect(options = {}) {
  try {
    return await connectHost(options);
  } catch (error) {
    if (error?.code === "NOT_HOSTED") return null;
    throw error;
  }
}
