import {
  randomHex,
  type Clock,
  type Duration,
  type WaitForSignalResult,
  type WorkflowDefinition,
  type WorkflowEngine,
  type WorkflowInstance,
  type WorkflowRunContext,
} from "@tamarak/laravel-ts-core";
import { toWorkflowInstance, type WorkflowPersistedState, type WorkflowStore } from "./types.js";

class WorkflowSuspendSignal extends Error {
  constructor(
    public readonly reason: "sleep" | "signal",
    public readonly wakeAtMs: number | null,
    public readonly waitingForSignal: string | null,
  ) {
    super(`Workflow suspended (${reason})`);
    this.name = "WorkflowSuspendSignal";
  }
}

export function defineWorkflow<TInput = any, TOutput = any, TCtx = any>(config: {
  name: string;
  version?: number;
  run: (run: WorkflowRunContext<TCtx>, input: TInput) => Promise<TOutput>;
}): WorkflowDefinition<TInput, TOutput, TCtx> {
  return {
    kind: "workflow",
    name: config.name,
    version: config.version ?? 1,
    run: config.run,
  };
}

export interface WorkflowEngineOptions {
  readonly store: WorkflowStore;
  readonly clock: Clock;
  readonly getContext: () => unknown;
  readonly workflows?: readonly WorkflowDefinition<any, any, any>[];
}

/**
 * Deterministic replay engine for durable workflows.
 * Persists every completed step immediately so restarts replay memoized outputs without re-executing side effects.
 */
export class WorkflowEngineImpl implements WorkflowEngine {
  protected readonly store: WorkflowStore;
  protected readonly clock: Clock;
  protected readonly getContext: () => unknown;
  protected readonly registry = new Map<string, WorkflowDefinition<any, any, any>>();

  constructor(options: WorkflowEngineOptions) {
    this.store = options.store;
    this.clock = options.clock;
    this.getContext = options.getContext;
    for (const wf of options.workflows ?? []) {
      this.register(wf);
    }
  }

  register(workflow: WorkflowDefinition<any, any, any>): this {
    this.registry.set(workflow.name, workflow);
    return this;
  }

  async start<TInput, TOutput>(
    workflow: WorkflowDefinition<TInput, TOutput, any>,
    input: TInput,
    options: { readonly id?: string } = {},
  ): Promise<WorkflowInstance<TOutput>> {
    this.register(workflow);
    const id = options.id ?? `wf-${randomHex(8)}`;
    const state: WorkflowPersistedState = {
      id,
      name: workflow.name,
      version: workflow.version ?? 1,
      status: "running",
      input,
      steps: {},
      signals: {},
      waitingForSignal: null,
      wakeAtMs: null,
      updatedAtMs: this.clock.now().getTime(),
    };
    await this.store.save(state);
    return (await this.executeState(workflow, state)) as WorkflowInstance<TOutput>;
  }

  async resume(id: string): Promise<WorkflowInstance<unknown>> {
    const state = await this.store.load(id);
    if (!state) {
      throw new Error(`Workflow instance [${id}] not found.`);
    }
    if (state.status === "completed") {
      return toWorkflowInstance(state);
    }
    const workflow = this.registry.get(state.name);
    if (!workflow) {
      throw new Error(`Workflow definition [${state.name}] is not registered.`);
    }
    state.status = "running";
    state.error = undefined;
    state.updatedAtMs = this.clock.now().getTime();
    await this.store.save(state);
    return this.executeState(workflow, state);
  }

  async signal(id: string, signalName: string, payload?: unknown): Promise<WorkflowInstance<unknown>> {
    const state = await this.store.load(id);
    if (!state) {
      throw new Error(`Workflow instance [${id}] not found.`);
    }
    if (!state.signals[signalName]) {
      state.signals[signalName] = [];
    }
    state.signals[signalName]!.push(payload ?? null);
    if (state.waitingForSignal === signalName) {
      state.waitingForSignal = null;
      state.wakeAtMs = null;
    }
    state.updatedAtMs = this.clock.now().getTime();
    await this.store.save(state);
    return this.resume(id);
  }

  async tick(): Promise<number> {
    const due = await this.store.listDue(this.clock.now().getTime());
    let resumed = 0;
    for (const state of due) {
      await this.resume(state.id);
      resumed++;
    }
    return resumed;
  }

  async get(id: string): Promise<WorkflowInstance<unknown> | null> {
    const state = await this.store.load(id);
    return state ? toWorkflowInstance(state) : null;
  }

