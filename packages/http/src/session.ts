import { randomHex, type ValidationErrorMap } from "@tamarak/laravel-ts-core";
import { sealCookieValue, serializeCookie, unsealCookieValue } from "./cookies.js";

export const SESSION_COOKIE_NAME = "laravel_session";

/** How long an idle session lasts when `SESSION_LIFETIME` is not set, in minutes. */
export const DEFAULT_SESSION_LIFETIME_MINUTES = 120;

/**
 * The `Max-Age`, in seconds, of the session cookie: `SESSION_LIFETIME` minutes (a positive number, default 120),
 * or `undefined` when `SESSION_EXPIRE_ON_CLOSE` is on (`true`, `1`, `yes`, `on`) so the cookie ends with the browser session.
 */
export function resolveSessionMaxAge(env: unknown): number | undefined {
  const values = (env ?? {}) as Record<string, unknown>;
  const closing = values.SESSION_EXPIRE_ON_CLOSE;
  if (closing === true || (typeof closing === "string" && /^(true|1|yes|on)$/i.test(closing.trim()))) {
    return undefined;
  }
  const raw = values.SESSION_LIFETIME;
  const minutes = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
  const lifetime = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_SESSION_LIFETIME_MINUTES;
  return Math.max(1, Math.floor(lifetime * 60));
}

export interface SessionPayload {
  id: string;
  csrfToken: string;
  userId?: number | string;
  data: Record<string, unknown>;
  flashNew: Record<string, unknown>;
  flashOld: Record<string, unknown>;
  errors?: ValidationErrorMap;
}

export interface SessionDriver {
  readonly name: string;
  read(sessionId: string): Promise<SessionPayload | null> | SessionPayload | null;
  write(sessionId: string, payload: SessionPayload, lastActivityUnix: number): Promise<void> | void;
  destroy(sessionId: string): Promise<void> | void;
}

export class MemorySessionDriver implements SessionDriver {
  readonly name = "memory";
  private readonly store = new Map<string, SessionPayload>();

  read(sessionId: string): SessionPayload | null {
    const raw = this.store.get(sessionId);
    return raw ? (JSON.parse(JSON.stringify(raw)) as SessionPayload) : null;
  }

  write(sessionId: string, payload: SessionPayload): void {
    this.store.set(sessionId, JSON.parse(JSON.stringify(payload)) as SessionPayload);
  }

  destroy(sessionId: string): void {
    this.store.delete(sessionId);
  }
}

export class DatabaseSessionDriver implements SessionDriver {
  readonly name = "database";

  constructor(
    private readonly ops: {
      readRow(id: string): Promise<{ payload: string } | null> | { payload: string } | null;
      upsertRow(row: {
        id: string;
        userId: number | null;
        payload: string;
        lastActivity: number;
      }): Promise<void> | void;
      deleteRow(id: string): Promise<void> | void;
    },
  ) {}

  async read(sessionId: string): Promise<SessionPayload | null> {
    const row = await this.ops.readRow(sessionId);
    if (!row) return null;
    try {
      return JSON.parse(row.payload) as SessionPayload;
    } catch {
      return null;
    }
  }

  async write(sessionId: string, payload: SessionPayload, lastActivityUnix: number): Promise<void> {
    const numericUserId = typeof payload.userId === "number" ? payload.userId : null;
    await this.ops.upsertRow({
      id: sessionId,
      userId: numericUserId,
      payload: JSON.stringify(payload),
      lastActivity: lastActivityUnix,
    });
  }

  async destroy(sessionId: string): Promise<void> {
    await this.ops.deleteRow(sessionId);
  }
}

export class SessionStore {
  private dirty = false;
  private previousIdToDestroy: string | null = null;

  private constructor(
    private readonly payload: SessionPayload,
    private readonly driver?: SessionDriver,
  ) {}

