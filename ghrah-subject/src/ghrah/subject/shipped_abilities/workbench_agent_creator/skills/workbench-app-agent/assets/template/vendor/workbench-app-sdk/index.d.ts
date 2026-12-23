export type AppProtocol = "ghrah.workbench-app/1";

export interface TurnEvent {
  /** 动作名，例如 `requirement.saved`。 */
  name?: string;
  /** 交给 Agent 的用户可见说明；独立模式下作为消息正文。 */
  reason?: string;
  /** 可选正文（独立模式优先使用）。 */
  message?: string;
  payload?: unknown;
}

/** 宿主转来的应用路由：Agent 回复里的 `ghrah-app-route:` 链接被用户点击。 */
export interface AppRoute {
  /** 应用内路由，例如 `/req/REQ-1024`。 */
  route: string;
  /** 单调递增序号；同一路由重复打开时也会变。 */
  nonce: number;
}

export interface HostClient {
  mode: "host";
  protocol: AppProtocol;
  projectId: string;
  agent: {
    sendTurn(event: TurnEvent): Promise<unknown>;
    reportEvent(event: TurnEvent): Promise<unknown>;
  };
  surface: {
    openFile(path: string): Promise<unknown>;
    showApp(route?: string, state?: unknown): Promise<unknown>;
    back(): Promise<unknown>;
  };
  /** 订阅宿主路由；注册时若已有路由会立即回调一次。返回取消订阅函数。 */
  onRoute(listener: (route: AppRoute) => void): () => void;
  /** 最近一次宿主路由；没有时返回 null。 */
  currentRoute(): string | null;
  onTeardown(listener: () => void): void;
  close(): void;
}

export interface StandaloneClient {
  mode: "standalone";
  protocol: AppProtocol;
  projectId: string;
  roomId: string;
  agent: {
    sendTurn(event: TurnEvent): Promise<unknown>;
    onRoomLog(listener: (payload: unknown) => void): () => void;
  };
  surface: {
    openFile(path: string): Promise<never>;
    showApp(route?: string, state?: unknown): Promise<never>;
    back(): Promise<never>;
  };
  /** 独立模式没有宿主路由：注册即空操作，返回取消订阅函数。 */
  onRoute(listener: (route: AppRoute) => void): () => void;
  /** 独立模式恒为 null。 */
  currentRoute(): null;
  close(): Promise<void>;
}

export function connectHost(options?: {
  timeout?: number;
  initTimeout?: number;
}): Promise<HostClient>;

export function connectSubject(options: {
  endpoint: string;
  projectId: string;
  roomId: string;
  target?: string;
  timeout?: number;
}): Promise<StandaloneClient>;

export function connect(options?: {
  timeout?: number;
  initTimeout?: number;
}): Promise<HostClient | null>;

export const APP_PROTOCOL: AppProtocol;
