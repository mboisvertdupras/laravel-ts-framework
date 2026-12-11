# Real-Time Broadcasting & Reverb WebSockets

`@tamarak/laravel-ts-broadcast` provides Pusher / Laravel Reverb wire protocol support across Bun WebSockets (`serveBun({ channels })`), Cloudflare Durable Objects (`createCloudflareReverbDurableObject`), and tests (`app.fakeBroadcast()`).

## Defining Channels

```ts
export const appChannels = defineChannels<SafeUser>((channels) => {
  channels.public("announcements");
  channels.private("posts.{postId}", (user) => Boolean(user.id));
  channels.presence("editors.{room}", (user) => ({
    allowed: true,
    id: user.id,
    info: { name: user.name },
  }));
});
```

- Mount `web.post("/broadcasting/auth", broadcastingAuthHandler(appChannels)).middleware("auth")` to authenticate private and presence subscriptions.
- Broadcast events with `await ctx.broadcast.broadcast("private-posts.1", "PostUpdated", { title })`.
- Test with `const broadcast = app.fakeBroadcast()`, `broadcast.assertSent(...)`, and `broadcast.assertSentOn(...)`.
