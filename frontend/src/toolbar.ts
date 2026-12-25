// 工具栏 Webview 入口:标签(伪多标签) + 地址栏导航 + 批注/截图/下载/面板按钮
// 与 Rust 通过 Tauri invoke 通信
import {
  createIcons,
  ArrowLeft,
  ArrowRight,
  Camera,
  ChevronDown,
  Copy,
  Download,
  Globe,
  Minus,
  PenLine,
  Plus,
  RotateCw,
  Settings,
  Square,
  X,
} from "lucide";
import { btInvoke, btListen, btWindow, type BtWindowBridge } from "./bt-api";
import { initTheme } from "./theme";
import { postApi } from "./api-client";
import {
  applyDownloadEvent,
  clearDownloadUnread,
  createDownloadBadgeState,
  downloadEventTitle,
  downloadsBadgeText,
  isDownloadStart,
  seedUnreadFromSnapshot,
  setDownloadViewOpen,
  type DownloadBadgeState,
} from "./download-badge";
import { isNewTabUrl, resolveAddrBlurValue } from "./addr-bar";

/** 角标脉冲动画时长(ms):与 toolbar.html 的 `@keyframes dl-badge-pulse` 同步维护 */
const BADGE_PULSE_MS = 1000;
/** 宿主页 html[data-frame] 的自绘模式取值（与 electron/shared/frame-mode.ts 一致） */
const FRAME_MODE_CUSTOM = "custom";

interface TabItem {
  id: number;
  url: string;
  title: string;
  icon: string;
}

interface ToolbarState {
  tabs: TabItem[];
  active: number;
  panel_open: boolean;
}

/** lucide 图标集合:静态按钮 + 动态渲染(标签图标/标签关闭/窗口最大化还原)共用 */
const ICONS = {
  ArrowLeft,
  ArrowRight,
  Camera,
  ChevronDown,
  Copy,
  Download,
  Globe,
  Minus,
  PenLine,
  Plus,
  RotateCw,
  Settings,
  Square,
  X,
};

/** 等 preload 写入 html[data-frame] 后再按模式绑定（preload 在 DOMContentLoaded 时兜底写入）。 */
function whenFrameModeReady(action: () => void): void {
  if (document.documentElement.dataset.frame) {
    action();
    return;
  }
  document.addEventListener("DOMContentLoaded", action, { once: true });
}

/** 同步最大化按钮图标/标题（还原=copy 图标，最大化=square 图标）。 */
async function updateMaximizeIcon(win: BtWindowBridge, maxBtn: HTMLElement): Promise<void> {
  let maximized = false;
  try {
    maximized = await win.isMaximized();
  } catch {
    return; // 权限或查询失败时保持默认图标
  }
  maxBtn.innerHTML = maximized ? '<i data-lucide="copy"></i>' : '<i data-lucide="square"></i>';
  maxBtn.title = maximized ? "还原" : "最大化";
  maxBtn.setAttribute("aria-label", maxBtn.title);
  createIcons({ icons: ICONS });
}

/** 切换最大化/还原；失败（窗口已销毁/权限不足）静默忽略。 */
async function toggleMaximize(win: BtWindowBridge): Promise<void> {
  try {
    if (await win.isMaximized()) await win.unmaximize();
    else await win.maximize();
  } catch {
    // 忽略
  }
}

class Toolbar {
  private tabRow: HTMLDivElement;
  private tabsEl: HTMLDivElement;
  private tabExpand: HTMLDivElement;
  private tabList: HTMLDivElement;
  private addr: HTMLInputElement;
  private addrClear: HTMLButtonElement;
  private btnPanel: HTMLButtonElement;
  private btnAnnotate: HTMLButtonElement;
  private btnShot: HTMLButtonElement;
  private btnDownloads: HTMLButtonElement;
  private dlBadge: HTMLSpanElement;
  private state: ToolbarState = { tabs: [], active: 0, panel_open: false };
  /** 下载角标状态机:未读下载 id 集合 + 下载视图是否打开 */
  private badgeState: DownloadBadgeState = createDownloadBadgeState();
  /** 角标脉冲动画的移除定时器 */
  private badgePulseTimer = 0;
  /** 标签列表下拉是否展开 */
  private listOpen = false;
  /** 当前下拉 DOM 的结构签名(标签 id 顺序 + 激活 id),用于判断是否需要重建 */
  private listStructure = "";

