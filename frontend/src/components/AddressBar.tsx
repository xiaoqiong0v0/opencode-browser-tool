// 地址栏：与激活标签 URL 联动、回车导航、清空按钮、失焦恢复。
import { useAddressBar } from "../hooks/useAddressBar.ts";
import type { TabItem } from "../hooks/useTabs.ts";
import { X } from "lucide-react";

export interface AddressBarProps {
  activeTab: TabItem | undefined;
  refresh: () => Promise<void>;
  closePanelIfOpen?: () => void;
}

export function AddressBar({ activeTab, refresh, closePanelIfOpen }: AddressBarProps) {
  const address = useAddressBar(activeTab, refresh, closePanelIfOpen);
  return (
    <div className="addr-wrap">
      <input
        id="addr"
        ref={address.inputRef}
        placeholder="输入地址，回车导航"
        spellCheck={false}
        onKeyDown={address.onKeyDown}
        onInput={address.onInput}
        onBlur={address.onBlur}
      />
      <button
        id="addr-clear"
        className="addr-clear"
        type="button"
        hidden={!address.clearVisible}
        title="清空地址栏"
        aria-label="清空地址栏"
        onMouseDown={address.onClearMouseDown}
        onClick={address.onClearClick}
      >
        <X />
      </button>
    </div>
  );
}
