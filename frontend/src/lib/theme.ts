// 主题持久化与应用：html[data-theme] 控制 CSS 变量，auto 跟随系统深浅色。
// 存储键与 electron/ui/preload-panel.ts 共用（宿主页同源 localStorage）。
const THEME_STORAGE_KEY = "bt-theme";

/** 主题模式：auto 跟随系统，light/dark 手动覆盖。 */
export type ThemeModeValue = "auto" | "light" | "dark";

/** 归一化任意输入为主题模式；未知值回退 auto。 */
export function normalizeThemeMode(value: unknown): ThemeModeValue {
  return value === "light" || value === "dark" ? value : "auto";
}

/** 读取已保存的主题模式（默认 auto）。 */
export function getTheme(): string {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) || "auto";
  } catch {
    return "auto";
  }
}

/** 保存主题模式。 */
export function saveTheme(mode: string): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // localStorage 不可用时忽略（仍可应用当前会话）
  }
}

/** 应用主题模式：auto 时按系统偏好解析为 light/dark，否则直接使用。 */
export function applyTheme(mode: string): void {
  const html = document.documentElement;
  if (mode === "auto") {
    html.dataset.theme = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  } else {
    html.dataset.theme = mode;
  }
}
