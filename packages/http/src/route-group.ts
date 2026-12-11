import type { RouteEntry } from "./radix-router.js";

export type RouteHandler<TCtx = any> = (ctx: TCtx) => Promise<unknown> | unknown;

export interface ResourceHandlers<TCtx = any> {
  index?: RouteHandler<TCtx>;
  create?: RouteHandler<TCtx>;
  store?: RouteHandler<TCtx>;
  show?: RouteHandler<TCtx>;
  edit?: RouteHandler<TCtx>;
  update?: RouteHandler<TCtx>;
  destroy?: RouteHandler<TCtx>;
}

interface MutableRouteRecord {
  method: string;
  path: string;
  name?: string;
  handler: RouteHandler<any>;
  middleware: string[];
  group: "web" | "api";
}

export class RouteBuilder {
  private readonly records: MutableRouteRecord[];

  constructor(recordOrRecords: MutableRouteRecord | MutableRouteRecord[]) {
    this.records = Array.isArray(recordOrRecords) ? recordOrRecords : [recordOrRecords];
  }

  name(routeName: string): this {
    for (const rec of this.records) {
      rec.name = routeName;
    }
    return this;
  }

  middleware(...names: string[]): this {
    for (const rec of this.records) {
      rec.middleware.push(...names);
    }
    return this;
  }
}

export class ResourceRouteBuilder {
  constructor(
    private readonly records: readonly { action: keyof ResourceHandlers; record: MutableRouteRecord }[],
  ) {}

  middleware(
    middlewareName: string,
    options?: { readonly except?: readonly (keyof ResourceHandlers)[]; readonly only?: readonly (keyof ResourceHandlers)[] },
  ): this {
    for (const item of this.records) {
      if (options?.except?.includes(item.action)) continue;
      if (options?.only && !options.only.includes(item.action)) continue;
      item.record.middleware.push(middlewareName);
    }
    return this;
  }
}

export class RouteGroup<TCtx = any> {
  private readonly records: MutableRouteRecord[] = [];
  private fallbackRecord: MutableRouteRecord | null = null;

  constructor(
    private readonly kind: "web" | "api",
    private readonly prefix = "",
    private readonly inheritedMiddleware: readonly string[] = [],
  ) {}

  get(path: string, handler: RouteHandler<TCtx>): RouteBuilder {
    return this.add("GET", path, handler);
  }

  post(path: string, handler: RouteHandler<TCtx>): RouteBuilder {
    return this.add("POST", path, handler);
  }

  put(path: string, handler: RouteHandler<TCtx>): RouteBuilder {
    return this.add("PUT", path, handler);
  }

  patch(path: string, handler: RouteHandler<TCtx>): RouteBuilder {
    return this.add("PATCH", path, handler);
  }

  delete(path: string, handler: RouteHandler<TCtx>): RouteBuilder {
    return this.add("DELETE", path, handler);
  }

  any(path: string, handler: RouteHandler<TCtx>): RouteBuilder {
    const created = ["GET", "POST", "PUT", "PATCH", "DELETE"].map((method) => {
      const rec = this.createRecord(method, path, handler);
      this.records.push(rec);
      return rec;
    });
    return new RouteBuilder(created);
  }

  fallback(handler: RouteHandler<TCtx>): RouteBuilder {
    const rec = this.createRecord("GET", "*fallback", handler);
    this.fallbackRecord = rec;
    return new RouteBuilder(rec);
  }

  group(
    options: { prefix?: string; middleware?: readonly string[] },
    register: (group: RouteGroup<TCtx>) => void,
  ): void {
    const childPrefix = joinPaths(this.prefix, options.prefix ?? "");
    const childMiddleware = [...this.inheritedMiddleware, ...(options.middleware ?? [])];
    const child = new RouteGroup<TCtx>(this.kind, childPrefix, childMiddleware);
    register(child);
    this.records.push(...child.records);
  }

  resource(name: string, handlers: ResourceHandlers<TCtx>): ResourceRouteBuilder {
    const singular = name.endsWith("s") ? name.slice(0, -1) : name;
    const base = `/${name.replace(/^\/+/, "")}`;
    const paramPath = `${base}/:${singular}`;
    const created: { action: keyof ResourceHandlers; record: MutableRouteRecord }[] = [];

    const register = (action: keyof ResourceHandlers, method: string, path: string, handler?: RouteHandler<TCtx>) => {
      if (!handler) return;
      const rec = this.createRecord(method, path, handler, `${name}.${action}`);
      this.records.push(rec);
      created.push({ action, record: rec });
    };

    register("index", "GET", base, handlers.index);
    register("create", "GET", `${base}/create`, handlers.create);
    register("store", "POST", base, handlers.store);
    register("show", "GET", paramPath, handlers.show);
    register("edit", "GET", `${paramPath}/edit`, handlers.edit);
    register("update", "PUT", paramPath, handlers.update);
    register("update", "PATCH", paramPath, handlers.update);
    register("destroy", "DELETE", paramPath, handlers.destroy);

    return new ResourceRouteBuilder(created);
  }

  compile(): RouteEntry<RouteHandler<TCtx>>[] {
    return this.records.map((rec) => ({
      method: rec.method,
      path: rec.path,
      name: rec.name,
      handler: rec.handler,
      middleware: [...rec.middleware],
      group: rec.group,
    }));
  }

  compileFallback(): RouteEntry<RouteHandler<TCtx>> | null {
    if (!this.fallbackRecord) return null;
    const rec = this.fallbackRecord;
    return {
      method: "GET",
      path: rec.path,
      name: rec.name,
      handler: rec.handler,
      middleware: [...rec.middleware],
      group: rec.group,
      isFallback: true,
    };
  }

  private add(method: string, path: string, handler: RouteHandler<TCtx>): RouteBuilder {
    const rec = this.createRecord(method, path, handler);
    this.records.push(rec);
    return new RouteBuilder(rec);
  }

  private createRecord(
    method: string,
    path: string,
    handler: RouteHandler<TCtx>,
    name?: string,
  ): MutableRouteRecord {
    return {
      method,
      path: joinPaths(this.prefix, path),
      name,
      handler,
      middleware: [...this.inheritedMiddleware],
      group: this.kind,
    };
  }
}

function joinPaths(prefix: string, path: string): string {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const combined = `${cleanPrefix}${cleanPath}`;
  if (combined.length > 1 && combined.endsWith("/")) {
    return combined.slice(0, -1);
  }
  return combined || "/";
}
