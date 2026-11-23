import { z } from 'zod';
import { taskStateSchema, createTaskState } from './taskState';

export { taskStateSchema } from './taskState';
export type { TaskState } from './taskState';

export const runtimeSchema = z.enum(['claude-code', 'qwen-code', 'codex', 'opencode']);
export type SessionRuntime = z.infer<typeof runtimeSchema>;

export const sessionStatusSchema = z.enum([
  'active',
  'paused',
  'interrupted',
  'reconciled',
  'completed',
  'external',
  'failed',
]);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

/** Opaque runtime/model binding. PromptForge stores identity, not provider-specific state. */
export const runtimeBindingSchema = z.object({
  providerId: z.string().nullable(),
  modelId: z.string().nullable(),
  modelRef: z.string().nullable(),
  variant: z.string().nullable(),
  runtimeSessionId: z.string().nullable(),
  detectedVersion: z.string().nullable(),
  capabilities: z.array(z.string()),
}).strict();
export type RuntimeBinding = z.infer<typeof runtimeBindingSchema>;

/** Non-secret model identity accepted by app and VS Code controls. */
export const sessionModelSelectionSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  modelRef: z.string().min(3),
}).strict();
export type SessionModelSelection = z.infer<typeof sessionModelSelectionSchema>;

/** Canonical state shared by every runtime adapter. It contains no CLI-specific fields. */
export const canonicalSessionStateSchema = z.object({
  objective: z.string(),
  taskId: z.string().nullable(),
  completed: z.array(z.string()),
  pending: z.array(z.string()),
  decisions: z.array(z.string()),
  blockers: z.array(z.string()),
  relevantFiles: z.array(z.string()),
  lastAction: z.string().nullable(),
  lastValidation: z.string().nullable(),
  /** Optional keeps sessions written before Phase 5 readable. */
  taskState: taskStateSchema.optional(),
}).strict();
export type CanonicalSessionState = z.infer<typeof canonicalSessionStateSchema>;

export const sessionEventKindSchema = z.enum([
  'started',
  'user_note',
  'assistant_note',
  'tool_observation',
  'checkpoint',
  'runtime_switch',
  'reconciled',
  'external_recovery',
  'completed',
  'runtime_launch',
  'runtime_failure',
  'runtime_fallback',
  'performance_outcome',
]);
export type SessionEventKind = z.infer<typeof sessionEventKindSchema>;

export interface ExecutionSession {
  id: string;
  projectId: string;
  compilationId: string | null;
  taskId: string | null;
  runtime: SessionRuntime;
  binding: RuntimeBinding;
  userInstruction: string;
  status: SessionStatus;
  runtimeCwd: string | null;
  state: CanonicalSessionState;
  baseCommit: string | null;
  lastKnownHead: string | null;
  recoveryReason: string | null;
  startedAt: string;
  lastActiveAt: string;
  endedAt: string | null;
}

export interface SessionEvent {
  id: string;
  sessionId: string;
  projectId: string;
  kind: SessionEventKind;
  runtime: SessionRuntime | null;
  content: string;
  metadata: Record<string, string>;
  createdAt: string;
}

export function emptySessionState(): CanonicalSessionState {
  return {
    objective: '',
    taskId: null,
    completed: [],
    pending: [],
    decisions: [],
    blockers: [],
    relevantFiles: [],
    lastAction: null,
    lastValidation: null,
    taskState: createTaskState(),
  };
}

export function emptyRuntimeBinding(): RuntimeBinding {
  return {
    providerId: null,
    modelId: null,
    modelRef: null,
    variant: null,
    runtimeSessionId: null,
    detectedVersion: null,
    capabilities: [],
  };
}
