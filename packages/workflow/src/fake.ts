import type { Clock, WorkflowDefinition, WorkflowInstance } from "@tamarak/laravel-ts-core";
import { WorkflowEngineImpl } from "./engine.js";
import { MemoryWorkflowStore } from "./stores.js";

export interface StartedWorkflowRecord {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

/**
 * In-memory workflow test harness supporting deterministic time travel,
 * signal delivery, and expressive state assertions.
 */
export class FakeWorkflows extends WorkflowEngineImpl {
  readonly started: StartedWorkflowRecord[] = [];

  constructor(options: {
    readonly clock: Clock;
    readonly getContext: () => unknown;
    readonly workflows?: readonly WorkflowDefinition<any, any, any>[];
  }) {
    super({
      store: new MemoryWorkflowStore(),
      clock: options.clock,
      getContext: options.getContext,
      workflows: options.workflows,
    });
  }

  override async start<TInput, TOutput>(
    workflow: WorkflowDefinition<TInput, TOutput, any>,
    input: TInput,
    options: { readonly id?: string } = {},
  ): Promise<WorkflowInstance<TOutput>> {
    const instance = await super.start(workflow, input, options);
    this.started.push({ id: instance.id, name: workflow.name, input });
    return instance;
  }

  assertStarted(
    workflow: WorkflowDefinition<any, any, any> | string,
    predicate?: (record: StartedWorkflowRecord) => boolean,
  ): void {
    const name = typeof workflow === "string" ? workflow : workflow.name;
    const match = this.started.some((s) => s.name === name && (!predicate || predicate(s)));
    if (!match) {
      throw new Error(`Expected workflow [${name}] to have been started.`);
    }
  }

  assertNothingStarted(): void {
    if (this.started.length > 0) {
      throw new Error(
        `Expected no workflows to start, but found: ${this.started.map((s) => s.name).join(", ")}`,
      );
    }
  }

  async assertCompleted(id: string): Promise<WorkflowInstance<unknown>> {
    const inst = await this.get(id);
    if (!inst || inst.status !== "completed") {
      throw new Error(`Expected workflow [${id}] to be completed, got status="${inst?.status ?? "missing"}".`);
    }
    return inst;
  }

  async assertSuspended(id: string): Promise<WorkflowInstance<unknown>> {
    const inst = await this.get(id);
    if (!inst || inst.status !== "suspended") {
      throw new Error(`Expected workflow [${id}] to be suspended, got status="${inst?.status ?? "missing"}".`);
    }
    return inst;
  }

  async assertFailed(id: string): Promise<WorkflowInstance<unknown>> {
    const inst = await this.get(id);
    if (!inst || inst.status !== "failed") {
      throw new Error(`Expected workflow [${id}] to be failed, got status="${inst?.status ?? "missing"}".`);
    }
    return inst;
  }
}
