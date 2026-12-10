//! Conformance overlay (conformance/http/overlays/rust): routes for the behaviours the Rust, Go and TS starters do
//! not share. The harness copies this file into its own build of the starter; the upstream clone never has it.
//! The same routes exist in the Go and TS overlays and do the same thing.
use laravel::http::Method;
use laravel::http::middleware::ValidateSignature;
use laravel::inertia::{self, HttpResponse, Page, props};
use laravel::prelude::*;
use laravel::url;
use laravel::view::View;
use serde_json::{Value, json};

pub fn routes(route: &mut Router) {
    route.get("/_conformance/form", form);
    route.get("/_conformance/state", state);
    route.post("/_conformance/validate", validate);
    route.on(&[Method::POST, Method::PUT, Method::PATCH, Method::DELETE], "/_conformance/thing", thing);
    route.get("/_conformance/away", away);
    route.get("/_conformance/signed", signed).middleware(ValidateSignature);
    route.get("/_conformance/sign/permanent", sign_permanent);
    route.get("/_conformance/sign/temporary", sign_temporary);
    route.get("/_conformance/sign/expired", sign_expired);
}

#[laravel::input]
#[validate(anyone)]
pub struct Registration {
    #[validate(required, max_length(5))]
    #[allow(dead_code)]
    name: String,
    #[validate(required, email)]
    #[allow(dead_code)]
    email: String,
    #[validate(required, between(18, 99))]
    #[allow(dead_code)]
    age: u32,
}

/// The form page for Inertia requests: `errors` arrives in its props.
async fn form() -> Page {
    inertia::render("Conformance/Form", props! {})
}

/// What a classic page shows after a failed form post: the flashed errors and old input (resources/views/conformance/state.html).
async fn state() -> View {
    view("conformance.state", ())
}

async fn validate(Valid(_form): Valid<Registration>) -> Redirect {
    redirect!(state)
}

async fn thing() -> Redirect {
    redirect!(state)
}

async fn away() -> laravel::Result<HttpResponse> {
    inertia::location("https://example.com/away")
}

async fn signed() -> Json<Value> {
    Json(json!({ "signed": true }))
}

async fn sign_permanent() -> laravel::Result<Json<Value>> {
    Ok(Json(json!({ "url": url::signed_route(signed, ())? })))
}

async fn sign_temporary() -> laravel::Result<Json<Value>> {
    Ok(Json(json!({ "url": url::temporary_signed_route(signed, 60.minutes(), ())? })))
}

async fn sign_expired() -> laravel::Result<Json<Value>> {
    Ok(Json(json!({ "url": url::temporary_signed_route(signed, laravel::now() - 1.hour(), ())? })))
}
