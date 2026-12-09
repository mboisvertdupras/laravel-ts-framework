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
  paramChild?: { paramName: string; node: RadixNode<THandler> };
  wildcardChild?: { paramName: string; node: RadixNode<THandler> };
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
  private webFallback: RouteEntry<THandler> | null = null;
  private apiFallback: RouteEntry<THandler> | null = null;

  add(entry: RouteEntry<THandler>): void {
    const method = entry.method.toUpperCase();
    const normalizedPath = normalizePath(entry.path);
    const segments = splitSegments(normalizedPath);

    let current = this.root;
    for (const seg of segments) {
      if (seg.startsWith("*")) {
        const paramName = seg.slice(1) || "wildcard";
        if (!current.wildcardChild) {
          current.wildcardChild = { paramName, node: createNode(seg) };
        }
        current = current.wildcardChild.node;
        break;
      }

      if (seg.startsWith(":")) {
        const paramName = seg.slice(1);
        if (!current.paramChild) {
          current.paramChild = { paramName, node: createNode(seg) };
        }
        current = current.paramChild.node;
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
    const params: Record<string, string> = {};

    const node = this.findNode(this.root, segments, 0, params);
    if (!node || node.handlers.size === 0) {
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

    const direct = node.handlers.get(upperMethod);
    if (direct) {
      return { kind: "matched", match: { entry: direct, params } };
    }

    if (upperMethod === "HEAD") {
      const getHandler = node.handlers.get("GET");
      if (getHandler) {
        return { kind: "matched", match: { entry: getHandler, params } };
      }
    }

    const allowed = [...node.handlers.keys()];
    if (node.handlers.has("GET") && !allowed.includes("HEAD")) {
      allowed.push("HEAD");
    }
    const firstEntry = node.handlers.values().next().value;
    return { kind: "method_not_allowed", allowedMethods: allowed.sort(), group: firstEntry?.group ?? "web" };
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

  private findNode(
    node: RadixNode<THandler>,
    segments: readonly string[],
    index: number,
    params: Record<string, string>,
  ): RadixNode<THandler> | null {
    if (index === segments.length) {
      return node;
    }

    const seg = segments[index]!;
    const staticChild = node.staticChildren.get(seg);
    if (staticChild) {
      const matched = this.findNode(staticChild, segments, index + 1, params);
      if (matched && matched.handlers.size > 0) {
        return matched;
      }
    }

    if (node.paramChild) {
      const prev = params[node.paramChild.paramName];
      params[node.paramChild.paramName] = decodeURIComponent(seg);
      const matched = this.findNode(node.paramChild.node, segments, index + 1, params);
      if (matched && matched.handlers.size > 0) {
        return matched;
      }
      if (prev === undefined) {
        delete params[node.paramChild.paramName];
      } else {
        params[node.paramChild.paramName] = prev;
      }
    }

    if (node.wildcardChild) {
      params[node.wildcardChild.paramName] = segments.slice(index).map(decodeURIComponent).join("/");
      return node.wildcardChild.node;
    }

    return null;
  }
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
