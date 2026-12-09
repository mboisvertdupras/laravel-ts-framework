export class RawHtml {
  constructor(public readonly html: string) {}
  toString(): string {
    return this.html;
  }
}

export function rawHtml(html: string): RawHtml {
  return new RawHtml(html);
}

export function escapeHtml(value: unknown): string {
  if (value instanceof RawHtml) {
    return value.html;
  }
  const str = value === null || value === undefined ? "" : String(value);
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Fluent document `<head>` tag builder with automatic XSS escaping.
 */
export class HeadManager {
  private pageTitle = "";
  private titleTemplateFn?: (title: string) => string;
  private readonly keyedMeta = new Map<string, Record<string, string>>();
  private readonly unkeyedMeta: Array<Record<string, string>> = [];
  private readonly linkTags: Array<Record<string, string>> = [];
  private canonicalUrl?: string;

  title(value: string): this {
    this.pageTitle = value;
    return this;
  }

  titleTemplate(fn: (title: string) => string): this {
    this.titleTemplateFn = fn;
    return this;
  }

  meta(name: string, content: string): this {
    const key = name === "og:image" ? "og:image" : `meta:${name}`;
    this.keyedMeta.set(key, { name, content });
    return this;
  }

  property(property: string, content: string): this {
    const key = property === "og:image" ? "og:image" : `prop:${property}`;
    this.keyedMeta.set(key, { property, content });
    return this;
  }

  link(rel: string, href: string, extra: Record<string, string> = {}): this {
    this.linkTags.push({ rel, href, ...extra });
    return this;
  }

  canonical(url: string): this {
    this.canonicalUrl = url;
    return this;
  }

  renderHtml(): string {
    const parts: string[] = [];
    if (this.pageTitle) {
      const renderedTitle = this.titleTemplateFn ? this.titleTemplateFn(this.pageTitle) : this.pageTitle;
      parts.push(`<title>${escapeHtml(renderedTitle)}</title>`);
    }
    if (this.canonicalUrl) {
      parts.push(`<link rel="canonical" href="${escapeHtml(this.canonicalUrl)}">`);
    }
    for (const meta of this.keyedMeta.values()) {
      parts.push(`<meta ${serializeAttrs(meta)}>`);
    }
    for (const meta of this.unkeyedMeta) {
      parts.push(`<meta ${serializeAttrs(meta)}>`);
    }
    for (const link of this.linkTags) {
      parts.push(`<link ${serializeAttrs(link)}>`);
    }
    return parts.join("\n  ");
  }
}

export function renderBuiltInErrorPage(status: number, message: string, nonce?: string): string {
  const nonceAttr = nonce ? ` nonce="${escapeHtml(nonce)}"` : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${status} | ${escapeHtml(message)}</title>
  <style${nonceAttr}>
    body{font-family:system-ui,-apple-system,sans-serif;background:#09090b;color:#f4f4f5;display:grid;place-items:center;min-height:100vh;margin:0}
    main{text-align:center;padding:2rem}
    h1{font-size:2rem;margin:0 0 .5rem}
    p{color:#a1a1aa;margin:0}
  </style>
</head>
<body>
  <main>
    <h1>${status}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function serializeAttrs(attrs: Record<string, string>): string {
  return Object.entries(attrs)
    .map(([k, v]) => `${escapeHtml(k)}="${escapeHtml(v)}"`)
    .join(" ");
}

export type ViewLayoutFn = (content: string, headHtml: string) => string;

export function defineLayout(fn: ViewLayoutFn): ViewLayoutFn {
  return fn;
}

const defaultLayout: ViewLayoutFn = (content, headHtml) => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${headHtml}
</head>
<body>
${content}
</body>
</html>`;

/**
 * Renders an auto-escaped HTML template string or custom renderer into a `text/html` Response.
 * Use `{{ key }}` for HTML-escaped interpolation and `{{{ key }}}` for trusted raw HTML.
 */
export function view<TData extends Record<string, unknown> = Record<string, unknown>>(
  templateOrFn: string | ((data: TData, esc: typeof escapeHtml) => string),
  data: TData = {} as TData,
  options: {
    readonly head?: HeadManager;
    readonly layout?: ViewLayoutFn | false;
    readonly status?: number;
    readonly headers?: Record<string, string>;
  } = {},
): Response {
  const renderedBody =
    typeof templateOrFn === "function"
      ? templateOrFn(data, escapeHtml)
      : renderTemplateString(templateOrFn, data);

  const headHtml = options.head?.renderHtml() ?? "";
  const fullHtml =
    options.layout === false
      ? renderedBody
      : (options.layout ?? defaultLayout)(renderedBody, headHtml);

  return new Response(fullHtml, {
    status: options.status ?? 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...options.headers,
    },
  });
}

function renderTemplateString(template: string, data: Record<string, unknown>): string {
  const withRaw = template.replace(/\{\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}\}/g, (_m, pathKey: string) => {
    const val = lookupPath(data, pathKey);
    return val === undefined || val === null ? "" : String(val);
  });
  return withRaw.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, pathKey: string) => {
    const val = lookupPath(data, pathKey);
    return escapeHtml(val);
  });
}

function lookupPath(obj: Record<string, unknown>, dotted: string): unknown {
  let cursor: unknown = obj;
  for (const part of dotted.split(".")) {
    if (cursor && typeof cursor === "object" && part in cursor) {
      cursor = (cursor as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return cursor;
}
