/**
 * 创建玩家表单弹层：名称/服务器地址/端口/owners（逗号分隔）/语言。
 * @doc docs/11-web-ui-api.md#112-后端-apirest
 */
import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { api, ApiError } from "../api";
import { useToast } from "./Toast";

interface Props {
  onClose: () => void;
  onCreated: () => void;
}

export function CreatePlayerModal({ onClose, onCreated }: Props) {
  const { t } = useTranslation();
  const toast = useToast();
  const [name, setName] = useState("");
  const [host, setHost] = useState("127.0.0.1");
  const [port, setPort] = useState("25565");
  const [owners, setOwners] = useState("");
  const [locale, setLocale] = useState<"zh-CN" | "en">("zh-CN");
  const [submitting, setSubmitting] = useState(false);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const portNum = Number(port);
    if (
      name.trim() === "" ||
      host.trim() === "" ||
      !Number.isInteger(portNum) ||
      portNum < 1 ||
      portNum > 65535
    ) {
      toast(t("create.invalid"), "error");
      return;
    }
    setSubmitting(true);
    api
      .createPlayer({
        name: name.trim(),
        host: host.trim(),
        port: portNum,
        owners: owners
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
        locale,
      })
      .then(() => {
        toast(t("toast.created"));
        onCreated();
      })
      .catch((err: unknown) => {
        const message = err instanceof ApiError ? err.message : String(err);
        toast(t("toast.fetchError", { message }), "error");
      })
      .finally(() => {
        setSubmitting(false);
      });
  };

  return (
    <div
      className="modal-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="modal" onSubmit={submit}>
        <h2>{t("create.title")}</h2>
        <label>
          {t("create.name")}
          <input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
            autoFocus
          />
        </label>
        <label>
          {t("create.host")}
          <input
            value={host}
            onChange={(e) => {
              setHost(e.target.value);
            }}
          />
        </label>
        <label>
          {t("create.port")}
          <input
            value={port}
            inputMode="numeric"
            onChange={(e) => {
              setPort(e.target.value);
            }}
          />
        </label>
        <label>
          {t("create.owners")}
          <input
            value={owners}
            placeholder={t("create.ownersHint")}
            onChange={(e) => {
              setOwners(e.target.value);
            }}
          />
        </label>
        <label>
          {t("create.locale")}
          <select
            value={locale}
            onChange={(e) => {
              setLocale(e.target.value === "en" ? "en" : "zh-CN");
            }}
          >
            <option value="zh-CN">简体中文</option>
            <option value="en">English</option>
          </select>
        </label>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? t("common.loading") : t("create.submit")}
          </button>
        </div>
      </form>
    </div>
  );
}
