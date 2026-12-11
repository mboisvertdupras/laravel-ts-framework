import type { JsonSafe } from "@tamarak/laravel-ts-core";
import { inertia, type InertiaResponsePayload, type InferPageProps } from "@tamarak/laravel-ts-inertia";

export { inertia, type InertiaResponsePayload, type InferPageProps };

export interface RedirectResponsePayload {
  readonly kind: "redirect";
  readonly location: string;
  readonly status: 302 | 303;
  readonly isBack?: boolean;
  readonly flash?: Record<string, unknown>;
}

export interface JsonResponsePayload<T = unknown> {
  readonly kind: "json";
  readonly data: T;
  readonly status: number;
  readonly headers?: Record<string, string>;
}

export type HandlerResponse =
  | Response
  | InertiaResponsePayload<any>
  | RedirectResponsePayload
  | JsonResponsePayload<any>;

export function json<T>(
  data: JsonSafe<T>,
  status = 200,
  headers?: Record<string, string>,
): JsonResponsePayload<T> {
  return {
    kind: "json",
    data: data as T,
    status,
    headers,
  };
}

export const redirect = {
  to(location: string, status: 302 | 303 = 303, flash?: Record<string, unknown>): RedirectResponsePayload {
    return { kind: "redirect", location, status, flash };
  },
  back(fallback = "/", status: 302 | 303 = 303, flash?: Record<string, unknown>): RedirectResponsePayload {
    return { kind: "redirect", location: fallback, status, isBack: true, flash };
  },
};

export function html(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      ...headers,
    },
  });
}

const textEncoder = new TextEncoder();

/**
 * Web-Standard streaming response helper (chunked text/SSE), portable across Bun, Cloudflare Workers, Node, and Deno.
 */
export function stream(
  source: AsyncIterable<string | Uint8Array> | ReadableStream<Uint8Array>,
  options: { readonly status?: number; readonly contentType?: string; readonly headers?: Record<string, string> } = {},
): Response {
  const body =
    source instanceof ReadableStream
      ? source
      : new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              for await (const chunk of source) {
                controller.enqueue(typeof chunk === "string" ? textEncoder.encode(chunk) : chunk);
              }
              controller.close();
            } catch (err) {
              controller.error(err);
            }
          },
        });

  return new Response(body, {
    status: options.status ?? 200,
    headers: {
      "content-type": options.contentType ?? "text/plain; charset=utf-8",
      "cache-control": "no-cache",
      ...options.headers,
    },
  });
}
