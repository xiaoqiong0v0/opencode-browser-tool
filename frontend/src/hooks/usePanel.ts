// 侧边面板状态：顶部 tab / 视图切换 / 设备预设 / 下载目录 / 开发者工具；
// 以及 downloads-view-requested 事件与下载视图开关广播（downloads-view-state）。
import { useCallback, useEffect, useRef, useState } from "react";
import { btEmit, btInvoke, btListen } from "../api/bt.ts";
import { postApi } from "../api/http.ts";

/** 顶部导航 tab（AI 功能区 / 配置区） */
export type PanelTab = "ai" | "config";
/** AI 功能页内的视图（记录 / 下载） */
export type PanelView = "records" | "downloads";

/** 设备预设（与 /api/device/list 返回一致） */
export interface DevicePreset {
  name: string;
  width: number;
  height: number;
}

/** 下载目录行内提示 */
export interface DirMessage {
  msg: string;
  ok: boolean;
}

/** 「默认」预设的特殊名（与后端 devices::DEFAULT_DEVICE_NAME 一致） */
const DEVICE_DEFAULT_NAME = "__default__";
/** 「切到下载视图」请求的生效窗口（ms）：开面板事件与该请求到达顺序不定 */
const VIEW_REQUEST_GRACE_MS = 1000;

export interface PanelApi {
  activeTab: PanelTab;
  activeView: PanelView;
  switchTab: (tab: PanelTab) => void;
  switchView: (view: PanelView) => void;
  /** 切到下载视图 / 回到 AI 下载视图 / 面板重新打开时递增，驱动列表立即刷新 */
  downloadsRefreshToken: number;
  devices: DevicePreset[];
  selectedDevice: string;
  setDevice: (name: string) => void;
  dirInput: string;
  setDirInput: (value: string) => void;
  dirMsg: DirMessage;
  saveDownloadDir: () => void;
  resetDownloadDir: () => void;
  openDownloadDirConfig: () => void;
  openDownloadDirFromRow: (dir: string) => void;
  devtoolsActive: boolean;
  toggleDevtools: () => void;
  closePanel: () => void;
}

export interface UsePanelOptions {
  /** 面板是否打开（来自 tabs-changed / toolbar_state） */
  panelOpen: boolean;
  /** 收起面板时离开「清空」二次确认态 */
  onResetClearConfirm: () => void;
}

