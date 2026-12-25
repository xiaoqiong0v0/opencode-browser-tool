// Vite 入口：挂载 React 19 应用并加载全局/组件样式。
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { applyTheme, getTheme } from "./lib/theme.ts";
import "./styles/global.css";
import "./styles/toolbar.css";
import "./styles/panel.css";
import "./styles/overlay.css";

// 渲染前同步应用已保存主题，避免浅色启动闪一帧深色。
applyTheme(getTheme());
const container = document.getElementById("root");
if (!container) throw new Error("root element is missing");
createRoot(container).render(<App />);
