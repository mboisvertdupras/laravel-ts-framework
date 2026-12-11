export type ValidationErrorMap = Record<string, string[]>;

function brandErrorClass(brand: symbol) {
  return (instance: unknown): boolean =>
    Boolean(instance && typeof instance === "object" && brand in instance);
}

const VALIDATION_ERROR_BRAND = Symbol.for("@tamarak/laravel-ts-core.ValidationError");
const AUTHORIZATION_ERROR_BRAND = Symbol.for("@tamarak/laravel-ts-core.AuthorizationError");
const AUTHENTICATION_ERROR_BRAND = Symbol.for("@tamarak/laravel-ts-core.AuthenticationError");
const MODEL_NOT_FOUND_ERROR_BRAND = Symbol.for("@tamarak/laravel-ts-core.ModelNotFoundError");
const TOKEN_MISMATCH_ERROR_BRAND = Symbol.for("@tamarak/laravel-ts-core.TokenMismatchError");
const TOO_MANY_REQUESTS_ERROR_BRAND = Symbol.for("@tamarak/laravel-ts-core.TooManyRequestsError");
const HTTP_ABORT_ERROR_BRAND = Symbol.for("@tamarak/laravel-ts-core.HttpAbortError");

export class ValidationError extends Error {
  readonly [VALIDATION_ERROR_BRAND] = true;
  readonly status = 422;

  static override [Symbol.hasInstance] = brandErrorClass(VALIDATION_ERROR_BRAND);

  constructor(
    public readonly errors: ValidationErrorMap,
    message = "The given data was invalid.",
  ) {
    super(message);
    this.name = "ValidationError";
  }
}

export class AuthorizationError extends Error {
  readonly [AUTHORIZATION_ERROR_BRAND] = true;
  readonly status = 403;

  static override [Symbol.hasInstance] = brandErrorClass(AUTHORIZATION_ERROR_BRAND);

  constructor(message = "This action is unauthorized.") {
    super(message);
    this.name = "AuthorizationError";
  }
}

export class AuthenticationError extends Error {
  readonly [AUTHENTICATION_ERROR_BRAND] = true;
  readonly status = 401;

  static override [Symbol.hasInstance] = brandErrorClass(AUTHENTICATION_ERROR_BRAND);

  constructor(message = "Unauthenticated.") {
    super(message);
    this.name = "AuthenticationError";
  }
}

export class ModelNotFoundError extends Error {
  readonly [MODEL_NOT_FOUND_ERROR_BRAND] = true;
  readonly status = 404;

  static override [Symbol.hasInstance] = brandErrorClass(MODEL_NOT_FOUND_ERROR_BRAND);

  constructor(modelName = "Record") {
    super(`${modelName} not found.`);
    this.name = "ModelNotFoundError";
  }
}

export class TokenMismatchError extends Error {
  readonly [TOKEN_MISMATCH_ERROR_BRAND] = true;
  readonly status = 403;
  readonly headers: Record<string, string> = {
    "x-csrf-error": "token-mismatch",
  };

  static override [Symbol.hasInstance] = brandErrorClass(TOKEN_MISMATCH_ERROR_BRAND);

  constructor(message = "CSRF token mismatch.") {
    super(message);
    this.name = "TokenMismatchError";
  }
}

export { TokenMismatchError as CsrfMismatchError };

export class TooManyRequestsError extends Error {
  readonly [TOO_MANY_REQUESTS_ERROR_BRAND] = true;
  readonly status = 429;
  readonly headers: Record<string, string>;

  static override [Symbol.hasInstance] = brandErrorClass(TOO_MANY_REQUESTS_ERROR_BRAND);

  constructor(
    public readonly retryAfterSeconds: number,
    public readonly limit: number,
    public readonly remaining: number,
    public readonly resetAtUnix: number,
    message = "Too Many Attempts.",
  ) {
    super(message);
    this.name = "TooManyRequestsError";
    this.headers = {
      "retry-after": String(retryAfterSeconds),
      "x-ratelimit-limit": String(limit),
      "x-ratelimit-remaining": String(remaining),
      "x-ratelimit-reset": String(resetAtUnix),
    };
  }
}

export class HttpAbortError extends Error {
  readonly [HTTP_ABORT_ERROR_BRAND] = true;

  static override [Symbol.hasInstance] = brandErrorClass(HTTP_ABORT_ERROR_BRAND);

  constructor(
    public readonly status: number,
    message = "Request aborted.",
    public readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpAbortError";
  }
}

export function abort(status: number, message?: string, headers?: Record<string, string>): never {
  throw new HttpAbortError(status, message, headers);
}
