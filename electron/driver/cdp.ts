import type { WebContents } from "electron";
import type { StringMap } from "../shared/types.js";

type ElectronDebugger = WebContents["debugger"];

interface PendingCommand {
  method: string;
  startedAt: number;
  reject: (error: Error) => void;
}

export interface CommandOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** 命令默认超时；与 Ops 的默认值保持独立契约。 */
export const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;

/**
 * CDP 命令总线：所有引擎调用都经这里，统一带超时与取消。
 *
 * 取消是逻辑取消：向调用方立即返回错误，底层命令可能仍会完成；因此所有输入类
 * 命令必须由上层 `finally` 清理，避免残留按键/鼠标状态。
 */
export class CommandBus {
  private readonly pending = new Map<number, PendingCommand>();
  private readonly messageHandlers = new Set<(method: string, params: unknown) => void>();
  private attached = false;
  private listenersBound = false;
  private nextId = 1;
  private readonly onDebuggerMessage = (_event: unknown, method: string, params: unknown): void => {
    for (const handler of this.messageHandlers) {
      try {
        handler(method, params);
      } catch {
        // 事件订阅者异常不得影响调试器通道。
      }
    }
  };
  private readonly onDebuggerDetach = (): void => {
    this.attached = false;
    for (const item of this.pending.values()) {
      item.reject(new Error(`CDP detached while waiting for ${item.method}`));
    }
    this.pending.clear();
  };

  constructor(
    private readonly debuggerRef: ElectronDebugger,
    private readonly defaultTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ) {}

  /**
   * 附加调试器并监听消息/断开。重复附加幂等。
   *
   * 若调试器已被外部占用（典型是用户打开了 DevTools），不再静默假装成功，
   * 而是抛明确错误；否则后续 CDP 命令会全部失败且状态显示为就绪。
   */
  attach(): void {
    if (this.attached && this.debuggerRef.isAttached()) return;
    if (!this.attached && this.debuggerRef.isAttached()) {
      throw new Error("DevTools 已占用调试器：请先关闭开发者工具再重试");
    }
    this.debuggerRef.attach("1.3");
    this.attached = true;
    this.bindListeners();
  }

  /** message/detach 监听只注册一次，重复 attach 不得重复挂。 */
  private bindListeners(): void {
    if (this.listenersBound) return;
    this.debuggerRef.on("message", this.onDebuggerMessage);
    this.debuggerRef.on("detach", this.onDebuggerDetach);
    this.listenersBound = true;
  }

  isReady(): boolean {
    return this.attached && this.debuggerRef.isAttached();
  }

  onMessage(handler: (method: string, params: unknown) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  /** 发送一条 CDP 命令；超时/取消/断开都会 reject。 */
  send<T = unknown>(method: string, params: StringMap = {}, options: CommandOptions = {}): Promise<T> {
    if (!this.isReady()) {
      return Promise.reject(new Error("CDP is not attached"));
    }
    const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : this.defaultTimeoutMs;
    // 已取消的信号必须先于 sendCommand 返回，避免发出无法回收的命令。
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`CDP command canceled: ${method}`));
    }
    const id = this.nextId++;
    const command = this.debuggerRef.sendCommand(method, params) as Promise<T>;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | null, value?: T): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(value as T);
      };
      const timer = setTimeout(() => {
        finish(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      const onAbort = (): void => finish(new Error(`CDP command canceled: ${method}`));
      if (options.signal?.aborted) {
        finish(new Error(`CDP command canceled: ${method}`));
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { method, startedAt: Date.now(), reject: (error) => finish(error) });
      command.then(
        (value) => finish(null, value),
        (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
      );
    });
  }

  /** 断开调试器并清理监听；用于会话关闭/实例退出。 */
  detach(): void {
    this.debuggerRef.removeListener("message", this.onDebuggerMessage);
    this.debuggerRef.removeListener("detach", this.onDebuggerDetach);
    this.listenersBound = false;
    // 在途请求必须显式 reject，不能只清表让调用方一直等到超时。
    for (const item of [...this.pending.values()]) {
      item.reject(new Error(`CDP detached while waiting for ${item.method}`));
    }
    this.pending.clear();
    this.messageHandlers.clear();
    if (this.debuggerRef.isAttached()) {
      try {
        this.debuggerRef.detach();
      } catch {
        // 已断开或与 DevTools 竞争时忽略；状态以 isAttached 为准。
      }
    }
    this.attached = false;
  }
}
