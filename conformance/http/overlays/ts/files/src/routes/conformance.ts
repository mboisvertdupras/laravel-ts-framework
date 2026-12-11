// Conformance overlay (conformance/http/overlays/ts): routes for the behaviours the Rust, Go and TS starters do not
// share. The harness copies this file into its own copy of the starter; the starter's checkout never has it.
// The same routes exist in the Rust and Go overlays and do the same thing.
import { defineInput, minutes, rules, seconds } from "@tamarak/laravel-ts-core";
import { inertia, json, redirect, view, type RouteGroup } from "@tamarak/laravel-ts-http";
import { z } from "zod/v4";
import type { RequestContext } from "../app";

export const Registration = defineInput({
  authorize: "anyone",
  schema: z.object({
    name: rules.requiredString({ max: 5, field: "name" }),
    email: rules.email("email"),
    age: z.coerce.number().int().min(18).max(99),
  }),
});

const STATE_PAGE = `<main>
  <p data-probe="name-error">{{ nameError }}</p>
  <p data-probe="email-error">{{ emailError }}</p>
  <p data-probe="age-error">{{ ageError }}</p>
</main>`;

export function conformanceRoutes(web: RouteGroup) {
  // The form page for Inertia requests: `errors` arrives in its props.
  web.get("/_conformance/form", () => inertia.render("Conformance/Form", {})).name("conformance.form");

  // What a classic page shows after a failed form post: the flashed errors. The framework has no old input to show.
  web.get("/_conformance/state", (ctx: RequestContext) => {
    const errors = ctx.session.getErrors() ?? {};
    return view(STATE_PAGE, {
      nameError: errors.name?.[0] ?? "",
      emailError: errors.email?.[0] ?? "",
      ageError: errors.age?.[0] ?? "",
    });
  }).name("conformance.state");

  web.post("/_conformance/validate", async (ctx: RequestContext) => {
    await ctx.validate(Registration);
    return redirect.to(ctx.route("conformance.state"));
  }).name("conformance.validate");

  const thing = (ctx: RequestContext) => redirect.to(ctx.route("conformance.state"));
  web.post("/_conformance/thing", thing).name("conformance.thing.store");
  web.put("/_conformance/thing", thing).name("conformance.thing.update");
  web.patch("/_conformance/thing", thing).name("conformance.thing.patch");
  web.delete("/_conformance/thing", thing).name("conformance.thing.destroy");

  // The framework has no Inertia external-location response (409 + X-Inertia-Location), so this is a plain redirect.
  web.get("/_conformance/away", () => redirect.to("https://example.com/away")).name("conformance.away");

  web.get("/_conformance/signed", () => json({ signed: true })).name("conformance.signed").middleware("signed");

  web.get("/_conformance/sign/permanent", async (ctx: RequestContext) =>
    json({ url: await ctx.signedUrl(ctx.route("conformance.signed")) }),
  ).name("conformance.sign.permanent");
  web.get("/_conformance/sign/temporary", async (ctx: RequestContext) =>
    json({ url: await ctx.signedUrl(ctx.route("conformance.signed"), { expiresIn: minutes(60) }) }),
  ).name("conformance.sign.temporary");
  web.get("/_conformance/sign/expired", async (ctx: RequestContext) =>
    json({ url: await ctx.signedUrl(ctx.route("conformance.signed"), { expiresIn: seconds(-3600) }) }),
  ).name("conformance.sign.expired");
}
