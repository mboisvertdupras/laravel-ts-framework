import {
  createSignedUrl,
  verifySignedUrl,
  type Clock,
  type Duration,
  type StorageDisk,
  type StorageManager,
  type StoragePutOptions,
  type StorageStat,
} from "@tamarak/laravel-ts-core";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toBytes(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? textEncoder.encode(data) : new Uint8Array(data);
}

export interface StoredFileEntry {
  readonly bytes: Uint8Array;
  readonly contentType?: string;
}

export function createStorageTemporaryUrl(
  appKey: string,
  clock: Clock,
  diskName: string,
  path: string,
  expiresIn: Duration,
  baseUrl = "http://localhost",
): Promise<string> {
  const cleanPath = path.replace(/^\/+/, "");
  return createSignedUrl(appKey, clock, `/_storage/${encodeURIComponent(diskName)}/${cleanPath}`, {
    expiresIn,
    baseUrl,
  });
}

export function verifyStorageTemporaryUrl(appKey: string, clock: Clock, requestUrl: string): Promise<boolean> {
  return verifySignedUrl(appKey, clock, requestUrl);
}

/**
 * Portable in-memory StorageDisk driven by injected `appKey` and `Clock`.
 */
export class MemoryStorageDisk implements StorageDisk {
  protected readonly files = new Map<string, StoredFileEntry>();

  constructor(
    public readonly name: string,
    protected readonly appKey: string,
    protected readonly clock: Clock,
    protected readonly baseUrl?: string,
  ) {}

  async put(path: string, data: string | Uint8Array, options?: StoragePutOptions): Promise<void> {
    this.files.set(normalizeStoragePath(path), {
      bytes: toBytes(data),
      contentType: options?.contentType,
    });
  }

  async get(path: string): Promise<Uint8Array | null> {
    const entry = this.files.get(normalizeStoragePath(path));
    return entry ? new Uint8Array(entry.bytes) : null;
  }

  async getText(path: string): Promise<string | null> {
    const bytes = await this.get(path);
    return bytes ? textDecoder.decode(bytes) : null;
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(normalizeStoragePath(path));
  }

  async delete(path: string): Promise<boolean> {
    return this.files.delete(normalizeStoragePath(path));
  }

  async list(prefix = ""): Promise<string[]> {
    const clean = normalizeStoragePath(prefix);
    return [...this.files.keys()].filter((k) => k.startsWith(clean)).sort();
  }

  temporaryUrl(path: string, expiresIn: Duration): Promise<string> {
    return createStorageTemporaryUrl(this.appKey, this.clock, this.name, path, expiresIn, this.baseUrl);
  }

  async stat(path: string): Promise<StorageStat | null> {
    const entry = this.files.get(normalizeStoragePath(path));
    if (!entry) return null;
    return {
      size: entry.bytes.byteLength,
      contentType: entry.contentType,
    };
  }

  async deleteDirectory(dirPath: string): Promise<boolean> {
    const clean = normalizeStoragePath(dirPath).replace(/\/+$/, "");
    if (!clean) return false;
    // If `dirPath` points directly to a regular file, leave files alone (Go #242).
    if (this.files.has(clean)) {
      return false;
    }
    const prefix = `${clean}/`;
    let deleted = false;
    for (const key of [...this.files.keys()]) {
      if (key.startsWith(prefix)) {
        this.files.delete(key);
        deleted = true;
      }
    }
    return deleted;
  }
}

/**
 * Test fake StorageDisk exposing expressive file assertions.
 */
export class FakeStorage extends MemoryStorageDisk {
  constructor(appKey = "test-storage-key-minimum-16", clock: Clock, name = "fake") {
    super(name, appKey, clock);
  }

  assertExists(path: string): void {
    const normalized = normalizeStoragePath(path);
    if (!this.files.has(normalized)) {
      throw new Error(`Expected file [${normalized}] to exist on storage disk [${this.name}].`);
    }
  }

  assertMissing(path: string): void {
    const normalized = normalizeStoragePath(path);
    if (this.files.has(normalized)) {
      throw new Error(`Expected file [${normalized}] to be missing on storage disk [${this.name}].`);
    }
  }

  assertCount(expected: number): void {
    if (this.files.size !== expected) {
      throw new Error(`Expected ${expected} file(s) on storage disk [${this.name}], found ${this.files.size}.`);
    }
  }

