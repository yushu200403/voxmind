/**
 * Web 控制台单管理员鉴权：
 * - 密码只从环境变量加载，启动时派生摘要；
 * - 管理员会话使用 HttpOnly Cookie，服务端仅保存 Token 哈希；
 * - 所有写请求同时校验会话与 CSRF，游客保持只读；
 * - 登录失败按来源地址限速，状态全部保存在进程内并有上限。
 */
import {
  createHash,
  randomBytes,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import type { Clock } from "@voxmind/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { apiError, type WebAuthConfig } from "./shared";

const COOKIE_NAME = "voxmind_admin_session";
const COOKIE_PATH = "/api/v1";
const CSRF_HEADER = "x-voxmind-csrf";
const PASSWORD_MIN_LENGTH = 12;
const PASSWORD_MAX_LENGTH = 256;
const DEFAULT_SESSION_HOURS = 12;
const MAX_SESSION_HOURS = 168;
const MAX_SESSIONS = 256;
const MAX_LOGIN_SOURCES = 1024;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_BLOCK_MS = 15 * 60_000;
const MAX_LOGIN_FAILURES = 5;
const MAX_CONCURRENT_LOGIN_CHECKS = 4;
const PRODUCTION_SCRYPT_N = 16_384;
const MIN_SCRYPT_N = 1024;
const MAX_SCRYPT_N = PRODUCTION_SCRYPT_N;

const LoginBodySchema = z.object({
  password: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

export interface WebAuthSessionView {
  role: "admin" | "guest";
  csrfToken?: string;
  expiresAt?: number;
}

interface AdminSession {
  csrfToken: string;
  createdAt: number;
  expiresAt: number;
}

interface LoginFailures {
  windowStartedAt: number;
  failures: number;
  blockedUntil: number;
  touchedAt: number;
}

export interface WebAuthHandle {
  /** true 表示已发送拒绝响应，调用方不得继续路由链。 */
  authorizeMutation(request: FastifyRequest, reply: FastifyReply): boolean;
  registerRoutes(app: FastifyInstance): void;
}

export class WebAuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebAuthConfigError";
  }
}

function parseBoolean(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new WebAuthConfigError(`${name} 必须是 true/false 或 1/0`);
}

function parseSessionHours(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_SESSION_HOURS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_SESSION_HOURS) {
    throw new WebAuthConfigError(
      `VOXMIND_WEB_SESSION_HOURS 必须是 1-${String(MAX_SESSION_HOURS)} 的整数`,
    );
  }
  return value;
}

function validatePassword(password: string | undefined): string {
  if (password === undefined || password === "") {
    throw new WebAuthConfigError("缺少 VOXMIND_WEB_PASSWORD，控制面拒绝启动");
  }
  if (password !== password.trim()) {
    throw new WebAuthConfigError("VOXMIND_WEB_PASSWORD 不能包含首尾空白");
  }
  if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    throw new WebAuthConfigError(
      `VOXMIND_WEB_PASSWORD 长度必须为 ${String(PASSWORD_MIN_LENGTH)}-${String(PASSWORD_MAX_LENGTH)} 个字符`,
    );
  }
  return password;
}

/**
 * 从明文创建仅含摘要的配置。生产入口与测试共用，返回值不保留明文。
 */
export function createWebAuthConfig(
  password: string,
  options?: { sessionHours?: number; trustProxy?: boolean; scryptN?: number },
): WebAuthConfig {
  const checked = validatePassword(password);
  const sessionHours = options?.sessionHours ?? DEFAULT_SESSION_HOURS;
  if (!Number.isInteger(sessionHours) || sessionHours < 1 || sessionHours > MAX_SESSION_HOURS) {
    throw new WebAuthConfigError(`sessionHours 必须是 1-${String(MAX_SESSION_HOURS)} 的整数`);
  }
  const scryptN = options?.scryptN ?? PRODUCTION_SCRYPT_N;
  if (
    !Number.isInteger(scryptN) ||
    scryptN < MIN_SCRYPT_N ||
    scryptN > MAX_SCRYPT_N ||
    (scryptN & (scryptN - 1)) !== 0
  ) {
    throw new WebAuthConfigError(
      `scryptN 必须是 ${String(MIN_SCRYPT_N)}-${String(MAX_SCRYPT_N)} 范围内的 2 次幂`,
    );
  }
  const salt = randomBytes(16);
  const hash = scryptSync(checked, salt, 32, { N: scryptN });
  return {
    passwordSalt: salt.toString("base64url"),
    passwordHash: hash.toString("base64url"),
    scryptN,
    sessionTtlMs: sessionHours * 60 * 60_000,
    trustProxy: options?.trustProxy ?? false,
  };
}

