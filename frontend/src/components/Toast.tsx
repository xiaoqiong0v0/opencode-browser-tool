// 统一通知气泡（面板 / 覆盖层共用 #toast）。
import { useToast } from "../hooks/useToast.ts";

export function Toast() {
  const { toast } = useToast();
  return (
    <div id="toast" className={toast ? `show ${toast.kind}` : ""}>
      {toast?.message ?? ""}
    </div>
  );
}
