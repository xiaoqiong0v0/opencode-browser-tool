/**
 * 主题契约（主进程 / preload / Driver 共用，不碰 Electron）。
 *
 * 模式由宿主页持久化（auto/light/dark）；实际主题 dark/light 由主进程结合
 * 系统深浅色解析，并作为窗口与 guest 背景色的唯一来源。
 */
export type ThemeMode = "auto" | "light" | "dark";

/** 解析后的实际主题（只可能是 dark / light）。 */
export type ResolvedTheme = "dark" | "light";

/** 深色背景：与宿主页 html/body 及面板底色一致。 */
export const DARK_THEME_BACKGROUND = "#1e1e1e";

/** 浅色背景：保持原有白色页面底。 */
export const LIGHT_THEME_BACKGROUND = "#ffffff";

export const THEME_BACKGROUND: Record<ResolvedTheme, string> = {
  dark: DARK_THEME_BACKGROUND,
  light: LIGHT_THEME_BACKGROUND,
};

/** 把任意输入归一为主题模式；未知值回退 auto（与前端 localStorage 默认一致）。 */
export function normalizeThemeMode(value: unknown): ThemeMode {
  if (value === "dark" || value === "light") return value;
  return "auto";
}

/** 按系统深浅色解析实际主题。 */
export function resolveThemeMode(mode: ThemeMode, systemDark: boolean): ResolvedTheme {
  if (mode === "auto") return systemDark ? "dark" : "light";
  return mode;
}

/** 主题对应的窗口 / guest 背景色。 */
export function themeBackground(theme: ResolvedTheme): string {
  return THEME_BACKGROUND[theme];
}

/** 主进程侧可订阅的主题源（Driver 只依赖这一个只读契约）。 */
export interface ThemeSource {
  current(): ResolvedTheme;
  subscribe(handler: (theme: ResolvedTheme) => void): () => void;
}
