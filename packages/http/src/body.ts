/** Seconds a request body may go without sending more bytes before reading it fails with a `408`. */
export const DEFAULT_BODY_TIMEOUT_SECONDS = 60;

/** Thrown when a request body stops arriving for longer than `SERVER_BODY_TIMEOUT`. */
export class RequestBodyTimeoutError extends Error {
  constructor() {
    super("The request body took too long to arrive.");
    this.name = "RequestBodyTimeoutError";
  }
}

/**
 * `SERVER_BODY_TIMEOUT` in milliseconds: seconds from the app env (fractions allowed), `60` when unset or invalid,
 * and `0` to disable.
 */
export function resolveBodyTimeoutMs(env: unknown): number {
  const raw = (env as Record<string, unknown> | null | undefined)?.SERVER_BODY_TIMEOUT;
  const seconds = raw === undefined || raw === null || raw === "" ? NaN : Number(raw);
  return (Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_BODY_TIMEOUT_SECONDS) * 1_000;
}

/**
 * Reads a request body whole. With a positive `timeoutMs`, a read that gets no bytes for that long throws
 * {@link RequestBodyTimeoutError}: the timer restarts with every chunk, so a slow upload that keeps sending is fine
 * and a client that stalls is not. `0` waits indefinitely. The stalled stream is left alone rather than cancelled,
 * because cancelling a Node request stream destroys its socket, and the `408` still has to reach the client.
 */
export async function readRequestBody(request: Request, timeoutMs: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!request.body) return new Uint8Array();
  if (timeoutMs <= 0) return new Uint8Array(await request.arrayBuffer());

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<"stalled">((resolve) => {
      timer = setTimeout(() => resolve("stalled"), timeoutMs);
    });

    const next = reader.read();
    let result: Awaited<typeof next> | "stalled";
    try {
      result = await Promise.race([next, stalled]);
    } finally {
      clearTimeout(timer);
    }

    if (result === "stalled") {
      next.catch(() => {});
      throw new RequestBodyTimeoutError();
    }
    if (result.done) break;
    chunks.push(result.value);
    length += result.value.byteLength;
  }

  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
