/**
 * 可取消等待：批次动作（drag/touch/swipe）里的 wait 与步间延迟共用。
 *
 * 取消语义与其它 Ops 一致：已取消的请求立即抛错，不再继续发输入事件。
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) return Promise.reject(new Error("command canceled"));
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("command canceled"));
      return;
    }
    let timer: NodeJS.Timeout;
    const cleanup = (): void => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(new Error("command canceled"));
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** 批次入口的第一道检查：已取消则不再发任何输入事件。 */
export function assertNotCanceled(signal: AbortSignal | undefined, prefix: string): void {
  if (signal?.aborted) throw new Error(`${prefix}: command canceled`);
}