/** 侧边面板状态机。 */
export function usePanel(options: UsePanelOptions): PanelApi {
  const { panelOpen, onResetClearConfirm } = options;
  const [activeTab, setActiveTab] = useState<PanelTab>("ai");
  const [activeView, setActiveView] = useState<PanelView>("records");
  const [downloadsRefreshToken, setDownloadsRefreshToken] = useState(0);
  const [devices, setDevices] = useState<DevicePreset[]>([]);
  const [selectedDevice, setSelectedDevice] = useState(DEVICE_DEFAULT_NAME);
  const [dirInput, setDirInput] = useState("");
  const [dirMsg, setDirMsg] = useState<DirMessage>({ msg: "", ok: false });
  const [devtoolsActive, setDevtoolsActive] = useState(false);

  const tabRef = useRef<PanelTab>("ai");
  const viewRef = useRef<PanelView>("records");
  const panelOpenRef = useRef(false);
  const viewRequestAtRef = useRef(0);
  const lastDownloadsViewOpenRef = useRef(false);
  const downloadDirRef = useRef("");
  const resetClearRef = useRef(onResetClearConfirm);
  resetClearRef.current = onResetClearConfirm;

  const applyTab = useCallback((next: PanelTab) => {
    tabRef.current = next;
    setActiveTab(next);
  }, []);

  const bumpDownloadsRefresh = useCallback(() => {
    setDownloadsRefreshToken((value) => value + 1);
  }, []);

  const applyView = useCallback(
    (next: PanelView) => {
      viewRef.current = next;
      setActiveView(next);
      if (next === "downloads") {
        bumpDownloadsRefresh();
        resetClearRef.current();
      }
    },
    [bumpDownloadsRefresh],
  );

  const showDirMsg = useCallback((msg: string, isError: boolean) => {
    setDirMsg({ msg, ok: !!msg && !isError });
  }, []);

  /** 拉取最新下载目录（响应含 dir）；失败显示服务端原文。 */
  const loadDownloadDir = useCallback(async () => {
    try {
      const resp = await postApi("/api/download-dir", {}, "panel");
      if (resp?.success === false) {
        showDirMsg(resp.error || "读取下载目录失败", true);
        return;
      }
      const dir = resp?.data?.dir;
      if (typeof dir === "string") {
        downloadDirRef.current = dir;
        setDirInput(dir);
        showDirMsg("", false);
      }
    } catch (e) {
      console.error("[panel] load download dir failed:", e);
      showDirMsg("读取下载目录失败", true);
    }
  }, [showDirMsg]);

  /** 切换顶部导航 tab（AI 功能区 / 配置区）。 */
  const switchTab = useCallback(
    (which: PanelTab) => {
      applyTab(which);
      if (which === "ai" && viewRef.current === "downloads") bumpDownloadsRefresh();
      if (which !== "ai") resetClearRef.current();
      if (which === "config") void loadDownloadDir();
    },
    [applyTab, bumpDownloadsRefresh, loadDownloadDir],
  );

  /** 切换内容区视图（记录 / 下载）；切到下载视图立即刷新。 */
  const switchView = useCallback(
    (which: PanelView) => {
      applyView(which);
    },
    [applyView],
  );

  // 监听工具栏下载按钮触发的「切到下载视图」请求：切 AI 页 + 下载视图并刷新
  useEffect(() => {
    let disposed = false;
    let off: (() => void) | null = null;
    void (async () => {
      try {
        off = await btListen("downloads-view-requested", () => {
          viewRequestAtRef.current = Date.now();
          applyTab("ai");
          applyView("downloads");
        });
      } catch (err) {
        console.warn("[panel] downloads-view-requested unavailable:", err);
      }
      if (disposed) off?.();
    })();
    return () => {
      disposed = true;
      off?.();
    };
  }, [applyTab, applyView]);

  // 面板打开：默认回 AI + 记录视图（刚请求过下载视图则保持下载）；每次打开取最新下载目录
  useEffect(() => {
    const wasOpen = panelOpenRef.current;
    panelOpenRef.current = panelOpen;
    if (panelOpen) {
      const keepDownloads = Date.now() - viewRequestAtRef.current < VIEW_REQUEST_GRACE_MS;
      applyTab("ai");
      applyView(keepDownloads ? "downloads" : "records");
      void loadDownloadDir();
    } else if (wasOpen || !panelOpen) {
      resetClearRef.current();
    }
  }, [panelOpen, applyTab, applyView, loadDownloadDir]);

  // 把「下载视图是否打开」同步给工具栏角标（打开即清未读；打开期间新事件不累加）
  const downloadsViewOpen = panelOpen && activeTab === "ai" && activeView === "downloads";
  useEffect(() => {
    if (downloadsViewOpen === lastDownloadsViewOpenRef.current) return;
    lastDownloadsViewOpenRef.current = downloadsViewOpen;
    void btEmit("downloads-view-state", { open: downloadsViewOpen });
  }, [downloadsViewOpen]);

  // 设备预设列表（首项「默认」写死，其余来自 /api/device/list）
  useEffect(() => {
    void (async () => {
      try {
        const resp = await postApi("/api/device/list", {}, "panel");
        const raw = resp?.data?.devices;
        if (!Array.isArray(raw)) return;
        const list: DevicePreset[] = raw
          .filter((entry) => entry && typeof entry.name === "string")
          .map((entry) => ({
            name: String(entry.name),
            width: Number(entry.width) || 0,
            height: Number(entry.height) || 0,
          }));
        setDevices(list);
      } catch (e) {
        console.error("[panel] load devices failed:", e);
      }
    })();
  }, []);

  // 初始预填下载目录（打开面板 / 切到配置页时还会再拉一次最新值）
  useEffect(() => {
    void loadDownloadDir();
  }, [loadDownloadDir]);

  /** 关闭面板：面板内操作（设备/开发者工具等）执行后统一收起。 */
  const closePanel = useCallback(() => {
    void btInvoke("toolbar_close_panel").catch(() => {});
  }, []);

  /** 应用设备预设：成功/失败都不重建选项、不重置 value，操作后关闭面板。 */
  const setDevice = useCallback(
    (name: string) => {
      if (!name) return;
      setSelectedDevice(name);
      void postApi("/api/device", { name }, "panel")
        .then(() => closePanel())
        .catch((e) => {
          console.error("[panel] apply device failed:", e);
          closePanel();
        });
    },
    [closePanel],
  );

  /** 开发者工具开关：用后端返回的真实状态同步按钮激活态，操作后关闭面板。 */
  const toggleDevtools = useCallback(() => {
    void postApi("/api/devtools", { action: "toggle" }, "panel")
      .then((resp: { open?: boolean } | null) => {
        setDevtoolsActive(!!resp?.open);
        closePanel();
      })
      .catch((e) => {
        console.error("[panel] devtools failed:", e);
        closePanel();
      });
  }, [closePanel]);

  const applyDownloadDirResult = useCallback(
    (resp: any, okText: string) => {
      if (resp?.success === false) {
        showDirMsg(resp.error || "操作失败", true);
        return;
      }
      const dir = resp?.data?.dir;
      if (typeof dir === "string") {
        downloadDirRef.current = dir;
        setDirInput(dir);
      }
      showDirMsg(okText, false);
    },
    [showDirMsg],
  );

  /** 保存下载目录（校验失败把服务端错误原文显示在行内）。 */
  const saveDownloadDir = useCallback(() => {
    const raw = dirInput.trim();
    if (!raw) {
      showDirMsg("目录不能为空", true);
      return;
    }
    void postApi("/api/download-dir", { set: raw }, "panel")
      .then((resp) => applyDownloadDirResult(resp, "已保存"))
      .catch((e) => {
        console.error("[panel] set download dir failed:", e);
        showDirMsg("保存失败", true);
      });
  }, [applyDownloadDirResult, dirInput, showDirMsg]);

  /** 恢复默认下载目录（删持久化文件并切回模板默认目录）。 */
  const resetDownloadDir = useCallback(() => {
    void postApi("/api/download-dir", { reset: true }, "panel")
      .then((resp) => applyDownloadDirResult(resp, "已恢复默认"))
      .catch((e) => {
        console.error("[panel] reset download dir failed:", e);
        showDirMsg("恢复默认失败", true);
      });
  }, [applyDownloadDirResult, showDirMsg]);

  /** 用系统文件管理器打开输入框里的目录（为空时回退到最近一次生效目录）。 */
  const openDownloadDirConfig = useCallback(() => {
    const path = dirInput.trim() || downloadDirRef.current;
    if (!path) {
      showDirMsg("目录不能为空", true);
      return;
    }
    void btInvoke("panel_open_download_dir", { path }).catch((e) => {
      console.error("[panel] open download dir failed:", e);
      showDirMsg("打开文件夹失败", true);
    });
  }, [dirInput, showDirMsg]);

  /** 下载列表行内「打开文件夹」（目录来自 /api/downloads 快照的组）。 */
  const openDownloadDirFromRow = useCallback((dir: string) => {
    void btInvoke("panel_open_download_dir", { path: dir }).catch((e) =>
      console.error("[panel] open download dir failed:", e),
    );
  }, []);

  return {
    activeTab,
    activeView,
    switchTab,
    switchView,
    downloadsRefreshToken,
    devices,
    selectedDevice,
    setDevice,
    dirInput,
    setDirInput,
    dirMsg,
    saveDownloadDir,
    resetDownloadDir,
    openDownloadDirConfig,
    openDownloadDirFromRow,
    devtoolsActive,
    toggleDevtools,
    closePanel,
  };
}
