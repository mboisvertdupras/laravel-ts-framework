import type { WorkflowInstance, WorkflowStatus } from "@tamarak/laravel-ts-core";

export type WorkflowStepRecord =
  | { readonly kind: "completed"; readonly value: unknown }
  | { readonly kind: "sleeping"; readonly wakeAtMs: number }
  | { readonly kind: "waiting_signal"; readonly signalName: string; readonly deadlineMs: number | null }
  | { readonly kind: "signal_resolved"; readonly timedOut: boolean; readonly payload: unknown };

export interface WorkflowPersistedState {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  status: WorkflowStatus;
  input: unknown;
  output?: unknown;
  error?: string;
  steps: Record<string, WorkflowStepRecord>;
  signals: Record<string, unknown[]>;
  waitingForSignal?: string | null;
  wakeAtMs?: number | null;
  updatedAtMs: number;
}

export interface WorkflowStore {
  save(state: WorkflowPersistedState): Promise<void>;
  load(id: string): Promise<WorkflowPersistedState | null>;
  listDue(nowMs: number): Promise<WorkflowPersistedState[]>;
  listAll(): Promise<WorkflowPersistedState[]>;
}

export function toWorkflowInstance<TOutput = unknown>(state: WorkflowPersistedState): WorkflowInstance<TOutput> {
  return {
    id: state.id,
    name: state.name,
    version: state.version,
    status: state.status,
    ...(state.output !== undefined ? { output: state.output as TOutput } : {}),
    ...(state.error !== undefined ? { error: state.error } : {}),
    ...(state.waitingForSignal ? { waitingForSignal: state.waitingForSignal } : {}),
    wakeAtMs: state.wakeAtMs ?? null,
  };
}
