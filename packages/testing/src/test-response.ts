export class TestResponse {
  private parsedJson: unknown;
  private jsonParsed = false;

  constructor(
    public readonly raw: Response,
    public readonly bodyText: string,
  ) {}

  static async fromResponse(response: Response): Promise<TestResponse> {
    const text = await response.text();
    return new TestResponse(response, text);
  }

  get status(): number {
    return this.raw.status;
  }

  header(name: string): string | null {
    return this.raw.headers.get(name);
  }

  json<T = any>(): T {
    if (!this.jsonParsed) {
      this.parsedJson = this.bodyText ? JSON.parse(this.bodyText) : null;
      this.jsonParsed = true;
    }
    return this.parsedJson as T;
  }

  assertStatus(expected: number): this {
    if (this.raw.status !== expected) {
      throw new Error(
        `Expected HTTP status ${expected}, got ${this.raw.status}. Body: ${this.bodyText.slice(0, 400)}`,
      );
    }
    return this;
  }

  assertOk(): this {
    return this.assertStatus(200);
  }

  assertCreated(): this {
    return this.assertStatus(201);
  }

  assertUnauthorized(): this {
    return this.assertStatus(401);
  }

  assertForbidden(): this {
    return this.assertStatus(403);
  }

  assertNotFound(): this {
    return this.assertStatus(404);
  }

  assertCsrfMismatch(): this {
    return this.assertStatus(403).assertHeader("x-csrf-error", "token-mismatch");
  }

  assertUnprocessable(): this {
    return this.assertStatus(422);
  }

  assertTooManyRequests(): this {
    return this.assertStatus(429);
  }

  assertHeader(name: string, expected?: string): this {
    const actual = this.raw.headers.get(name);
    if (actual === null) {
      throw new Error(`Expected response header "${name}" to be present.`);
    }
    if (expected !== undefined && actual !== expected) {
      throw new Error(`Expected header "${name}" to equal "${expected}", got "${actual}".`);
    }
    return this;
  }

  assertRedirect(expectedLocation?: string): this {
    if (this.raw.status < 300 || this.raw.status >= 400) {
      throw new Error(`Expected redirect status (3xx), got ${this.raw.status}. Body: ${this.bodyText}`);
    }
    const location = this.raw.headers.get("location");
    if (!location) {
      throw new Error("Expected Location header on redirect response.");
    }
    if (expectedLocation !== undefined && !location.includes(expectedLocation)) {
      throw new Error(`Expected redirect location to include "${expectedLocation}", got "${location}".`);
    }
    return this;
  }

  assertJson(expected: Record<string, unknown>): this {
    const actual = this.json<Record<string, unknown>>();
    for (const [k, v] of Object.entries(expected)) {
      const actualVal = actual?.[k];
      if (JSON.stringify(actualVal) !== JSON.stringify(v)) {
        throw new Error(
          `Expected JSON key "${k}" to equal ${JSON.stringify(v)}, got ${JSON.stringify(actualVal)}.`,
        );
      }
    }
    return this;
  }

  assertValidationErrors(fields: readonly string[]): this {
    const payload = this.json<{ errors?: Record<string, string[]> }>();
    const errors = payload?.errors ?? {};
    for (const field of fields) {
      if (!errors[field] || errors[field]!.length === 0) {
        throw new Error(
          `Expected validation error for "${field}", got keys: [${Object.keys(errors).join(", ")}].`,
        );
      }
    }
    return this;
  }

  assertInertia(component: string, check?: (props: Record<string, unknown>) => void): this {
    const isInertiaJson = this.raw.headers.get("x-inertia") === "true";
    let page: { component: string; props: Record<string, unknown> };
    if (isInertiaJson) {
      page = this.json<{ component: string; props: Record<string, unknown> }>();
    } else {
      const match = /data-page='([^']*)'/.exec(this.bodyText);
      if (!match) {
        throw new Error("Response does not contain an Inertia payload.");
      }
      page = JSON.parse(match[1]!.replace(/&#39;/g, "'")) as {
        component: string;
        props: Record<string, unknown>;
      };
    }

    if (page.component !== component) {
      throw new Error(`Expected Inertia component "${component}", got "${page.component}".`);
    }
    if (check) {
      check(page.props);
    }
    return this;
  }
}
