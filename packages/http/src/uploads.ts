import { randomHex, type StorageManager } from "@tamarak/laravel-ts-core";

/**
 * Web-Standard uploaded file wrapper parsed from `multipart/form-data` requests.
 * Portable across Bun, Cloudflare Workers, Node.js, and Deno.
 */
export class UploadedFile {
  constructor(private readonly file: File) {}

  get originalName(): string {
    return this.file.name || "upload";
  }

  get size(): number {
    return this.file.size;
  }

  get mimeType(): string {
    return this.file.type || "application/octet-stream";
  }

  extension(): string {
    const name = this.originalName;
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || dot === name.length - 1) return "";
    return name.slice(dot + 1).toLowerCase();
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return this.file.arrayBuffer();
  }

  async bytes(): Promise<Uint8Array> {
    return new Uint8Array(await this.file.arrayBuffer());
  }

  async text(): Promise<string> {
    return this.file.text();
  }

  async store(storage: StorageManager, directory = "", diskName?: string): Promise<string> {
    const ext = this.extension();
    const generatedName = ext ? `${randomHex(16)}.${ext}` : randomHex(16);
    return this.storeAs(storage, directory, generatedName, diskName);
  }

  async storeAs(
    storage: StorageManager,
    directory: string,
    filename: string,
    diskName?: string,
  ): Promise<string> {
    const cleanDir = directory.replace(/^\/+|\/+$/g, "");
    const cleanName = filename.replace(/^\/+/, "");
    const targetPath = cleanDir ? `${cleanDir}/${cleanName}` : cleanName;
    const bytes = await this.bytes();
    await storage.disk(diskName).put(targetPath, bytes, { contentType: this.mimeType });
    return targetPath;
  }
}