/** 从进程环境加载 Web 鉴权配置；不修改通用 AppConfig，避免被配置 API 返回。 */
export function loadWebAuthConfig(
  env: Readonly<Record<string, string | undefined>>,
): WebAuthConfig {
  const password = validatePassword(env["VOXMIND_WEB_PASSWORD"]);
  return createWebAuthConfig(password, {
    sessionHours: parseSessionHours(env["VOXMIND_WEB_SESSION_HOURS"]),
    trustProxy: parseBoolean("VOXMIND_WEB_TRUST_PROXY", env["VOXMIND_WEB_TRUST_PROXY"], false),
  });
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}

function constantTimeTextEqual(left: string, right: string): boolean {
  const leftHash = createHash("sha256").update(left, "utf8").digest();
  const rightHash = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftHash, rightHash);
}

function derivePassword(password: string, salt: Buffer, scryptN: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: scryptN }, (error, derivedKey) => {
      if (error !== null) {
        reject(error);
      } else {
        resolve(derivedKey);
      }
    });
  });
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf("=");
    if (separator <= 0 || trimmed.slice(0, separator) !== name) continue;
    const value = trimmed.slice(separator + 1);
    if (value === "") return undefined;
    try {
      return decodeURIComponent(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function secureRequest(request: FastifyRequest): boolean {
  return request.protocol === "https";
}

function sessionCookie(token: string, maxAgeSec: number, secure: boolean): string {
  return [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    `Path=${COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${String(maxAgeSec)}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

function clearSessionCookie(secure: boolean): string {
  return [
    `${COOKIE_NAME}=`,
    `Path=${COOKIE_PATH}`,
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

function noStore(reply: FastifyReply): void {
  void reply.header("cache-control", "no-store");
  void reply.header("pragma", "no-cache");
  void reply.header("vary", "Cookie");
}

function requestPath(request: FastifyRequest): string {
  const queryAt = request.url.indexOf("?");
  return queryAt === -1 ? request.url : request.url.slice(0, queryAt);
}

function csrfHeader(request: FastifyRequest): string | undefined {
  const raw = request.headers[CSRF_HEADER];
  return typeof raw === "string" && raw !== "" ? raw : undefined;
}

function isSafeMethod(method: string): boolean {
  return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

export function createWebAuth(config: WebAuthConfig, clock: Clock): WebAuthHandle {
  const sessions = new Map<string, AdminSession>();
  const loginFailures = new Map<string, LoginFailures>();
  const loginChecksBySource = new Map<string, number>();
  let activeLoginChecks = 0;
  const expectedHash = Buffer.from(config.passwordHash, "base64url");
  const passwordSalt = Buffer.from(config.passwordSalt, "base64url");

  const cleanupSessions = (now: number): void => {
    for (const [hash, session] of sessions) {
      if (session.expiresAt <= now) sessions.delete(hash);
    }
  };

  const sessionFor = (request: FastifyRequest): AdminSession | null => {
    const token = cookieValue(request.headers.cookie, COOKIE_NAME);
    if (token === undefined) return null;
    const hash = sha256(token);
    const session = sessions.get(hash);
    if (session === undefined) return null;
    if (session.expiresAt <= clock.now()) {
      sessions.delete(hash);
      return null;
    }
    return session;
  };

  const removeSession = (request: FastifyRequest): void => {
    const token = cookieValue(request.headers.cookie, COOKIE_NAME);
    if (token !== undefined) sessions.delete(sha256(token));
  };

  const cleanupLoginFailures = (now: number): void => {
    for (const [source, state] of loginFailures) {
      if (state.blockedUntil <= now && now - state.touchedAt > LOGIN_WINDOW_MS) {
        loginFailures.delete(source);
      }
    }
    if (loginFailures.size < MAX_LOGIN_SOURCES) return;
    const oldest = [...loginFailures.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt);
    for (const [source] of oldest.slice(0, loginFailures.size - MAX_LOGIN_SOURCES + 1)) {
      loginFailures.delete(source);
    }
  };

  const blockedFor = (source: string, now: number): number => {
    const state = loginFailures.get(source);
    return state === undefined ? 0 : Math.max(0, state.blockedUntil - now);
  };

  const recordLoginFailure = (source: string, now: number): number => {
    cleanupLoginFailures(now);
    const previous = loginFailures.get(source);
    const state: LoginFailures =
      previous === undefined || now - previous.windowStartedAt >= LOGIN_WINDOW_MS
        ? { windowStartedAt: now, failures: 0, blockedUntil: 0, touchedAt: now }
        : previous;
    state.failures += 1;
    state.touchedAt = now;
    if (state.failures >= MAX_LOGIN_FAILURES) {
      state.blockedUntil = now + LOGIN_BLOCK_MS;
    }
    loginFailures.set(source, state);
    return Math.max(0, state.blockedUntil - now);
  };

  const passwordMatches = async (password: string): Promise<boolean> => {
    const candidate = await derivePassword(password, passwordSalt, config.scryptN);
    return candidate.length === expectedHash.length && timingSafeEqual(candidate, expectedHash);
  };

  const acquireLoginCheck = (source: string): boolean => {
    if (activeLoginChecks >= MAX_CONCURRENT_LOGIN_CHECKS) return false;
    if ((loginChecksBySource.get(source) ?? 0) >= 1) return false;
    activeLoginChecks += 1;
    loginChecksBySource.set(source, 1);
    return true;
  };

  const releaseLoginCheck = (source: string): void => {
    activeLoginChecks = Math.max(0, activeLoginChecks - 1);
    loginChecksBySource.delete(source);
  };

  const makeSession = (): { token: string; session: AdminSession } => {
    const now = clock.now();
    cleanupSessions(now);
    if (sessions.size >= MAX_SESSIONS) {
      const oldest = [...sessions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (oldest !== undefined) sessions.delete(oldest[0]);
    }
    const token = randomBytes(32).toString("base64url");
    const session: AdminSession = {
      csrfToken: randomBytes(24).toString("base64url"),
      createdAt: now,
      expiresAt: now + config.sessionTtlMs,
    };
    sessions.set(sha256(token), session);
    return { token, session };
  };

  return {
    authorizeMutation(request, reply) {
      if (isSafeMethod(request.method)) return false;
      if (request.method === "POST" && requestPath(request) === `${COOKIE_PATH}/auth/login`) {
        return false;
      }
      noStore(reply);
      const session = sessionFor(request);
      if (session === null) {
        void apiError(reply, 403, "auth.read-only", "当前为游客只读模式，请先以管理员身份登录");
        return true;
      }
      const csrf = csrfHeader(request);
      if (csrf === undefined || !constantTimeTextEqual(csrf, session.csrfToken)) {
        void apiError(reply, 403, "auth.csrf", "管理员会话校验失败，请重新登录");
        return true;
      }
      return false;
    },

    registerRoutes(app) {
      app.get("/auth/session", (request, reply) => {
        noStore(reply);
        const session = sessionFor(request);
        if (session === null) {
          if (cookieValue(request.headers.cookie, COOKIE_NAME) !== undefined) {
            void reply.header("set-cookie", clearSessionCookie(secureRequest(request)));
          }
          const body: WebAuthSessionView = { role: "guest" };
          return reply.send(body);
        }
        const body: WebAuthSessionView = {
          role: "admin",
          csrfToken: session.csrfToken,
          expiresAt: session.expiresAt,
        };
        return reply.send(body);
      });

      app.post("/auth/login", async (request, reply) => {
        noStore(reply);
        const now = clock.now();
        const source = request.ip;
        const alreadyBlockedMs = blockedFor(source, now);
        if (alreadyBlockedMs > 0) {
          void reply.header("retry-after", String(Math.ceil(alreadyBlockedMs / 1000)));
          return apiError(reply, 429, "auth.rate-limited", "登录尝试过于频繁，请稍后再试");
        }

        if (!acquireLoginCheck(source)) {
          void reply.header("retry-after", "1");
          return apiError(reply, 429, "auth.rate-limited", "登录尝试过于频繁，请稍后再试");
        }

        try {
          const parsed = LoginBodySchema.safeParse(request.body);
          const password = parsed.success ? parsed.data.password : "";
          const matches = await passwordMatches(password);
          if (!parsed.success || !matches) {
            const blockedMs = recordLoginFailure(source, now);
            if (blockedMs > 0) {
              void reply.header("retry-after", String(Math.ceil(blockedMs / 1000)));
              return apiError(reply, 429, "auth.rate-limited", "登录尝试过于频繁，请稍后再试");
            }
            return apiError(reply, 401, "auth.invalid-credentials", "密码不正确");
          }

          loginFailures.delete(source);
          const { token, session } = makeSession();
          void reply.header(
            "set-cookie",
            sessionCookie(token, Math.floor(config.sessionTtlMs / 1000), secureRequest(request)),
          );
          const body: WebAuthSessionView = {
            role: "admin",
            csrfToken: session.csrfToken,
            expiresAt: session.expiresAt,
          };
          return reply.send(body);
        } finally {
          releaseLoginCheck(source);
        }
      });

      app.post("/auth/logout", (request, reply) => {
        noStore(reply);
        removeSession(request);
        void reply.header("set-cookie", clearSessionCookie(secureRequest(request)));
        return reply.status(204).send();
      });
    },
  };
}
