import type { LoggerLike } from "../shared/types.js";

export interface Notifier {
  /** 设置/清空通知地址；返回实际生效值。 */
  setUrl(url: string): { ok: true; url: string };
  getUrl(): string | null;
  /** 投递最小计数提示；失败只记日志，不阻塞命令成功。 */
  notify(count: number): Promise<boolean>;
}

const NOTIFY_TIMEOUT_MS = 2000;

/** 插件通知投递器：只发 `{count}`，不传大内容。 */
export function createNotifier(logger: LoggerLike): Notifier {
  let targetUrl: string | null = null;
  return {
    setUrl(url: string): { ok: true; url: string } {
      const trimmed = url.trim();
      targetUrl = trimmed || null;
      logger.info(targetUrl ? "notify url set" : "notify url cleared");
      return { ok: true, url: targetUrl ?? "" };
    },
    getUrl(): string | null {
      return targetUrl;
    },
    async notify(count: number): Promise<boolean> {
      if (!targetUrl) return false;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), NOTIFY_TIMEOUT_MS);
      try {
        const response = await fetch(targetUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ count }),
          signal: controller.signal,
        });
        return response.ok;
      } catch (error) {
        logger.warn("notify delivery failed", error);
        return false;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
