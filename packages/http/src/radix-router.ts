export interface RouteEntry<THandler = unknown> {
  readonly method: string;
  readonly path: string;
  readonly name?: string;
  readonly handler: THandler;
  readonly middleware: readonly string[];
  readonly group: "web" | "api";
  readonly isFallback?: boolean;
}

interface RadixNode<THandler> {
  segment: string;
  staticChildren: Map<string, RadixNode<THandler>>;
  paramChild?: RadixNode<THandler>;
  wildcardChild?: RadixNode<THandler>;
  handlers: Map<string, RouteEntry<THandler>>;
}

function createNode<THandler>(segment: string): RadixNode<THandler> {
  return {
    segment,
    staticChildren: new Map(),
    handlers: new Map(),
  };
}

export interface RouteMatch<THandler> {
  readonly entry: RouteEntry<THandler>;
  readonly params: Record<string, string>;
}

export type RouterLookupResult<THandler> =
  | { readonly kind: "matched"; readonly match: RouteMatch<THandler> }
  | { readonly kind: "method_not_allowed"; readonly allowedMethods: readonly string[]; readonly group: "web" | "api" }
  | { readonly kind: "not_found" };

export class RadixRouter<THandler = unknown> {
  private readonly root = createNode<THandler>("");
  private readonly namedRoutes = new Map<string, RouteEntry<THandler>>();
  private readonly allEntries: RouteEntry<THandler>[] = [];
  /** Parameter names per route, in path order. Routes of different methods may name the same position differently. */
  private readonly paramNames = new WeakMap<RouteEntry<THandler>, readonly string[]>();
  private webFallback: RouteEntry<THandler> | null = null;
  private apiFallback: RouteEntry<THandler> | null = null;

  add(entry: RouteEntry<THandler>): void {
    const method = entry.method.toUpperCase();
    const normalizedPath = normalizePath(entry.path);
    const segments = splitSegments(normalizedPath);

    let current = this.root;
    const names: string[] = [];
    for (const seg of segments) {
      if (seg.startsWith("*")) {
        names.push(seg.slice(1) || "wildcard");
        current.wildcardChild ??= createNode(seg);
        current = current.wildcardChild;
        break;
      }

      if (seg.startsWith(":")) {
        names.push(seg.slice(1));
        current.paramChild ??= createNode(seg);
        current = current.paramChild;
        continue;
      }

      let child = current.staticChildren.get(seg);
      if (!child) {
        child = createNode(seg);
        current.staticChildren.set(seg, child);
      }
      current = child;
    }

    const stored: RouteEntry<THandler> = { ...entry, method, path: normalizedPath };
    current.handlers.set(method, stored);
    this.paramNames.set(stored, names);
    this.allEntries.push(stored);
    if (stored.name) {
      this.namedRoutes.set(stored.name, stored);
    }
  }

  setFallback(entry: RouteEntry<THandler>): void {
    const normalized: RouteEntry<THandler> = {
      ...entry,
      method: "GET",
      path: normalizePath(entry.path),
      isFallback: true,
    };
    if (normalized.group === "api") {
      this.apiFallback = normalized;
    } else {
      this.webFallback = normalized;
    }
    if (normalized.name) {
      this.namedRoutes.set(normalized.name, normalized);
    }
  }

  match(method: string, pathname: string): RouterLookupResult<THandler> {
    const upperMethod = method.toUpperCase();
    const normalized = normalizePath(pathname);
    const segments = splitSegments(normalized);
    const values: string[] = [];
    const probe: MethodProbe = { allowed: new Set(), group: undefined };

    const entry = this.findEntry(this.root, segments, 0, upperMethod, values, probe);
    if (entry) {
      const params: Record<string, string> = {};
      const names = this.paramNames.get(entry) ?? [];
      for (let i = 0; i < names.length; i++) {
        params[names[i]!] = values[i]!;
      }
      return { kind: "matched", match: { entry, params } };
    }

    if (probe.allowed.size === 0) {
      if (upperMethod === "GET" || upperMethod === "HEAD") {
        if ((normalized === "/api" || normalized.startsWith("/api/")) && this.apiFallback) {
          return {
            kind: "matched",
            match: {
              entry: this.apiFallback,
              params: { fallback: normalized.replace(/^\/api\/?/, "") },
            },
          };
        }
        if (this.webFallback) {
          return {
            kind: "matched",
            match: {
              entry: this.webFallback,
              params: { fallback: normalized.replace(/^\/+/, "") },
            },
          };
        }
      }
      return { kind: "not_found" };
    }

    return {
      kind: "method_not_allowed",
      allowedMethods: [...probe.allowed].sort(),
      group: probe.group ?? "web",
    };
  }