  constructor() {
    this.tabRow = document.getElementById("tab-row") as HTMLDivElement;
    this.tabsEl = document.getElementById("tabs") as HTMLDivElement;
    this.tabExpand = document.getElementById("tab-expand") as HTMLDivElement;
    this.tabList = document.getElementById("tab-list") as HTMLDivElement;
    this.addr = document.getElementById("addr") as HTMLInputElement;
    this.addrClear = document.getElementById("addr-clear") as HTMLButtonElement;
    this.btnPanel = document.getElementById("btn-panel") as HTMLButtonElement;
    this.btnAnnotate = document.getElementById("btn-annotate") as HTMLButtonElement;
    this.btnShot = document.getElementById("btn-shot") as HTMLButtonElement;
    this.btnDownloads = document.getElementById("btn-downloads") as HTMLButtonElement;
    this.dlBadge = document.getElementById("dl-badge") as HTMLSpanElement;
    this.bindEvents();
    void this.init();
  }

  /** 事件驱动:监听 Rust 广播的标签状态变化(后台统一检测,有变更才发送) */
  private async init(): Promise<void> {
    await btListen<ToolbarState>("tabs-changed", (e) => this.update(e.payload));
    // 监听批注/截图模式状态(按钮激活态同步)
    void btListen<{ annotate: boolean; shot: boolean }>("annotate-state", (e) => {
      this.btnAnnotate.classList.toggle("active", !!e.payload?.annotate);
      this.btnShot.classList.toggle("active", !!e.payload?.shot);
    });
    // 初始拉取一次当前状态
    void this.refresh();
    // 下载角标:独立初始化,事件通道不可用(旧 shell / 非 Tauri)只告警,不影响其它功能
    void this.initDownloads();
  }

  private update(st: ToolbarState): void {
    this.state = st;
    this.render();
    // 激活标签的 URL 回填地址栏(仅当聚焦非激活状态,避免打断输入)
    const activeTab = this.state.tabs.find((t) => t.id === this.state.active);
    if (activeTab && document.activeElement !== this.addr) {
      // 新标签页特殊处理:地址栏显示为空
      this.addr.value = isNewTabUrl(activeTab.url) ? "" : activeTab.url;
    }
    this.syncAddrClear();
    this.btnPanel.classList.toggle("active", this.state.panel_open);
  }

  private async refresh(): Promise<void> {
    try {
      const st = await btInvoke<ToolbarState>("toolbar_state");
      this.update(st);
    } catch {
      // 服务未就绪时忽略
    }
  }

  /**
   * 下载角标初始化:监听下载事件与下载视图开关,首帧用快照补齐进行中下载的未读
   *
   * 监听失败(非 Tauri / 旧 shell 无事件通道)只告警,不抛错、不影响其它功能;
   * 工具栏常驻,面板是否可见与本刷新无关。
   */
  private async initDownloads(): Promise<void> {
    try {
      await btListen("downloads-changed", (e) => this.onDownloadsChanged(e.payload));
    } catch (err) {
      console.warn("[toolbar] downloads-changed unavailable:", err);
    }
    try {
      await btListen<{ open?: unknown }>("downloads-view-state", (e) => {
        this.setDownloadViewOpen(e.payload?.open === true);
      });
    } catch (err) {
      console.warn("[toolbar] downloads-view-state unavailable:", err);
    }
    void this.seedBadgeFromSnapshot();
  }

  /**
   * 处理 `downloads-changed`:开始/完成置未读(下载视图打开时不累加);脉冲 + 更新 title
   * @param payload 事件 data
   */
  private onDownloadsChanged(payload: unknown): void {
    if (isDownloadStart(payload)) {
      const title = downloadEventTitle(payload);
      if (title) this.btnDownloads.title = title;
    }
    const prev = this.badgeState;
    this.setBadgeState(applyDownloadEvent(prev, payload));
    if (this.badgeState.unreadIds.length > prev.unreadIds.length) this.pulseBadge();
  }

