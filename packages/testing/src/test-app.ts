import { FakeBroadcast } from "@tamarak/laravel-ts-broadcast";
import {
  FakeClock,
  FakeEvents,
  FakeFeature,
  FakeHttp,
  FakeMail,
  FakeProcess,
  FakeQueue,
  MemoryLogger,
  MemoryTracer,
  bootApp,
  issueApiToken,
  type AnyAppDefinition,
  type BootedApp,
  type Duration,
  type IssueApiTokenOptions,
  type RuntimeAdapter,
  type SignedUrlOptions,
} from "@tamarak/laravel-ts-core";
import type { FactoryDefinition } from "@tamarak/laravel-ts-db";
import { createCsrfToken, createHttpApplication, SessionStore, SESSION_COOKIE_NAME, type HttpApplication } from "@tamarak/laravel-ts-http";
import { FakeNotifications } from "@tamarak/laravel-ts-notifications";
import { FakeSearch } from "@tamarak/laravel-ts-search";
import { FakeSocial } from "@tamarak/laravel-ts-social";
import { FakeStorage, RuntimeStorageManager } from "@tamarak/laravel-ts-storage";
import { FakeWorkflows } from "@tamarak/laravel-ts-workflow";
import { TestResponse } from "./test-response.js";

export interface TestAppOptions<TEnvSchema extends any, TDb = any> {
  readonly adapter: Omit<RuntimeAdapter<any, TDb>, "clock">;
  readonly initialTime?: Date;
  readonly enforceCsrf?: boolean;
  readonly assertHasRow?: (db: TDb, table: string, where: Record<string, unknown>) => Promise<boolean> | boolean;
  readonly cleanup?: () => Promise<void> | void;
}

export class TestApp<TEnv = any, TDb = any, TServices = any, TUser = any> {
  private readonly cookies = new Map<string, string>();
  private actingUser: TUser | null = null;
  private bearerToken: string | null = null;
  private csrfEnabled: boolean;

  constructor(
    public readonly booted: BootedApp<TEnv, TDb, TServices, TUser>,
    public readonly http: HttpApplication<TEnv, TDb, TServices, TUser>,
    public readonly clock: FakeClock,
    private readonly options: TestAppOptions<any, TDb>,
  ) {
    this.csrfEnabled = options.enforceCsrf ?? false;
  }

  get db(): TDb {
    return this.booted.db;
  }

  actingAs(user: TUser): this {
    this.actingUser = user;
    return this;
  }

  async issueToken(user: TUser, options?: IssueApiTokenOptions): Promise<string> {
    const id = (user as { id?: number | string }).id;
    if (id === undefined) {
      throw new Error("Cannot issue token for user without id.");
    }
    return issueApiToken(this.booted.appKey, this.clock, id, options);
  }

  withToken(token: string): this {
    this.bearerToken = token;
    return this;
  }

  clearToken(): this {
    this.bearerToken = null;
    return this;
  }

  withCsrf(enabled = true): this {
    this.csrfEnabled = enabled;
    return this;
  }

  withoutCsrf(): this {
    this.csrfEnabled = false;
    return this;
  }

  travel(duration: Duration): this {
    this.clock.travel(duration);
    return this;
  }

  freezeTime(at: Date): this {
    this.clock.freeze(at);
    return this;
  }

  fakeQueue(): FakeQueue {
    const fake = new FakeQueue();
    this.booted.queue = fake;
    return fake;
  }

  fakeMail(): FakeMail {
    const fake = new FakeMail();
    this.booted.mail = fake;
    return fake;
  }

  fakeEvents(): FakeEvents {
    const fake = new FakeEvents();
    this.booted.events = fake;
    return fake;
  }

  fakeHttp(): FakeHttp {
    const fake = new FakeHttp(this.clock);
    this.booted.http = fake.asClient();
    return fake;
  }

  fakeStorage(diskName = "local"): FakeStorage {
    const fake = new FakeStorage(this.booted.appKey, this.clock, diskName);
    if (this.booted.storage instanceof RuntimeStorageManager) {
      this.booted.storage.register(diskName, fake);
    } else {
      const manager = new RuntimeStorageManager(diskName);
      manager.register(diskName, fake);
      this.booted.storage = manager;
    }
    return fake;
  }

