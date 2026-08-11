/**
 * Web 控制台权限上下文：恢复 HttpOnly 会话、维护内存 CSRF，并提供管理员登录/游客模式。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  api,
  ApiError,
  setApiAccessDeniedHandler,
  setApiCsrfToken,
  type WebAuthSession,
} from "./api";
import { useFocusTrap } from "./use-focus-trap";
import { useToast } from "./views/Toast";

export type AuthStatus = "loading" | "guest" | "admin";

interface AuthContextValue {
  status: AuthStatus;
  isAdmin: boolean;
  busy: boolean;
  openLogin(): void;
  continueAsGuest(): void;
  login(password: string): Promise<boolean>;
  logout(): Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function authErrorMessage(error: unknown, t: ReturnType<typeof useTranslation>["t"]): string {
  if (error instanceof ApiError) {
    if (error.code === "auth.invalid-credentials") return t("auth.error.invalidPassword");
    if (error.code === "auth.rate-limited") return t("auth.error.rateLimited");
    return t("auth.error.request", { message: error.message });
  }
  return t("auth.error.request", { message: String(error) });
}

function csrfOf(session: WebAuthSession): string | undefined {
  return session.role === "admin" ? session.csrfToken : undefined;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [loginOpen, setLoginOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const applySession = useCallback((session: WebAuthSession) => {
    setApiCsrfToken(csrfOf(session));
    setStatus(session.role);
  }, []);

  const loseAdminAccess = useCallback(() => {
    setApiCsrfToken(undefined);
    setStatus("guest");
    setLoginError(t("auth.error.sessionExpired"));
    setLoginOpen(true);
  }, [t]);

  useEffect(() => {
    setApiAccessDeniedHandler(loseAdminAccess);
    return () => {
      setApiAccessDeniedHandler(undefined);
      setApiCsrfToken(undefined);
    };
  }, [loseAdminAccess]);

  useEffect(() => {
    let active = true;
    api
      .getAuthSession()
      .then((session) => {
        if (!active) return;
        applySession(session);
        setLoginOpen(session.role === "guest");
      })
      .catch((error: unknown) => {
        if (!active) return;
        setApiCsrfToken(undefined);
        setStatus("guest");
        setLoginError(authErrorMessage(error, t));
        setLoginOpen(true);
      });
    return () => {
      active = false;
    };
  }, [applySession, t]);

  const openLogin = useCallback(() => {
    setLoginError(null);
    setLoginOpen(true);
  }, []);

  const continueAsGuest = useCallback(() => {
    setApiCsrfToken(undefined);
    setStatus("guest");
    setLoginError(null);
    setLoginOpen(false);
  }, []);

  const login = useCallback(
    async (password: string): Promise<boolean> => {
      if (busyRef.current) return false;
      busyRef.current = true;
      setBusy(true);
      setLoginError(null);
      try {
        const session = await api.login(password);
        applySession(session);
        setLoginOpen(false);
        toast(t("auth.loginSuccess"));
        return true;
      } catch (error) {
        setApiCsrfToken(undefined);
        setStatus("guest");
        setLoginError(authErrorMessage(error, t));
        return false;
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [applySession, t, toast],
  );

  const logout = useCallback(async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await api.logout();
      setApiCsrfToken(undefined);
      setStatus("guest");
      setLoginError(null);
      setLoginOpen(true);
      toast(t("auth.logoutSuccess"));
    } catch (error) {
      toast(authErrorMessage(error, t), "error");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [t, toast]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      isAdmin: status === "admin",
      busy,
      openLogin,
      continueAsGuest,
      login,
      logout,
    }),
    [busy, continueAsGuest, login, logout, openLogin, status],
  );

  return (
    <AuthContext.Provider value={value}>
      {children}
      <LoginDialog
        open={loginOpen}
        busy={busy}
        error={loginError}
        onLogin={login}
        onGuest={continueAsGuest}
      />
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (value === null) throw new Error("useAuth 必须在 AuthProvider 内使用");
  return value;
}

function LoginDialog({
  open,
  busy,
  error,
  onLogin,
  onGuest,
}: {
  open: boolean;
  busy: boolean;
  error: string | null;
  onLogin: (password: string) => Promise<boolean>;
  onGuest: () => void;
}) {
  const { t } = useTranslation();
  const [password, setPassword] = useState("");
  const dialogRef = useFocusTrap<HTMLElement>(open);

  useEffect(() => {
    if (!open) setPassword("");
  }, [open]);

  if (!open) return null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (password === "" || busy) return;
    void onLogin(password).then((success) => {
      if (success) setPassword("");
    });
  };

  return (
    <div className="modal-overlay auth-overlay">
      <section
        ref={dialogRef}
        className="dialog auth-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="auth-dialog-title"
        aria-describedby="auth-dialog-description"
      >
        <header className="dialog-titlebar">
          <h2 id="auth-dialog-title">{t("auth.title")}</h2>
        </header>
        <p id="auth-dialog-description" className="auth-description">
          {t("auth.description")}
        </p>
        <form onSubmit={submit}>
          <label className="form-row auth-password-row">
            <span>{t("auth.password")}</span>
            <input
              type="password"
              value={password}
              maxLength={256}
              autoComplete="current-password"
              autoFocus
              disabled={busy}
              onChange={(event) => {
                setPassword(event.target.value);
              }}
            />
          </label>
          {error !== null ? (
            <p className="auth-error" role="status">
              {error}
            </p>
          ) : null}
          <div className="auth-actions">
            <button type="button" className="btn" disabled={busy} onClick={onGuest}>
              {t("auth.continueGuest")}
            </button>
            <button
              type="submit"
              className="btn btn-inverse"
              disabled={busy || password === ""}
            >
              {busy ? t("auth.loggingIn") : t("auth.login")}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
