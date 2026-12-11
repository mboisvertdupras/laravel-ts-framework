import type { StandardSchemaV1 } from "@standard-schema/spec";
import { z } from "zod/v4";
import { ValidationError, type ValidationErrorMap } from "./errors.js";
import type { Access } from "./policy.js";

export type SometimesValue<T> =
  | { readonly kind: "missing" }
  | { readonly kind: "null" }
  | { readonly kind: "value"; readonly value: Exclude<T, null | undefined> };

export function sometimes<S extends StandardSchemaV1>(
  inner: S,
): z.ZodType<SometimesValue<StandardSchemaV1.InferOutput<S>>> {
  return z
    .custom<unknown>(() => true)
    .optional()
    .transform(async (raw: unknown, ctx) => {
      if (raw === undefined) {
        return { kind: "missing" } as const;
      }

      const result = await inner["~standard"].validate(raw);
      if ("issues" in result && result.issues && result.issues.length > 0) {
        for (const issue of result.issues) {
          ctx.addIssue({
            code: "custom",
            message: issue.message,
          });
        }
        return z.NEVER;
      }

      if (!("value" in result)) {
        ctx.addIssue({ code: "custom", message: "Validation failed." });
        return z.NEVER;
      }

      if (result.value === null) {
        return { kind: "null" } as const;
      }

      return {
        kind: "value",
        value: result.value as Exclude<StandardSchemaV1.InferOutput<S>, null | undefined>,
      } as const;
    }) as unknown as z.ZodType<SometimesValue<StandardSchemaV1.InferOutput<S>>>;
}

export function trimAndConvertEmptyToNull(
  value: unknown,
  except: readonly string[] = ["password", "password_confirmation", "current_password"],
  currentKey?: string,
): unknown {
  if (typeof value === "string") {
    if (currentKey && except.includes(currentKey)) {
      return value;
    }
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }

  if (Array.isArray(value)) {
    return value.map((item) => trimAndConvertEmptyToNull(item, except));
  }

  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = trimAndConvertEmptyToNull(entry, except, key);
    }
    return out;
  }

  return value;
}

export type AuthorizeSpec<TCtx, TTarget = undefined> =
  | "anyone"
  | "authenticated"
  | ((ctx: TCtx, target: TTarget) => Access | boolean | Promise<Access | boolean>);

export interface InputDefinition<
  TSchema extends StandardSchemaV1,
  TCtx = unknown,
  TTarget = undefined,
> {
  readonly kind: "input";
  readonly authorize: AuthorizeSpec<TCtx, TTarget>;
  readonly schema: TSchema;
  readonly fills?: unknown;
  readonly exceptTrim?: readonly string[];
}

export interface QueryDefinition<TSchema extends StandardSchemaV1> {
  readonly kind: "query";
  readonly schema: TSchema;
}

/**
 * Defines a typed request body validator. Omitting `authorize` is a TypeScript compile error (LTS005).
 */
export function defineInput<
  TSchema extends StandardSchemaV1,
  TCtx = any,
  TTarget = undefined,
>(definition: {
  authorize: AuthorizeSpec<TCtx, TTarget>;
  schema: TSchema;
  fills?: unknown;
  exceptTrim?: readonly string[];
}): InputDefinition<TSchema, TCtx, TTarget> {
  return {
    kind: "input",
    authorize: definition.authorize,
    schema: definition.schema,
    fills: definition.fills,
    exceptTrim: definition.exceptTrim,
  };
}

export function defineQuery<TSchema extends StandardSchemaV1>(definition: {
  schema: TSchema;
}): QueryDefinition<TSchema> {
  return {
    kind: "query",
    schema: definition.schema,
  };
}

export async function validateWithStandardSchema<TSchema extends StandardSchemaV1>(
  schema: TSchema,
  data: unknown,
  options: { readonly bail?: boolean } = {},
): Promise<StandardSchemaV1.InferOutput<TSchema>> {
  const result = await schema["~standard"].validate(data);
  if (!result.issues) {
    return result.value;
  }

  const errors: ValidationErrorMap = {};
  for (const issue of result.issues) {
    const path = issue.path && issue.path.length > 0
      ? issue.path
          .map((segment) => (typeof segment === "object" && segment !== null ? String(segment.key) : String(segment)))
          .join(".")
      : "_root";
    if (!errors[path]) {
      errors[path] = [];
    }
    if (options.bail && errors[path]!.length > 0) {
      continue;
    }
    errors[path]!.push(issue.message);
  }
  throw new ValidationError(errors);
}
