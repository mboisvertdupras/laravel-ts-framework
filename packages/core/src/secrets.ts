declare const SecretBrand: unique symbol;

export class SecretSerializationError extends Error {
  constructor(typeName: string) {
    super(`Refusing to serialize secret value (${typeName}) to JSON.`);
    this.name = "SecretSerializationError";
  }
}

export class PasswordHash {
  declare readonly [SecretBrand]: "PasswordHash";

  constructor(private readonly hashValue: string) {}

  unsafeReveal(): string {
    return this.hashValue;
  }

  toJSON(): never {
    throw new SecretSerializationError("PasswordHash");
  }

  toString(): string {
    return "[REDACTED:PasswordHash]";
  }
}

export class RememberToken {
  declare readonly [SecretBrand]: "RememberToken";

  constructor(private readonly tokenValue: string) {}

  unsafeReveal(): string {
    return this.tokenValue;
  }

  toJSON(): never {
    throw new SecretSerializationError("RememberToken");
  }

  toString(): string {
    return "[REDACTED:RememberToken]";
  }
}

export type SecretValue = PasswordHash | RememberToken;

type JsonSafeError<K extends PropertyKey> = {
  readonly __secret_leak_blocked__: K;
};

/**
 * Compile-time secret-safe JSON guard (LTS004).
 * Passing any object graph containing PasswordHash or RememberToken to json() or inertia.render() fails typechecking.
 */
export type JsonSafe<T> = T extends SecretValue
  ? JsonSafeError<"SecretValue">
  : T extends Date | string | number | boolean | null | undefined
    ? T
    : T extends { toJSON(): infer R }
      ? R extends SecretValue
        ? JsonSafeError<"SecretValue">
        : T
      : T extends readonly (infer U)[]
        ? readonly JsonSafe<U>[]
        : T extends Record<string, unknown>
          ? {
              [K in keyof T]: T[K] extends SecretValue
                ? JsonSafeError<K>
                : JsonSafe<T[K]>;
            }
          : T;
