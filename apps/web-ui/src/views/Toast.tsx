/**
 * 全局 toast：fetch/操作结果统一提示条（固定右下角，4s 自动消失）。
 * @doc docs/11-web-ui-api.md#114-前端-spa-功能
 */
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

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
  const { t } = useTranslation();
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
      <div className="toast-host" aria-live="polite" aria-relevant="additions">
        {items.map((item) => (
          <div
            key={item.id}
            className={`toast toast-${item.kind}`}
            role={item.kind === "error" ? "alert" : "status"}
          >
            <span>{item.text}</span>
            <button
              type="button"
              className="icon-button"
              aria-label={t("common.close")}
              onClick={() => {
                setItems((current) => current.filter((candidate) => candidate.id !== item.id));
              }}
            >
              ×
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