  fakeNotifications(): FakeNotifications {
    const fake = new FakeNotifications();
    this.booted.notifications = fake;
    return fake;
  }

  fakeFeature(): FakeFeature {
    const pkgFeatures = (this.booted.definition.packages ?? []).flatMap((p) => p.features ?? []);
    const fake = new FakeFeature(
      this.clock,
      () => this.booted.createAppContext(),
      [...pkgFeatures, ...(this.booted.definition.features ?? [])],
    );
    this.booted.features = fake;
    return fake;
  }

  fakeWorkflows(): FakeWorkflows {
    const pkgWorkflows = (this.booted.definition.packages ?? []).flatMap((p) => p.workflows ?? []);
    const fake = new FakeWorkflows({
      clock: this.clock,
      getContext: () => this.booted.createAppContext(),
      workflows: [...pkgWorkflows, ...(this.booted.definition.workflows ?? [])],
    });
    this.booted.workflows = fake;
    return fake;
  }

  fakeLogger(): MemoryLogger {
    const fake = new MemoryLogger(this.clock);
    this.booted.logger = fake;
    return fake;
  }

  fakeTracer(): MemoryTracer {
    const fake = new MemoryTracer(this.clock);
    this.booted.tracer = fake;
    return fake;
  }

  fakeBroadcast(): FakeBroadcast {
    const fake = new FakeBroadcast();
    this.booted.broadcast = fake;
    return fake;
  }

  fakeProcess(): FakeProcess {
    const fake = new FakeProcess();
    this.booted.process = fake;
    return fake;
  }

  fakeSearch(): FakeSearch {
    const fake = new FakeSearch();
    this.booted.search = fake;
    return fake;
  }

  fakeSocial(): FakeSocial {
    return new FakeSocial();
  }

  swap<K extends keyof TServices>(key: K, implementation: TServices[K]): this {
    this.booted.swap(key, implementation);
    return this;
  }

  async create<TTable, TInsert, TSelect>(
    factory: FactoryDefinition<TTable, TInsert, TSelect>,
    overrides?: Partial<TInsert>,
    states?: readonly string[],
  ): Promise<TSelect> {
    return factory.create(this.booted.db, this.clock, overrides, states);
  }

  route(name: string, params?: Record<string, string | number>): string {
    return this.http.route(name, params);
  }

  signedUrl(pathAndQuery: string, options?: SignedUrlOptions): Promise<string> {
    return this.http.signedUrl(pathAndQuery, options);
  }

  async get(path: string, headers: Record<string, string> = {}): Promise<TestResponse> {
    return this.request("GET", path, undefined, headers);
  }