  static async fromCookie(
    appKey: string,
    cookieValue: string | undefined,
    driver?: SessionDriver,
  ): Promise<SessionStore> {
    if (cookieValue) {
      const decrypted = await unsealCookieValue(appKey, SESSION_COOKIE_NAME, cookieValue);
      if (decrypted) {
        if (driver) {
          const stored = await driver.read(decrypted);
          if (stored) {
            return new SessionStore(
              {
                id: stored.id || decrypted,
                csrfToken: stored.csrfToken || randomHex(20),
                userId: stored.userId,
                data: stored.data ?? {},
                flashNew: {},
                flashOld: stored.flashNew ?? {},
                errors: stored.errors,
              },
              driver,
            );
          }
        } else {
          try {
            const parsed = JSON.parse(decrypted) as SessionPayload;
            return new SessionStore({
              id: parsed.id || randomHex(16),
              csrfToken: parsed.csrfToken || randomHex(20),
              userId: parsed.userId,
              data: parsed.data ?? {},
              flashNew: {},
              flashOld: parsed.flashNew ?? {},
              errors: parsed.errors,
            });
          } catch {
            // Fall through to fresh session on tampered/corrupted payload.
          }
        }
      }
    }

    const freshStore = new SessionStore(
      {
        id: randomHex(16),
        csrfToken: randomHex(20),
        data: {},
        flashNew: {},
        flashOld: {},
      },
      driver,
    );
    if (cookieValue) {
      // Mint a fresh session cookie when the incoming cookie cannot be resolved in the store.
      freshStore.dirty = true;
    }
    return freshStore;
  }

  get id(): string {
    return this.payload.id;
  }

  get csrfToken(): string {
    return this.payload.csrfToken;
  }

  get userId(): number | string | undefined {
    return this.payload.userId;
  }

  setUserId(userId: number | string | undefined): void {
    this.payload.userId = userId;
    this.dirty = true;
  }

  regenerate(): void {
    this.previousIdToDestroy = this.payload.id;
    this.payload.id = randomHex(16);
    this.payload.csrfToken = randomHex(20);
    this.dirty = true;
  }

  invalidate(): void {
    this.previousIdToDestroy = this.payload.id;
    this.payload.id = randomHex(16);
    this.payload.csrfToken = randomHex(20);
    this.payload.userId = undefined;
    this.payload.data = {};
    this.payload.flashNew = {};
    this.payload.flashOld = {};
    this.dirty = true;
  }

  get<T = unknown>(key: string): T | undefined {
    if (key in this.payload.flashNew) {
      return this.payload.flashNew[key] as T;
    }
    if (key in this.payload.flashOld) {
      return this.payload.flashOld[key] as T;
    }
    return this.payload.data[key] as T | undefined;
  }

  pull<T = unknown>(key: string): T | undefined {
    const val = this.get<T>(key);
    delete this.payload.data[key];
    delete this.payload.flashNew[key];
    delete this.payload.flashOld[key];
    this.dirty = true;
    return val;
  }

  put(key: string, value: unknown): void {
    this.payload.data[key] = value;
    this.dirty = true;
  }

  flash(key: string, value: unknown): void {
    this.payload.flashNew[key] = value;
    this.dirty = true;
  }

  flashErrors(errors: ValidationErrorMap): void {
    this.payload.flashNew.errors = errors;
    this.dirty = true;
  }

  getErrors(): ValidationErrorMap | undefined {
    return (this.payload.flashOld.errors ?? this.payload.flashNew.errors) as ValidationErrorMap | undefined;
  }

  hasChanges(): boolean {
    return (
      this.dirty ||
      Object.keys(this.payload.flashOld).length > 0 ||
      Object.keys(this.payload.flashNew).length > 0
    );
  }

  async toSetCookieHeader(
    appKey: string,
    nowUnixSeconds = Math.floor(Date.now() / 1_000),
    maxAge?: number,
  ): Promise<string> {
    const toPersist: SessionPayload = {
      id: this.payload.id,
      csrfToken: this.payload.csrfToken,
      userId: this.payload.userId,
      data: this.payload.data,
      flashNew: this.payload.flashNew,
      flashOld: {},
    };

    if (this.driver) {
      if (this.previousIdToDestroy && this.previousIdToDestroy !== this.payload.id) {
        await this.driver.destroy(this.previousIdToDestroy);
        this.previousIdToDestroy = null;
      }
      await this.driver.write(this.payload.id, toPersist, nowUnixSeconds);
      const sealedId = await sealCookieValue(appKey, SESSION_COOKIE_NAME, this.payload.id);
      return serializeCookie(SESSION_COOKIE_NAME, sealedId, {
        httpOnly: true,
        sameSite: "Lax",
        maxAge,
      });
    }

    const sealed = await sealCookieValue(appKey, SESSION_COOKIE_NAME, JSON.stringify(toPersist));
    return serializeCookie(SESSION_COOKIE_NAME, sealed, {
      httpOnly: true,
      sameSite: "Lax",
      maxAge,
    });
  }
}
