/**
 * 窗口边框模式（单一声明，主进程与 preload 共用）。
 *
 * Windows/macOS 用无边框自绘（工具栏 #win-btns 是唯一窗口控件）；Linux GTK 下
 * 无边框窗口没有系统阴影、部分 WM 拖不动/不能边缘缩放，因此改用系统原生边框。
 */
export const CUSTOM_FRAME = process.platform !== "linux";

/** 宿主页 html[data-frame] 的取值。 */
export const FRAME_MODE_CUSTOM = "custom";
export const FRAME_MODE_NATIVE = "native";
export type FrameMode = typeof FRAME_MODE_CUSTOM | typeof FRAME_MODE_NATIVE;

/** 当前平台对应的边框模式：custom（自绘）| native（系统原生）。 */
export const FRAME_MODE: FrameMode = CUSTOM_FRAME ? FRAME_MODE_CUSTOM : FRAME_MODE_NATIVE;
