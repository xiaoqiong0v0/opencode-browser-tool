// 地址栏交互：联动当前标签 URL / 回车导航 / 清空按钮 / 失焦恢复。
// 输入框保持非受控（与旧实现一致）：直接写 DOM value，避免 React 受控值吞掉外部赋值。
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type InputEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { btInvoke } from "../api/bt.ts";
import { isNewTabUrl, resolveAddrBlurValue } from "../lib/addr-bar.ts";
import type { TabItem } from "./useTabs.ts";

export interface AddressBarApi {
  inputRef: RefObject<HTMLInputElement | null>;
  clearVisible: boolean;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onInput: (event: InputEvent<HTMLInputElement>) => void;
  onBlur: () => void;
  onClearMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onClearClick: () => void;
}

/**
 * 地址栏 hook。
 *
 * @param activeTab        当前激活标签（对象变化即触发一次联动同步）
 * @param refresh          导航后刷新工具栏状态
 * @param closePanelIfOpen 回车导航成功后收起面板（可选）
 */
export function useAddressBar(
  activeTab: TabItem | undefined,
  refresh: () => Promise<void>,
  closePanelIfOpen?: () => void,
): AddressBarApi {
  const inputRef = useRef<HTMLInputElement>(null);
  const [clearVisible, setClearVisible] = useState(false);
  const activeUrl = activeTab?.url;

  // 标签状态更新：非聚焦时回填激活标签 URL（新标签页显示为空）
  useEffect(() => {
    const input = inputRef.current;
    if (!input || document.activeElement === input) return;
    const next = activeUrl && !isNewTabUrl(activeUrl) ? activeUrl : "";
    if (input.value !== next) input.value = next;
    setClearVisible(input.value !== "");
  }, [activeUrl, activeTab]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Enter") return;
      const input = event.currentTarget;
      const url = input.value.trim();
      if (!url) return;
      void btInvoke("toolbar_navigate", { url })
        .then(() => {
          input.blur();
          closePanelIfOpen?.();
          void refresh();
        })
        .catch(() => {});
    },
    [refresh, closePanelIfOpen],
  );

  const onInput = useCallback((event: InputEvent<HTMLInputElement>) => {
    setClearVisible(event.currentTarget.value !== "");
  }, []);

  const onBlur = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    const restored = resolveAddrBlurValue(input.value, activeUrl);
    if (restored === null || restored === input.value) return;
    input.value = restored;
    input.setSelectionRange(restored.length, restored.length);
    setClearVisible(restored !== "");
  }, [activeUrl]);

  const onClearMouseDown = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    // 阻止默认，避免输入框先失焦触发「空则恢复」
    event.preventDefault();
  }, []);

  const onClearClick = useCallback(() => {
    const input = inputRef.current;
    if (!input) return;
    input.value = "";
    setClearVisible(false);
    input.focus();
  }, []);

  return { inputRef, clearVisible, onKeyDown, onInput, onBlur, onClearMouseDown, onClearClick };
}
