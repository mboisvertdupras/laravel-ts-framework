# Durable Workflows

`@tamarak/laravel-ts-workflow` implements deterministic, crash-recoverable workflows without blocking threads:

```ts
export const PublishPostWorkflow = defineWorkflow({
  name: "PublishPostWorkflow",
  version: 1,
  async run(run, input: { postId: number }) {
    const post = await run.step("load-post", () => loadPost(run.app, input.postId));
    await run.sleep("cool-down", minutes(10));
    const approval = await run.waitForSignal("editor-approval", "approved", { timeout: hours(24) });
    return { postId: post.id, approved: !approval.timedOut };
  },
});
```

- Completed `run.step` / `run.do` outputs persist immediately in `laravel_workflows` and replay memoized results on restart without re-running side effects.
- `run.sleep` and `run.waitForSignal` suspend workflow state and compute `wake_at` via `ctx.clock`.
- In tests, call `const workflows = app.fakeWorkflows()`, advance time with `app.travel(...)`, call `await workflows.tick()`, or deliver signals with `await workflows.signal(id, "approved", payload)`.
- On Cloudflare Workers, bridge directly to Cloudflare Workflows with `toCloudflareWorkflowAdapter()`.