  async postForm(
    path: string,
    body: Record<string, string | number | boolean | null | undefined>,
    headers: Record<string, string> = {},
  ): Promise<TestResponse> {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(body)) {
      if (v !== undefined && v !== null) {
        form.set(k, String(v));
      } else if (v === null) {
        form.set(k, "");
      }
    }
    return this.request("POST", path, form.toString(), {
      "content-type": "application/x-www-form-urlencoded",
      ...headers,
    });
  }

  async postJson(
    path: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<TestResponse> {
    return this.request("POST", path, JSON.stringify(body), {
      "content-type": "application/json",
      accept: "application/json",
      ...headers,
    });
  }

  async patchJson(
    path: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ): Promise<TestResponse> {
    return this.request("PATCH", path, JSON.stringify(body), {
      "content-type": "application/json",
      accept: "application/json",
      ...headers,
    });
  }

  async delete(path: string, headers: Record<string, string> = {}): Promise<TestResponse> {
    return this.request("DELETE", path, undefined, {
      accept: "application/json",
      ...headers,
    });
  }

  async request(
    method: string,
    path: string,
    body?: string,
    headers: Record<string, string> = {},
  ): Promise<TestResponse> {
    const reqHeaders = new Headers(headers);
    const isApiPath = path.startsWith("/api/") || path === "/api" || path.includes("/api/");

    if (this.bearerToken && !reqHeaders.has("authorization")) {
      reqHeaders.set("authorization", `Bearer ${this.bearerToken}`);
    } else if (this.actingUser && isApiPath && !reqHeaders.has("authorization")) {
      const token = await this.issueToken(this.actingUser);
      reqHeaders.set("authorization", `Bearer ${token}`);
    }

    if (this.actingUser && !isApiPath) {
      await this.seedSessionForUser(this.actingUser);
    }

    if (!isApiPath && !this.csrfEnabled && ["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) {
      if (!reqHeaders.has("x-csrf-token")) {
        const token = await this.ensureCsrfToken();
        reqHeaders.set("x-csrf-token", token);
      }
    }

    if (!isApiPath && this.cookies.size > 0 && !reqHeaders.has("cookie")) {
      const cookieHeader = [...this.cookies.entries()]
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
        .join("; ");
      reqHeaders.set("cookie", cookieHeader);
    }

    const url = path.startsWith("http") ? path : `http://localhost${path.startsWith("/") ? path : `/${path}`}`;
    const response = await this.http.fetch(
      new Request(url, {
        method,
        headers: reqHeaders,
        body,
      }),
    );

    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const sc of setCookies) {
      const firstPart = sc.split(";")[0];
      if (!firstPart) continue;
      const eq = firstPart.indexOf("=");
      if (eq > 0) {
        const name = firstPart.slice(0, eq).trim();
        const val = decodeURIComponent(firstPart.slice(eq + 1).trim());
        this.cookies.set(name, val);
      }
    }

    return TestResponse.fromResponse(response);
  }

  async assertDatabaseHas(table: string, where: Record<string, unknown>): Promise<void> {
    if (!this.options.assertHasRow) {
      throw new Error("assertHasRow helper was not configured on TestApp.");
    }
    const found = await this.options.assertHasRow(this.booted.db, table, where);
    if (!found) {
      throw new Error(`Expected row in "${table}" matching ${JSON.stringify(where)}, but none found.`);
    }
  }

  async assertDatabaseMissing(table: string, where: Record<string, unknown>): Promise<void> {
    if (!this.options.assertHasRow) {
      throw new Error("assertHasRow helper was not configured on TestApp.");
    }
    const found = await this.options.assertHasRow(this.booted.db, table, where);
    if (found) {
      throw new Error(`Expected no row in "${table}" matching ${JSON.stringify(where)}, but found one.`);
    }
  }

  async close(): Promise<void> {
    await this.booted.drainBackground();
    if (this.options.cleanup) {
      await this.options.cleanup();
    }
  }

  private async ensureCsrfToken(): Promise<string> {
    const session = await SessionStore.fromCookie(this.booted.appKey, this.cookies.get(SESSION_COOKIE_NAME));
    if (!this.cookies.has(SESSION_COOKIE_NAME)) {
      const header = await session.toSetCookieHeader(this.booted.appKey);
      const rawVal = decodeURIComponent(header.split(";")[0]!.split("=")[1]!);
      this.cookies.set(SESSION_COOKIE_NAME, rawVal);
    }
    return createCsrfToken(this.booted.appKey, session);
  }

  private async seedSessionForUser(user: TUser): Promise<void> {
    const session = await SessionStore.fromCookie(this.booted.appKey, this.cookies.get(SESSION_COOKIE_NAME));
    const userId = (user as { id?: number | string }).id;
    if (userId !== undefined && session.userId !== userId) {
      session.setUserId(userId);
      const header = await session.toSetCookieHeader(this.booted.appKey);
      const rawVal = decodeURIComponent(header.split(";")[0]!.split("=")[1]!);
      this.cookies.set(SESSION_COOKIE_NAME, rawVal);
    }
  }
}

export async function createTestApp<
  TDb,
  TServices,
  TUser = any,
>(
  definition: AnyAppDefinition<any, TServices, TUser>,
  options: TestAppOptions<any, TDb>,
): Promise<TestApp<any, TDb, TServices, TUser>> {
  const clock = new FakeClock(options.initialTime);
  const booted = await bootApp(definition, {
    ...options.adapter,
    clock,
  });
  const http = createHttpApplication(booted);
  return new TestApp(booted, http, clock, options);
}
