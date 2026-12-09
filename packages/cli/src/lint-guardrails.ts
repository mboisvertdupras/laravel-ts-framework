import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export type GuardrailId =
  | "LTS001"
  | "LTS002"
  | "LTS003"
  | "LTS004"
  | "LTS005"
  | "LTS006"
  | "LTS007";

export interface GuardrailViolation {
  readonly rule: GuardrailId;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

const PORTABLE_DIRS = new Set([
  "http",
  "actions",
  "models",
  "jobs",
  "workflows",
  "events",
  "listeners",
  "mail",
  "notifications",
  "features",
  "channels",
  "search",
  "packages",
]);

const MONEY_FIELDS = new Set(["price", "amount", "total", "balance", "cost", "fee"]);
const SECRET_FIELDS = new Set(["passwordHash", "rememberToken"]);

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return results;
  }
  for (const name of entries) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (name.endsWith(".ts") || name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results.sort();
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function findObjectPropertyNames(node: ts.Node): Array<{ name: string; pos: number }> {
  const found: Array<{ name: string; pos: number }> = [];
  const walk = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n)) {
      const propName = getPropertyNameText(n.name);
      if (propName) found.push({ name: propName, pos: n.getStart() });
    } else if (ts.isShorthandPropertyAssignment(n)) {
      found.push({ name: n.name.text, pos: n.getStart() });
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return found;
}

function unwrapCallExpressionName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) {
    const left = unwrapCallExpressionName(expr.expression);
    return left ? `${left}.${expr.name.text}` : expr.name.text;
  }
  return null;
}

/**
 * TypeScript Compiler AST static guardrail checker for rules LTS001 through LTS007.
 * Zero false positives inside comments or string/template literals.
 */
