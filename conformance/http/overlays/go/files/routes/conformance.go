// Conformance overlay (conformance/http/overlays/go): routes for the behaviours the Rust, Go and TS starters do not
// share. The harness copies this file into its own build of the starter; the upstream clone never has it.
// The same routes exist in the Rust and TS overlays and do the same thing.
package routes

import (
	"time"

	"go.laravel.com/config"
	"go.laravel.com/inertia"
	"go.laravel.com/middleware"
	"go.laravel.com/routing"
	"go.laravel.com/urls"
	"go.laravel.com/validation"
	"go.laravel.com/validation/rule"
	"go.laravel.com/web"
)

type registration struct {
	Name  string `json:"name"`
	Email string `json:"email"`
	Age   int    `json:"age"`
}

func (f *registration) Rules() validation.Rules {
	return validation.For(f,
		rule.Field(&f.Name, rule.Required, rule.Max(5)),
		rule.Field(&f.Email, rule.Required, rule.Email),
		rule.Field(&f.Age, rule.Required, rule.Between(18, 99)),
	)
}

func Conformance(route *routing.Router, cfg *config.Config) {
	// The form page for Inertia requests: `errors` arrives in its props.
	route.Get("/_conformance/form", func(*web.Request) *web.Response {
		return inertia.Render("Conformance/Form", inertia.Props{})
	}).Name("conformance.form")

	// What a classic page shows after a failed form post: the flashed errors and old input (resources/views/conformance/state.html).
	route.Get("/_conformance/state", func(*web.Request) *web.Response {
		return web.View("conformance.state", nil)
	}).Name("conformance.state")

	route.Post("/_conformance/validate", func(r *web.Request) *web.Response {
		if _, err := r.Validate[registration](); err != nil {
			return web.Fail(err)
		}
		return web.RedirectRoute("conformance.state")
	}).Name("conformance.validate")

	thing := func(*web.Request) *web.Response { return web.RedirectRoute("conformance.state") }
	route.Post("/_conformance/thing", thing).Name("conformance.thing.store")
	route.Put("/_conformance/thing", thing).Name("conformance.thing.update")
	route.Patch("/_conformance/thing", thing).Name("conformance.thing.patch")
	route.Delete("/_conformance/thing", thing).Name("conformance.thing.destroy")

	route.Get("/_conformance/away", func(*web.Request) *web.Response {
		return inertia.Location("https://example.com/away")
	}).Name("conformance.away")

	route.Get("/_conformance/signed", func(*web.Request) *web.Response {
		return web.JSON(map[string]bool{"signed": true})
	}).Name("conformance.signed").Middleware(middleware.ValidateSignature{})

	route.Get("/_conformance/sign/permanent", func(r *web.Request) *web.Response {
		return signed(urls.SignedRoute(r, "conformance.signed"))
	}).Name("conformance.sign.permanent")
	route.Get("/_conformance/sign/temporary", func(r *web.Request) *web.Response {
		return signed(urls.TemporarySignedRoute(r, "conformance.signed", time.Hour))
	}).Name("conformance.sign.temporary")
	route.Get("/_conformance/sign/expired", func(r *web.Request) *web.Response {
		return signed(urls.TemporarySignedRouteUntil(r, "conformance.signed", time.Now().Add(-time.Hour)))
	}).Name("conformance.sign.expired")
}

func signed(link string, err error) *web.Response {
	if err != nil {
		return web.Fail(err)
	}
	return web.JSON(map[string]string{"url": link})
}
