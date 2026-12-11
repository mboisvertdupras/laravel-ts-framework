# Mail & Multi-Channel Notifications

## Mail Transports & Queued Delivery
- `defineMailable({ name, build })` + `renderTemplate(html, vars)` for escaped HTML templates.
- `TransportMailBus(transport, getQueue)` sends live mail immediately via `send()` and dispatches queued mailables through `SendQueuedMailableJob` via `queue()`.
- Built-in Web-Standard transports: `ResendMailTransport`, `PostmarkMailTransport`, `WebhookMailTransport`, `LogMailTransport`, and `FailoverMailTransport`.

## Multi-Channel Notifications
`defineNotification({ name, via, toMail, toDatabase, toSlack, toSms })` (`@tamarak/laravel-ts-notifications`) dispatches across:
- `"mail"` (`ctx.mail`)
- `"database"` (`DatabaseNotificationStore` -> `laravel_notifications`)
- `"slack"` (`WebhookSlackDriver`)
- `"sms"` (`WebhookSmsDriver`)

```ts
await ctx.notifications.send(user, PostPublishedNotification, { postId: post.id, title: post.title });
```

In tests: use `app.fakeNotifications()` (`assertSentTo`, `assertNotSentTo`, `assertNothingSent`) and `app.fakeMail()` (`assertSent`, `assertQueued`).