export function checkGuardrailsInSource(relativePath: string, source: string): GuardrailViolation[] {
  const normalized = relativePath.replace(/\\/g, "/");
  const isEntrypoint = normalized.includes("entrypoints/");
  const topSegment = normalized.split("/")[0] ?? "";
  const isPortable = !isEntrypoint && (normalized === "app.ts" || PORTABLE_DIRS.has(topSegment));
  const isHandler = normalized.includes("http/handlers/");

  const scriptKind = normalized.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(normalized, source, ts.ScriptTarget.Latest, true, scriptKind);
  const violations: GuardrailViolation[] = [];

  const pushViolation = (rule: GuardrailId, pos: number, message: string) => {
    const lc = sourceFile.getLineAndCharacterOfPosition(pos);
    violations.push({
      rule,
      file: normalized,
      line: lc.line + 1,
      message,
    });
  };

  const visit = (node: ts.Node) => {
    // LTS007: Static runtime imports (bun:*, node:*, cloudflare:*)
    if (isPortable && ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const mod = node.moduleSpecifier.text;
      if (/^(bun|node|cloudflare):/.test(mod)) {
        pushViolation(
          "LTS007",
          node.getStart(sourceFile),
          "Portable app logic must not import bun:*, node:*, or cloudflare:*. Move runtime bindings to src/entrypoints/.",
        );
      }
    }

    // Dynamic import("bun:*") / import("node:*")
    if (
      isPortable &&
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0]) &&
      /^(bun|node|cloudflare):/.test(node.arguments[0].text)
    ) {
      pushViolation(
        "LTS007",
        node.getStart(sourceFile),
        "Portable app logic must not dynamically import bun:*, node:*, or cloudflare:*.",
      );
    }

    // LTS001: Date.now() or zero-arg new Date() in portable app logic
    if (isPortable && ts.isCallExpression(node)) {
      const name = unwrapCallExpressionName(node.expression);
      if (name === "Date.now") {
        pushViolation("LTS001", node.getStart(sourceFile), "Use ctx.clock.now() instead of Date.now().");
      } else if (name === "setSystemTime") {
        pushViolation("LTS002", node.getStart(sourceFile), "Avoid process-global setSystemTime() in portable code.");
      }
    }

    if (
      isPortable &&
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Date" &&
      (!node.arguments || node.arguments.length === 0)
    ) {
      pushViolation("LTS001", node.getStart(sourceFile), "Use ctx.clock.now() instead of zero-arg new Date().");
    }

    // Property access checks: LTS002, LTS003, LTS007
    if (ts.isPropertyAccessExpression(node)) {
      const exprText = unwrapCallExpressionName(node);
      if (isPortable && exprText) {
        if (exprText === "process.env" || exprText.startsWith("process.env.")) {
          pushViolation(
            "LTS002",
            node.getStart(sourceFile),
            "Avoid process.env in portable logic; read validated config from ctx.env.",
          );
        }
        if (/^Bun\.(sql|redis|s3)$/.test(exprText)) {
          pushViolation(
            "LTS002",
            node.getStart(sourceFile),
            "Avoid process-global Bun singletons in portable logic; read from ctx.",
          );
        }
        if ((exprText.startsWith("Bun.") || exprText.startsWith("Deno.")) && ts.isIdentifier(node.expression)) {
          pushViolation(
            "LTS007",
            node.getStart(sourceFile),
            "Portable app logic must not reference Bun.* or Deno.*. Move runtime bindings to src/entrypoints/.",
          );
        }
      }

      if (isHandler) {
        if (node.name.text === "searchParams") {
          const left = node.expression;
          const isNewUrl = ts.isNewExpression(left) && ts.isIdentifier(left.expression) && left.expression.text === "URL";
          const leftName = unwrapCallExpressionName(left);
          if (isNewUrl || leftName === "ctx.url") {
            pushViolation(
              "LTS003",
              node.getStart(sourceFile),
              "Do not inspect raw searchParams in handlers; use ctx.query().",
            );
          }
        }
      }
    }

    // LTS003: req.json() / req.formData() / ctx.request.json() / ctx.request.formData() in handlers
    if (isHandler && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const prop = node.expression.name.text;
      if (prop === "json" || prop === "formData") {
        const target = unwrapCallExpressionName(node.expression.expression);
        if (target === "ctx.request" || target === "request" || target === "req") {
          pushViolation(
            "LTS003",
            node.getStart(sourceFile),
            "Do not parse raw request bodies in handlers; use ctx.validate().",
          );
        }
      }
    }

    // LTS004: json({ passwordHash }) or inertia.render(..., { rememberToken }) in handlers
    if (isHandler && ts.isCallExpression(node)) {
      const callee = unwrapCallExpressionName(node.expression);
      if (callee === "json" || callee === "inertia.render") {
        for (const arg of node.arguments) {
          for (const prop of findObjectPropertyNames(arg)) {
            if (SECRET_FIELDS.has(prop.name)) {
              pushViolation(
                "LTS004",
                prop.pos,
                `Never serialize ${prop.name} into JSON or Inertia props.`,
              );
            }
          }
        }
      }
    }

    // LTS005: defineInput({ ... }) must declare authorize
    if (ts.isCallExpression(node)) {
      const callee = unwrapCallExpressionName(node.expression);
      if (callee === "defineInput" && node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        const hasAuthorize = node.arguments[0].properties.some((p) => {
          if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)) {
            return getPropertyNameText(p.name) === "authorize";
          }
          return false;
        });
        if (!hasAuthorize) {
          pushViolation(
            "LTS005",
            node.getStart(sourceFile),
            "defineInput() must declare an explicit `authorize` check.",
          );
        }
      }
    }

    // LTS006: monetary field names with real() or doublePrecision()
    if (ts.isPropertyAssignment(node)) {
      const propName = getPropertyNameText(node.name);
      if (propName && MONEY_FIELDS.has(propName) && ts.isCallExpression(node.initializer)) {
        const fnName = unwrapCallExpressionName(node.initializer.expression);
        if (fnName === "real" || fnName === "doublePrecision") {
          pushViolation(
            "LTS006",
            node.getStart(sourceFile),
            "Use Decimal / integer minor units instead of floating-point real/doublePrecision for monetary columns.",
          );
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
}

export function runGuardrailsAudit(srcDir: string): GuardrailViolation[] {
  const files = collectTsFiles(srcDir);
  const violations: GuardrailViolation[] = [];
  for (const fullPath of files) {
    const rel = path.relative(srcDir, fullPath);
    const content = readFileSync(fullPath, "utf8");
    violations.push(...checkGuardrailsInSource(rel, content));
  }
  return violations;
}
