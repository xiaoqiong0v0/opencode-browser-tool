import { MOD_ALT, MOD_CTRL, MOD_META, MOD_SHIFT } from "../shared/types.js";

/** Electron `sendInputEvent` 接受的修饰键名。 */
export type NativeModifier = "shift" | "control" | "alt" | "meta";

/** 一条原生键盘事件（Electron `KeyboardInputEvent` 的最小投影）。 */
export interface NativeKeyStroke {
  type: "keyDown" | "keyUp" | "char";
  /** Electron accelerator 键名或单个可打印字符。 */
  keyCode: string;
  modifiers?: NativeModifier[];
}

/**
 * 单个按键的原生描述。
 *
 * `accelerator` 是 `sendInputEvent` 的 keyCode（必须是 accelerator 名，如 `Down` 而非 `ArrowDown`）；
 * `char` 非空时额外派发一次 char 事件，文本才会真正落进输入框（实测 keyDown 本身不带文本）。
 */
export interface KeyDefinition {
  accelerator: string;
  char?: string;
}

const NAMED: { [name: string]: KeyDefinition } = {
  enter: { accelerator: "Enter", char: "\r" },
  return: { accelerator: "Enter", char: "\r" },
  tab: { accelerator: "Tab" },
  escape: { accelerator: "Escape" },
  esc: { accelerator: "Escape" },
  backspace: { accelerator: "Backspace" },
  delete: { accelerator: "Delete" },
  del: { accelerator: "Delete" },
  arrowup: { accelerator: "Up" },
  up: { accelerator: "Up" },
  arrowdown: { accelerator: "Down" },
  down: { accelerator: "Down" },
  arrowleft: { accelerator: "Left" },
  left: { accelerator: "Left" },
  arrowright: { accelerator: "Right" },
  right: { accelerator: "Right" },
  home: { accelerator: "Home" },
  end: { accelerator: "End" },
  pageup: { accelerator: "PageUp" },
  pagedown: { accelerator: "PageDown" },
  space: { accelerator: "Space", char: " " },
  " ": { accelerator: "Space", char: " " },
};

/** 可打印单字符：keyCode 直接用字符本身，char 事件负责落文本。 */
function charDefinition(char: string): KeyDefinition {
  return { accelerator: char, char };
}

/**
 * 解析键名 → 原生按键描述；无法识别返回 null。
 * 支持命名键（Enter/Tab/ArrowUp/PageDown/F1–F12/Space）与单个可打印字符。
 */
export function keyDefinition(name: string): KeyDefinition | null {
  const trimmed = name.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (NAMED[lower]) return NAMED[lower];
  const fn = /^f(\d{1,2})$/.exec(lower);
  if (fn) {
    const n = Number(fn[1]);
    if (n >= 1 && n <= 12) return { accelerator: `F${n}` };
    return null;
  }
  if ([...trimmed].length === 1) return charDefinition(trimmed);
  return null;
}

/** 修饰键名 → 位掩码；非修饰键返回 0。 */
export function modifierBit(name: string): number {
  switch (name.trim().toLowerCase()) {
    case "alt":
      return MOD_ALT;
    case "control":
    case "ctrl":
      return MOD_CTRL;
    case "meta":
    case "cmd":
    case "command":
    case "win":
      return MOD_META;
    case "shift":
      return MOD_SHIFT;
    default:
      return 0;
  }
}

/** 位掩码 → Electron 修饰键名列表。 */
export function modifierNames(modifiers: number): NativeModifier[] {
  const names: NativeModifier[] = [];
  if (modifiers & MOD_SHIFT) names.push("shift");
  if (modifiers & MOD_CTRL) names.push("control");
  if (modifiers & MOD_ALT) names.push("alt");
  if (modifiers & MOD_META) names.push("meta");
  return names;
}

/** 按描述生成按下/文本/抬起事件；有 char 的键在按下与抬起之间插入一次 char。 */
export function keyStrokes(definition: KeyDefinition, modifiers: number): NativeKeyStroke[] {
  const mods = modifierNames(modifiers);
  const withMods = mods.length > 0 ? { modifiers: mods } : {};
  const strokes: NativeKeyStroke[] = [
    { type: "keyDown", keyCode: definition.accelerator, ...withMods },
  ];
  if (definition.char !== undefined) {
    strokes.push({ type: "char", keyCode: definition.char, ...withMods });
  }
  strokes.push({ type: "keyUp", keyCode: definition.accelerator, ...withMods });
  return strokes;
}