  url(name: string, params: Record<string, string | number> = {}): string {
    const entry = this.namedRoutes.get(name);
    if (!entry) {
      throw new Error(`Named route "${name}" is not defined.`);
    }

    const used = new Set<string>();
    const segments = splitSegments(entry.path).map((seg) => {
      if (seg.startsWith(":")) {
        const key = seg.slice(1);
        const value = params[key];
        if (value === undefined) {
          throw new Error(`Missing required parameter "${key}" for route "${name}".`);
        }
        used.add(key);
        return encodeURIComponent(String(value));
      }
      if (seg.startsWith("*")) {
        const key = seg.slice(1) || "wildcard";
        const value = params[key];
        if (value !== undefined) {
          used.add(key);
          return String(value);
        }
      }
      return seg;
    });

    const base = segments.length === 0 ? "/" : `/${segments.join("/")}`;
    const query = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (!used.has(k) && v !== undefined) {
        query.set(k, String(v));
      }
    }
    const qs = query.toString();
    return qs ? `${base}?${qs}` : base;
  }

  list(): readonly RouteEntry<THandler>[] {
    const out = [...this.allEntries];
    if (this.apiFallback) out.push(this.apiFallback);
    if (this.webFallback) out.push(this.webFallback);
    return out;
  }

  /**
   * Walks the tree static -> param -> wildcard, backtracking, and returns the first node that has a handler for
   * the request method. Nodes on the path that have handlers for other methods only contribute to `probe`
   * (the 405 `Allow` union), so `GET /posts/:post` is reached even when `POST /posts/new` exists.
   * `values` collects the captured parameter values in path order.
   */
  private findEntry(
    node: RadixNode<THandler>,
    segments: readonly string[],
    index: number,
    method: string,
    values: string[],
    probe: MethodProbe,
  ): RouteEntry<THandler> | null {
    if (index === segments.length) {
      return resolveHandler(node, method, probe);
    }

    const seg = segments[index]!;
    const staticChild = node.staticChildren.get(seg);
    if (staticChild) {
      const found = this.findEntry(staticChild, segments, index + 1, method, values, probe);
      if (found) return found;
    }

    if (node.paramChild) {
      values.push(decodeURIComponent(seg));
      const found = this.findEntry(node.paramChild, segments, index + 1, method, values, probe);
      if (found) return found;
      values.pop();
    }

    if (node.wildcardChild) {
      const found = resolveHandler(node.wildcardChild, method, probe);
      if (found) {
        values.push(segments.slice(index).map(decodeURIComponent).join("/"));
        return found;
      }
    }

    return null;
  }
}

interface MethodProbe {
  readonly allowed: Set<string>;
  group: "web" | "api" | undefined;
}

/**
 * The handler a node has for `method`. `HEAD` takes the node's explicit `HEAD` route and otherwise its `GET`
 * route, so the same node answers `HEAD` and `GET` and backtracking sees the same candidates for both.
 * When the node matches the path but has no handler for the method, its methods are added to `probe`.
 */
function resolveHandler<THandler>(
  node: RadixNode<THandler>,
  method: string,
  probe: MethodProbe,
): RouteEntry<THandler> | null {
  if (node.handlers.size === 0) return null;

  const direct = node.handlers.get(method) ?? (method === "HEAD" ? node.handlers.get("GET") : undefined);
  if (direct) return direct;

  for (const known of node.handlers.keys()) {
    probe.allowed.add(known);
  }
  if (node.handlers.has("GET")) {
    probe.allowed.add("HEAD");
  }
  probe.group ??= node.handlers.values().next().value?.group;
  return null;
}

export function normalizePath(path: string): string {
  if (!path || path === "/") return "/";
  const withLeading = path.startsWith("/") ? path : `/${path}`;
  return withLeading.length > 1 && withLeading.endsWith("/") ? withLeading.slice(0, -1) : withLeading;
}

function splitSegments(path: string): string[] {
  if (path === "/") return [];
  return path.slice(1).split("/").filter(Boolean);
}