  /** 角标脉冲 1s(先摘类 + 强制重排,确保连续新下载都能重新触发动画) */
  private pulseBadge(): void {
    this.dlBadge.classList.remove("pulse");
    void this.dlBadge.offsetWidth;
    this.dlBadge.classList.add("pulse");
    clearTimeout(this.badgePulseTimer);
    this.badgePulseTimer = window.setTimeout(() => this.dlBadge.classList.remove("pulse"), BADGE_PULSE_MS);
  }

  /** 首帧拉取 `/api/downloads`,把已在进行中的下载计入未读(历史完成项不算) */
  private async seedBadgeFromSnapshot(): Promise<void> {
    try {
      const resp = await postApi("/api/downloads", {}, "toolbar");
      if (resp?.success === false) return;
      this.setBadgeState(seedUnreadFromSnapshot(this.badgeState, resp?.data));
    } catch (e) {
      console.warn("[toolbar] seed downloads badge failed:", e);
    }
  }

  /** 同步下载视图开关(打开即清未读;打开期间新事件不累加未读) */
  private setDownloadViewOpen(open: boolean): void {
    this.setBadgeState(setDownloadViewOpen(this.badgeState, open));
  }

  /** 更新角标状态并重绘(状态未变则跳过) */
  private setBadgeState(next: DownloadBadgeState): void {
    if (next === this.badgeState) return;
    this.badgeState = next;
    this.renderBadge();
  }

  /** 渲染角标:显示未读下载条数,0 条时隐藏 */
  private renderBadge(): void {
    const text = downloadsBadgeText(this.badgeState.unreadIds.length);
    this.dlBadge.textContent = text;
    this.dlBadge.hidden = text === "";
  }

  /**
   * 同步清空按钮可见性:有输入时显示,空时隐藏(用 `hidden`,CSS 里配 `[hidden]{display:none}` 覆盖 flex)
   */
  private syncAddrClear(): void {
    this.addrClear.hidden = this.addr.value === "";
  }

  /**
   * 地址栏失焦:输入为空时恢复当前激活标签的 URL(拿不到 URL / 输入非空 → 不动)
   *
   * 写回 `value` 不会自动全选,光标落在末尾,下次输入即替换这段恢复的文本。
   */
  private restoreAddrOnBlur(): void {
    const activeTab = this.state.tabs.find((t) => t.id === this.state.active);
    const restored = resolveAddrBlurValue(this.addr.value, activeTab?.url);
    if (restored === null || restored === this.addr.value) return;
    this.addr.value = restored;
    this.addr.setSelectionRange(restored.length, restored.length);
    this.syncAddrClear();
  }

