import type { NativeTheme } from "electron";
import {
  normalizeThemeMode,
  resolveThemeMode,
  type ResolvedTheme,
  type ThemeMode,
  type ThemeSource,
} from "../shared/theme.js";

/**
 * 主进程主题状态：保存当前模式与解析后的实际主题（dark/light）。
 *
 * `auto` 模式下监听 `nativeTheme.updated` 跟随系统；解析结果变化时通知订阅者
 * （窗口背景、全部存量 guest 背景据此同步）。
 */
export class ThemeController implements ThemeSource {
  private modeValue: ThemeMode = "auto";
  private resolved: ResolvedTheme;
  private readonly listeners = new Set<(theme: ResolvedTheme) => void>();
  private readonly handleNativeUpdated = (): void => {
    if (this.modeValue !== "auto") return;
    this.recompute();
  };

  constructor(private readonly nativeTheme: NativeTheme) {
    this.resolved = resolveThemeMode(this.modeValue, nativeTheme.shouldUseDarkColors);
    nativeTheme.on("updated", this.handleNativeUpdated);
  }

  /** 当前主题模式（auto/light/dark）。 */
  mode(): ThemeMode {
    return this.modeValue;
  }

  /** 当前实际主题（dark/light）。 */
  current(): ResolvedTheme {
    return this.resolved;
  }

  /** 更新主题模式；auto 时按系统深浅色重新解析。返回新的实际主题。 */
  setMode(value: unknown): ResolvedTheme {
    this.modeValue = normalizeThemeMode(value);
    return this.recompute();
  }

  subscribe(handler: (theme: ResolvedTheme) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  dispose(): void {
    this.nativeTheme.off("updated", this.handleNativeUpdated);
    this.listeners.clear();
  }

  /** 重新解析实际主题；仅在变化时通知订阅者。 */
  private recompute(): ResolvedTheme {
    const next = resolveThemeMode(this.modeValue, this.nativeTheme.shouldUseDarkColors);
    if (next === this.resolved) return next;
    this.resolved = next;
    for (const listener of [...this.listeners]) {
      try {
        listener(next);
      } catch {
        // 单个订阅者异常不得影响主题状态与其它订阅者。
      }
    }
    return next;
  }
}
