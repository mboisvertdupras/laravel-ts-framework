import type { SQL } from "drizzle-orm";

export interface PaginationLinks {
  readonly first: string;
  readonly last: string;
  readonly prev: string | null;
  readonly next: string | null;
}

export interface PaginatedResult<T> {
  readonly data: T[];
  readonly meta: {
    readonly currentPage: number;
    readonly perPage: number;
    readonly total: number;
    readonly lastPage: number;
  };
  readonly links?: PaginationLinks;
}

export interface PaginateOptions<TWhere = SQL | undefined> {
  readonly where?: TWhere;
  readonly orderBy: readonly SQL[];
  readonly page?: number;
  readonly perPage?: number;
  readonly path?: string;
  readonly fragment?: string;
}

/**
 * Builds a pagination URL preserving query parameters and any `#fragment`.
 */
export function buildPaginationUrl(baseUrl: string, page: number, fragment?: string): string {
  const isRelative = !/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(baseUrl);
  const parsed = new URL(baseUrl, isRelative ? "http://localhost" : undefined);
  parsed.searchParams.set("page", String(page));
  if (fragment !== undefined) {
    parsed.hash = fragment ? (fragment.startsWith("#") ? fragment : `#${fragment}`) : "";
  }
  return isRelative ? `${parsed.pathname}${parsed.search}${parsed.hash}` : parsed.toString();
}

/**
 * Enforces deterministic ordering in TypeScript (`orderBy` is mandatory and non-empty).
 */
export async function paginateQuery<TRow>(
  options: {
    readonly page: number;
    readonly perPage: number;
    readonly orderBy: readonly SQL[];
    readonly path?: string;
    readonly fragment?: string;
    readonly count: () => Promise<number>;
    readonly fetchRows: (limit: number, offset: number) => Promise<TRow[]>;
  },
): Promise<PaginatedResult<TRow>> {
  if (options.orderBy.length === 0) {
    throw new Error("paginateQuery requires at least one orderBy clause for deterministic pagination.");
  }

  const page = Math.max(1, Math.floor(options.page));
  const perPage = Math.max(1, Math.min(100, Math.floor(options.perPage)));
  const offset = (page - 1) * perPage;

  const [total, data] = await Promise.all([
    options.count(),
    options.fetchRows(perPage, offset),
  ]);

  const lastPage = Math.max(1, Math.ceil(total / perPage));
  const links: PaginationLinks | undefined = options.path
    ? {
        first: buildPaginationUrl(options.path, 1, options.fragment),
        last: buildPaginationUrl(options.path, lastPage, options.fragment),
        prev: page > 1 ? buildPaginationUrl(options.path, page - 1, options.fragment) : null,
        next: page < lastPage ? buildPaginationUrl(options.path, page + 1, options.fragment) : null,
      }
    : undefined;

  return {
    data,
    meta: {
      currentPage: page,
      perPage,
      total,
      lastPage,
    },
    ...(links ? { links } : {}),
  };
}