  private bindEvents(): void {
    // 地址栏回车导航
    this.addr.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const url = this.addr.value.trim();
      if (!url) return;
      void btInvoke("toolbar_navigate", { url }).then(() => {
        // 导航后失焦 + 刷新:显示补全协议后的完整 URL
        this.addr.blur();
        void this.refresh();
      });
    });
    // 地址栏输入:切换清空按钮显隐
    this.addr.addEventListener("input", () => this.syncAddrClear());
    // 地址栏失焦:空输入时恢复当前页面 URL
    this.addr.addEventListener("blur", () => this.restoreAddrOnBlur());
    // 清空按钮:mousedown 阻止默认,避免输入框先失焦触发「空则恢复」;click 清空并聚焦
    this.addrClear.addEventListener("mousedown", (e) => e.preventDefault());
    this.addrClear.addEventListener("click", () => {
      this.addr.value = "";
      this.syncAddrClear();
      this.addr.focus();
    });
    // 面板浮层开关
    this.btnPanel.addEventListener("click", () => {
      void btInvoke<boolean>("toolbar_toggle_panel").then((open) => {
        this.btnPanel.classList.toggle("active", open);
      });
    });
    // 批注模式快捷按钮(免开面板)
    this.btnAnnotate.addEventListener("click", () => {
      void btInvoke<boolean>("panel_cmd", { cmd: "toggle-annotate" }).then((on) => {
        this.btnAnnotate.classList.toggle("active", on);
      });
    });
    // 截图快捷按钮(立即截全屏,不进模式)
    this.btnShot.addEventListener("click", () => {
      void btInvoke<boolean>("panel_cmd", { cmd: "shot-now" }).then(() => {
        // 如果面板开着,关闭它(截图预览在 overlay 显示)
        if (this.state.panel_open) {
          void btInvoke<boolean>("toolbar_toggle_panel");
        }
      });
    });
    // 下载按钮:立即清未读;Rust 负责显示面板 + 广播 downloads-view-requested(旧 shell 无此命令时只告警)
    this.btnDownloads.addEventListener("click", () => {
      this.setBadgeState(clearDownloadUnread(this.badgeState));
      void btInvoke("panel_show_downloads").catch((e) => {
        console.warn("[toolbar] panel_show_downloads failed:", e);
      });
    });
    // 新建标签
    document.getElementById("btn-add")!.addEventListener("click", () => {
      void btInvoke("toolbar_new_tab", {}).then(() => void this.refresh());
    });
    // 后退/前进/刷新
    document.getElementById("btn-back")!.addEventListener("click", () => {
      void btInvoke("toolbar_go_back").then(() => void this.refresh());
    });
    document.getElementById("btn-forward")!.addEventListener("click", () => {
      void btInvoke("toolbar_go_forward").then(() => void this.refresh());
    });
    document.getElementById("btn-reload")!.addEventListener("click", () => {
      void btInvoke("toolbar_reload").then(() => void this.refresh());
    });
    // 标签折叠:展开箭头切换标签列表下拉
    this.tabExpand.addEventListener("click", () => {
      if (this.listOpen) this.closeTabList();
      else void this.openTabList();
    });
    // 点外部收起下拉(箭头自身交给 click 切换,避免先关后开)
    document.addEventListener("mousedown", (e) => {
      if (!this.listOpen) return;
      const target = e.target as Node | null;
      if (target && (this.tabList.contains(target) || this.tabExpand.contains(target))) return;
      this.closeTabList();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.listOpen) this.closeTabList();
    });
    window.addEventListener("resize", () => {
      this.updateOverflow();
      if (this.listOpen) this.positionTabList();
    });
    // 窗口控制按钮与双击最大化只在 custom（自绘无边框）模式绑定；native 模式由系统边框接管。
    whenFrameModeReady(() => {
      if (document.documentElement.dataset.frame === FRAME_MODE_CUSTOM) this.bindWindowControls();
    });
  }

  /** 绑定自绘窗口控件（#win-btns）与工具栏空白区双击最大化。 */
  private bindWindowControls(): void {
    const win = btWindow();
    const maxBtn = document.getElementById("win-max") as HTMLDivElement;
    const toggle = async () => {
      await toggleMaximize(win);
      await updateMaximizeIcon(win, maxBtn);
    };
    document.getElementById("win-min")!.addEventListener("click", () => void win.minimize());
    maxBtn.addEventListener("click", () => void toggle());
    document.getElementById("win-close")!.addEventListener("click", () => void win.close());
    // 双击工具栏空白区切换最大化(拖拽区本身吞鼠标事件,这里同时挂 drag-zone 与 tab-row 空白)
    const onBlankDblClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".tab, button, input, #win-btns, #btn-add, .fold-btn")) return;
      e.preventDefault();
      void toggle();
    };
    document.getElementById("drag-zone")?.addEventListener("dblclick", onBlankDblClick);
    document.getElementById("tab-row")?.addEventListener("dblclick", (e) => {
      if (e.target === e.currentTarget) onBlankDblClick(e);
    });
    const refresh = () => void updateMaximizeIcon(win, maxBtn);
    void win.onResized(refresh);
    refresh();
  }

  private render(): void {
    this.tabsEl.innerHTML = "";
    for (const t of this.state.tabs) this.tabsEl.appendChild(this.createTabChip(t));
    // 动态生成的标签图标/关闭按钮替换为内联 SVG(静态按钮在模块底部已替换)
    createIcons({ icons: ICONS });
    this.updateOverflow();
    this.syncOpenTabList();
  }

  /** 构建单个标签胶囊(图标 + 标题 + 关闭 + 底部连接条)。 */
  private createTabChip(t: TabItem): HTMLDivElement {
    const chip = document.createElement("div");
    chip.className = "tab" + (t.id === this.state.active ? " active" : "");
    chip.title = t.url;

    // 标签主体:图标 + 标题 + × 包起来
    const top = document.createElement("div");
    top.className = "tab-top";

    // 页面图标:用页面自身图标地址(tab.icon),为空时显示默认 globe 图标
    const fav = document.createElement("span");
    fav.className = "tab-fav";
    if (t.icon) {
      const img = document.createElement("img");
      img.src = t.icon;
      img.style.cssText = "width:14px;height:14px";
      img.onerror = () => {
        fav.innerHTML = '<i data-lucide="globe"></i>';
        createIcons({ icons: ICONS });
      };
      fav.appendChild(img);
    } else {
      fav.innerHTML = '<i data-lucide="globe"></i>';
    }
    top.appendChild(fav);

    const label = document.createElement("span");
    label.className = "tab-title";
    label.textContent = t.title || t.url || "新标签页";
    top.appendChild(label);

    const close = document.createElement("span");
    close.className = "tab-close";
    close.innerHTML = '<i data-lucide="x"></i>';
    close.addEventListener("click", (e) => {
      e.stopPropagation();
      void btInvoke("toolbar_close_tab", { id: t.id }).then(() => void this.refresh());
    });
    top.appendChild(close);

    chip.appendChild(top);

    // 底部连接条(激活时显示,连接地址行)
    const link = document.createElement("div");
    link.className = "tab-link";
    chip.appendChild(link);

    chip.addEventListener("click", () => {
      if (t.id !== this.state.active) {
        void btInvoke("toolbar_switch_tab", { id: t.id }).then(() => void this.refresh());
      }
    });
    return chip;
  }

  /**
   * 溢出检测:标签总宽超过容器宽 → 折叠态(隐藏溢出标签 + 显示展开箭头)。
   * 不溢出时隐藏箭头并收起下拉。
   */
  private updateOverflow(): void {
    const overflowing = this.tabsEl.scrollWidth > this.tabsEl.clientWidth;
    this.tabRow.classList.toggle("folded", overflowing);
    this.tabExpand.hidden = !overflowing;
    if (!overflowing) {
      this.tabsEl.scrollLeft = 0;
      this.closeTabList();
      return;
    }
    this.revealActiveTab();
  }

  /** 折叠态下把激活标签滚进可见区域(overflow hidden 仍允许程序设置 scrollLeft)。 */
  private revealActiveTab(): void {
    const active = this.tabsEl.querySelector<HTMLElement>(".tab.active");
    if (!active) return;
    const container = this.tabsEl.getBoundingClientRect();
    const rect = active.getBoundingClientRect();
    if (rect.left < container.left) this.tabsEl.scrollLeft -= container.left - rect.left;
    else if (rect.right > container.right) this.tabsEl.scrollLeft += rect.right - container.right;
  }

  /** 展开标签列表下拉:先用缓存渲染,再从 `/api/tabs` 拉最新快照刷新。 */
  private async openTabList(): Promise<void> {
    this.listOpen = true;
    this.tabList.hidden = false;
    this.tabExpand.classList.add("open");
    this.tabExpand.setAttribute("aria-expanded", "true");
    this.renderTabList();
    this.positionTabList();
    try {
      const resp = await postApi("/api/tabs", {}, "toolbar");
      const raw = resp?.data?.tabs;
      if (!Array.isArray(raw) || !this.listOpen) return;
      const tabs: TabItem[] = raw.map((entry: Record<string, unknown>) => ({
        id: Number(entry.id),
        url: typeof entry.url === "string" ? entry.url : "",
        title: typeof entry.title === "string" ? entry.title : "",
        icon: typeof entry.icon === "string" ? entry.icon : "",
      }));
      const activeEntry = raw.find((entry: Record<string, unknown>) => entry.active === true);
      const active = activeEntry ? Number(activeEntry.id) : this.state.active;
      this.state = { ...this.state, tabs, active };
      // 结构未变只就地更新标题,不重建列表 DOM(避免按压/抬起跨节点替换吞点击)
      this.syncOpenTabList();
      if (this.listOpen) this.positionTabList();
    } catch {
      // 接口不可用时退回已缓存的标签状态
    }
  }

  /** 收起标签列表下拉。 */
  private closeTabList(): void {
    if (!this.listOpen) return;
    this.listOpen = false;
    this.tabList.hidden = true;
    this.tabExpand.classList.remove("open");
    this.tabExpand.setAttribute("aria-expanded", "false");
  }

  /** 渲染下拉列表项:标题 + 激活高亮 + 关闭按钮。 */
  private renderTabList(): void {
    this.listStructure = this.tabListStructure();
    this.tabList.innerHTML = "";
    for (const t of this.state.tabs) {
      const active = t.id === this.state.active;
      const item = document.createElement("div");
      item.className = "tab-item" + (active ? " active" : "");
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", active ? "true" : "false");
      item.dataset.tabId = String(t.id);
      item.title = t.url;

      const label = document.createElement("span");
      label.className = "tab-item-title";
      label.textContent = t.title || t.url || "新标签页";
      item.appendChild(label);

      const close = document.createElement("span");
      close.className = "tab-item-close";
      close.title = "关闭标签";
      close.innerHTML = '<i data-lucide="x"></i>';
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        void btInvoke("toolbar_close_tab", { id: t.id }).then(() => void this.refresh());
      });
      item.appendChild(close);

      item.addEventListener("click", () => {
        this.closeTabList();
        if (!active) void btInvoke("toolbar_switch_tab", { id: t.id }).then(() => void this.refresh());
      });
      this.tabList.appendChild(item);
    }
    createIcons({ icons: ICONS });
  }

  /** 当前标签顺序 + 激活 id 的结构签名。 */
  private tabListStructure(): string {
    return `${this.state.tabs.map((t) => t.id).join(",")}|${this.state.active}`;
  }

  /** 列表打开时同步:结构未变就地更新标题,结构变化才重建 DOM 并重新定位。 */
  private syncOpenTabList(): void {
    if (!this.listOpen) return;
    if (this.tabListStructure() === this.listStructure) {
      for (const t of this.state.tabs) {
        const item = this.tabList.querySelector<HTMLElement>(`.tab-item[data-tab-id="${t.id}"]`);
        if (!item) continue;
        item.title = t.url;
        const label = item.querySelector<HTMLElement>(".tab-item-title");
        const text = t.title || t.url || "新标签页";
        if (label && label.textContent !== text) label.textContent = text;
      }
      return;
    }
    this.renderTabList();
    this.positionTabList();
  }

  /** 定位下拉列表在箭头下方(可超出工具栏高度),并避免超出窗口右缘。 */
  private positionTabList(): void {
    if (this.tabList.hidden) return;
    const rowRect = this.tabRow.getBoundingClientRect();
    const anchorRect = this.tabExpand.getBoundingClientRect();
    const listWidth = this.tabList.offsetWidth;
    const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    let left = anchorRect.left - rowRect.left;
    const maxLeft = viewportWidth - rowRect.left - listWidth - 8;
    if (left > maxLeft) left = maxLeft;
    if (left < 4) left = 4;
    this.tabList.style.left = `${Math.round(left)}px`;
    this.tabList.style.top = `${Math.round(anchorRect.bottom - rowRect.top + 2)}px`;
    this.scrollActiveIntoList();
  }

  /** 列表内部滚动到激活项(只改列表 scrollTop,不滚动页面)。 */
  private scrollActiveIntoList(): void {
    const active = this.tabList.querySelector<HTMLElement>(".tab-item.active");
    if (!active) return;
    const top = active.offsetTop;
    const bottom = top + active.offsetHeight;
    if (top < this.tabList.scrollTop) this.tabList.scrollTop = top;
    else if (bottom > this.tabList.scrollTop + this.tabList.clientHeight) {
      this.tabList.scrollTop = bottom - this.tabList.clientHeight;
    }
  }
}

new Toolbar();
void initTheme();
// lucide 图标替换(静态按钮:批注/截图/下载/新建/导航/窗口/面板/折叠)
createIcons({ icons: ICONS });
console.log("[toolbar] ready");
