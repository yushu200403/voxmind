import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useFocusTrap } from "../use-focus-trap";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  destructive = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const messageId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useFocusTrap<HTMLElement>(open);

  useEffect(() => {
    if (!open) return;
    cancelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="modal-overlay"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel();
      }}
    >
      <section
        ref={dialogRef}
        className="dialog confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
      >
        <header className="dialog-titlebar">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="icon-button" onClick={onCancel} aria-label={t("common.close")}>
            ×
          </button>
        </header>
        <p id={messageId} className="dialog-message">
          {message}
        </p>
        <footer className="dialog-actions">
          <button ref={cancelRef} type="button" className="btn" onClick={onCancel}>
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className={`btn${destructive ? " btn-inverse" : ""}`}
            onClick={onConfirm}
          >
            {confirmLabel ?? t("common.confirm")}
          </button>
        </footer>
      </section>
    </div>
  );
}
