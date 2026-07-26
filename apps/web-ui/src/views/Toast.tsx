/**
 * 全局 toast：fetch/操作结果统一提示条（固定右下角，4s 自动消失）。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";

export type ToastKind = "info" | "error";
export type PushToast = (text: string, kind?: ToastKind) => void;

interface ToastItem {
  id: number;
  text: string;
  kind: ToastKind;
}

const ToastContext = createContext<PushToast>(() => undefined);

export function useToast(): PushToast {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);

  const push = useCallback<PushToast>((text, kind = "info") => {
    const id = nextId.current++;
    setItems((cur) => [...cur, { id, text, kind }]);
    window.setTimeout(() => {
      setItems((cur) => cur.filter((t) => t.id !== id));
    }, 4_000);
  }, []);

  return (
    <ToastContext.Provider value={push}>
      {children}
      <div className="toast-host" role="status">
        {items.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