  async list(): Promise<WorkflowInstance<unknown>[]> {
    const all = await this.store.listAll();
    return all.map(toWorkflowInstance);
  }

  protected async executeState(
    workflow: WorkflowDefinition<any, any, any>,
    state: WorkflowPersistedState,
  ): Promise<WorkflowInstance<unknown>> {
    const store = this.store;
    const clock = this.clock;
    const app = this.getContext();

    const executeStep = async <T>(id: string, fn: () => Promise<T> | T): Promise<T> => {
      const existing = state.steps[id];
      if (existing?.kind === "completed") {
        return existing.value as T;
      }
      const value = await fn();
      state.steps[id] = { kind: "completed", value: value === undefined ? null : value };
      state.updatedAtMs = clock.now().getTime();
      await store.save(state);
      return value;
    };

    const runCtx: WorkflowRunContext<any> = {
      workflowId: state.id,
      app,
      clock,
      step: executeStep,
      do: executeStep,
      async sleep(id: string, duration: Duration): Promise<void> {
        const existing = state.steps[id];
        if (existing?.kind === "completed") {
          return;
        }
        const nowMs = clock.now().getTime();
        const wakeAtMs =
          existing?.kind === "sleeping"
            ? existing.wakeAtMs
            : nowMs + Math.max(0, duration.milliseconds);

        if (nowMs >= wakeAtMs) {
          state.steps[id] = { kind: "completed", value: null };
          state.wakeAtMs = null;
          state.updatedAtMs = nowMs;
          await store.save(state);
          return;
        }

        state.steps[id] = { kind: "sleeping", wakeAtMs };
        state.wakeAtMs = wakeAtMs;
        state.waitingForSignal = null;
        state.updatedAtMs = nowMs;
        await store.save(state);
        throw new WorkflowSuspendSignal("sleep", wakeAtMs, null);
      },
      async waitForSignal<TPayload = unknown>(
        id: string,
        signalName: string,
        options?: { readonly timeout?: Duration },
      ): Promise<WaitForSignalResult<TPayload>> {
        const existing = state.steps[id];
        if (existing?.kind === "signal_resolved") {
          return {
            timedOut: existing.timedOut,
            payload: existing.payload as TPayload | undefined,
          };
        }

        const nowMs = clock.now().getTime();
        const queue = state.signals[signalName];
        if (queue && queue.length > 0) {
          const payload = queue.shift() as TPayload;
          state.steps[id] = { kind: "signal_resolved", timedOut: false, payload };
          state.waitingForSignal = null;
          state.wakeAtMs = null;
          state.updatedAtMs = nowMs;
          await store.save(state);
          return { timedOut: false, payload };
        }

        const deadlineMs =
          existing?.kind === "waiting_signal"
            ? existing.deadlineMs
            : options?.timeout
              ? nowMs + Math.max(0, options.timeout.milliseconds)
              : null;

        if (deadlineMs !== null && nowMs >= deadlineMs) {
          state.steps[id] = { kind: "signal_resolved", timedOut: true, payload: undefined };
          state.waitingForSignal = null;
          state.wakeAtMs = null;
          state.updatedAtMs = nowMs;
          await store.save(state);
          return { timedOut: true, payload: undefined };
        }

        state.steps[id] = { kind: "waiting_signal", signalName, deadlineMs };
        state.waitingForSignal = signalName;
        state.wakeAtMs = deadlineMs;
        state.updatedAtMs = nowMs;
        await store.save(state);
        throw new WorkflowSuspendSignal("signal", deadlineMs, signalName);
      },
    };

    try {
      const output = await workflow.run(runCtx, state.input);
      state.status = "completed";
      state.output = output;
      state.waitingForSignal = null;
      state.wakeAtMs = null;
      state.updatedAtMs = clock.now().getTime();
      await store.save(state);
      return toWorkflowInstance(state);
    } catch (err) {
      if (err instanceof WorkflowSuspendSignal) {
        state.status = "suspended";
        state.waitingForSignal = err.waitingForSignal;
        state.wakeAtMs = err.wakeAtMs;
        state.updatedAtMs = clock.now().getTime();
        await store.save(state);
        return toWorkflowInstance(state);
      }
      state.status = "failed";
      state.error = err instanceof Error ? err.message : String(err);
      state.waitingForSignal = null;
      state.wakeAtMs = null;
      state.updatedAtMs = clock.now().getTime();
      await store.save(state);
      return toWorkflowInstance(state);
    }
  }
}