  assertEmpty(): void {
    this.assertCount(0);
  }
}

const RUNTIME_STORAGE_MANAGER_BRAND = Symbol.for("@tamarak/laravel-ts-storage.RuntimeStorageManager");

export class RuntimeStorageManager implements StorageManager {
  readonly [RUNTIME_STORAGE_MANAGER_BRAND] = true;
  private readonly disks = new Map<string, StorageDisk>();

  static [Symbol.hasInstance](instance: unknown): boolean {
    return Boolean(instance && typeof instance === "object" && RUNTIME_STORAGE_MANAGER_BRAND in instance);
  }

  constructor(private defaultDiskName = "local") {}

  register(name: string, disk: StorageDisk): this {
    this.disks.set(name, disk);
    return this;
  }

  setDefault(name: string): this {
    this.defaultDiskName = name;
    return this;
  }

  disk(name = this.defaultDiskName): StorageDisk {
    const found = this.disks.get(name);
    if (!found) {
      throw new Error(`Storage disk [${name}] is not registered.`);
    }
    return found;
  }

  put(path: string, data: string | Uint8Array, options?: StoragePutOptions) {
    return this.disk().put(path, data, options);
  }
  get(path: string) {
    return this.disk().get(path);
  }
  getText(path: string) {
    return this.disk().getText(path);
  }
  exists(path: string) {
    return this.disk().exists(path);
  }
  delete(path: string) {
    return this.disk().delete(path);
  }
  list(prefix?: string) {
    return this.disk().list(prefix);
  }
  temporaryUrl(path: string, expiresIn: Duration) {
    return this.disk().temporaryUrl(path, expiresIn);
  }
  stat(path: string) {
    return this.disk().stat?.(path) ?? Promise.resolve(null);
  }
  deleteDirectory(dirPath: string) {
    return this.disk().deleteDirectory?.(dirPath) ?? Promise.resolve(false);
  }
}

export interface S3FetchClientLike {
  putObject(key: string, body: Uint8Array, contentType?: string): Promise<void>;
  getObject(key: string): Promise<Uint8Array | null>;
  headObject(key: string): Promise<boolean>;
  deleteObject(key: string): Promise<void>;
  listObjects(prefix?: string): Promise<string[]>;
}

/**
 * Portable S3-compatible disk adapter parameterized by a fetch/S3 client and Clock.
 */
export class S3FetchStorageDisk implements StorageDisk {
  constructor(
    public readonly name: string,
    private readonly client: S3FetchClientLike,
    private readonly appKey: string,
    private readonly clock: Clock,
    private readonly baseUrl?: string,
  ) {}

  async put(path: string, data: string | Uint8Array, options?: StoragePutOptions): Promise<void> {
    await this.client.putObject(normalizeStoragePath(path), toBytes(data), options?.contentType);
  }

  async get(path: string): Promise<Uint8Array | null> {
    return this.client.getObject(normalizeStoragePath(path));
  }

  async getText(path: string): Promise<string | null> {
    const bytes = await this.get(path);
    return bytes ? textDecoder.decode(bytes) : null;
  }

  async exists(path: string): Promise<boolean> {
    return this.client.headObject(normalizeStoragePath(path));
  }

  async delete(path: string): Promise<boolean> {
    const existed = await this.exists(path);
    await this.client.deleteObject(normalizeStoragePath(path));
    return existed;
  }

  async list(prefix?: string): Promise<string[]> {
    return this.client.listObjects(prefix ? normalizeStoragePath(prefix) : undefined);
  }

  temporaryUrl(path: string, expiresIn: Duration): Promise<string> {
    return createStorageTemporaryUrl(this.appKey, this.clock, this.name, path, expiresIn, this.baseUrl);
  }

  async stat(path: string): Promise<StorageStat | null> {
    const data = await this.get(path);
    if (!data) return null;
    return { size: data.byteLength };
  }

  async deleteDirectory(dirPath: string): Promise<boolean> {
    const clean = normalizeStoragePath(dirPath).replace(/\/+$/, "");
    if (!clean) return false;
    const prefix = `${clean}/`;
    const keys = await this.list(prefix);
    if (keys.length === 0) return false;
    for (const key of keys) {
      await this.client.deleteObject(key);
    }
    return true;
  }
}

export * from "./sigv4.js";

function normalizeStoragePath(path: string): string {
  return path.replace(/^\/+/, "");
}
