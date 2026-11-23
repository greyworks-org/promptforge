import { catalogModel } from '../models/catalog';
import type { ContinuationState } from '../handoff/continuationState';
import type { ExecutionSession, SessionEvent } from '../sessions/types';
import { createTaskState, type TaskState } from '../sessions/taskState';

export interface TaskProgressSummaryInput {
  session: ExecutionSession;
  events: SessionEvent[];
  continuationState?: ContinuationState | null;
  modelLabel?: string;
}

export interface TaskProgressSummaryData {
  goal: string;
  progress: string;
  now: string;
  blocker: string;
  verified: string[];
  next: string;
  model: string;
  gateway: 'Direct' | 'OmniRoute';
  fallback: string | null;
  providerRetry: string | null;
}

function unique(items: string[]): string[] {
  return [...new Set(items.map((item) => item.trim()).filter((item) => item.length > 0))];
}

function taskStateFor(input: TaskProgressSummaryInput): TaskState {
  return input.continuationState?.taskState
    ?? input.session.state.taskState
    ?? createTaskState({
      currentGoal: input.session.state.objective,
      filesChanged: input.session.state.relevantFiles,
      decisionsMade: input.session.state.decisions,
      currentBlocker: input.session.state.blockers[0] ?? null,
      nextStep: input.session.state.lastAction ?? '',
    });
}

function friendlyBlocker(value: string | null): string {
  if (value === null || value.trim() === '') return 'None';
  const blocker = value.replace(/\s+/g, ' ').trim();
  if (/(quota|rate[- ]?limit|429)/i.test(blocker)) return 'Provider quota exhausted';
  if (/(oauth|sign[ -]?in|authorization)/i.test(blocker)) return 'Waiting for user OAuth';
  if (/(credential|api key|authentication|\bauth\b)/i.test(blocker)) return 'Missing credential';
  if (/(build|compile|typecheck)/i.test(blocker)) return 'Build failure';
  return blocker.slice(0, 160);
}

function modelName(modelId: string | null): string {
  if (modelId === null || modelId.trim() === '') return 'Unknown';
  return catalogModel(modelId)?.displayName ?? modelId;
}

function startedEvent(events: SessionEvent[]): SessionEvent | null {
  return [...events].reverse().find((event) => event.kind === 'started') ?? null;
}

function fallbackEvent(events: SessionEvent[]): SessionEvent | null {
  return [...events].reverse().find((event) => event.kind === 'runtime_fallback') ?? null;
}

function gatewayName(event: SessionEvent | null): 'Direct' | 'OmniRoute' {
  return event?.metadata?.gateway?.toLowerCase() === 'omniroute' ? 'OmniRoute' : 'Direct';
}

function fallbackReason(reason: string | undefined, availability: string | undefined): string {
  const source = reason?.match(/skipped:\s*([^\.]+)/i)?.[1] ?? availability ?? 'unavailable';
  if (/(quota|rate)/i.test(source)) return 'quota exhausted';
  if (/provider/i.test(source)) return 'provider unavailable';
  return 'unavailable';
}

function fallbackText(event: SessionEvent | null): string | null {
  const metadata = event?.metadata;
  if (metadata === undefined) return null;
  if (event?.kind === 'runtime_fallback') {
    const primary = metadata.primary_model;
    const finalModel = metadata.final_model || metadata.fallback_model;
    if (!primary || !finalModel || primary === finalModel) return null;
    return `Fallback used: ${modelName(primary)} → ${modelName(finalModel)} (${fallbackReason(metadata.failure_reason, metadata.failure_code)})`;
  }
  if (metadata.primary_skipped !== 'true') return null;
  const primary = metadata.router_primary;
  const finalModel = metadata.final_model;
  if (!primary || !finalModel || primary === finalModel) return null;
  let availability: string | undefined;
  try {
    const parsed: unknown = JSON.parse(metadata.availability ?? '{}');
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)[primary];
      if (typeof value === 'string') availability = value;
    }
  } catch {
    availability = undefined;
  }
  return `Fallback used: ${modelName(primary)} → ${modelName(finalModel)} (${fallbackReason(metadata.reason, availability)})`;
}

function providerRetryText(event: SessionEvent | null, session: ExecutionSession): string | null {
  if (event?.kind !== 'runtime_launch') return null;
  const rawAttempts = event.metadata.providerRetryAttempts;
  if (!rawAttempts) return null;
  try {
    const parsed: unknown = JSON.parse(rawAttempts);
    if (!Array.isArray(parsed)) return null;
    const attempts = parsed.filter((item): item is {
      route?: { providerId?: unknown };
      failureCode?: unknown;
      succeeded?: unknown;
    } => typeof item === 'object' && item !== null);
    const failed = attempts.find((attempt) => attempt.succeeded === false);
    const succeeded = attempts.find((attempt) => attempt.succeeded === true);
    const failedProvider = typeof failed?.route?.providerId === 'string' ? failed.route.providerId : null;
    const finalProvider = typeof succeeded?.route?.providerId === 'string'
      ? succeeded.route.providerId
      : null;
    if (failed === undefined || failedProvider === null || finalProvider === null) return null;
    const reason = typeof failed.failureCode === 'string'
      ? fallbackReason(`skipped: ${failed.failureCode}`, undefined)
      : 'provider failure';
    const semanticModel = event.metadata.semanticModel || session.binding.modelId || 'selected model';
    return `${modelName(semanticModel)} executed via ${finalProvider} after ${failedProvider} ${reason}.`;
  } catch {
    return null;
  }
}

function currentActivity(input: TaskProgressSummaryInput): string {
  const latest = [...input.events].reverse().find((event) => [
    'runtime_failure', 'runtime_fallback', 'runtime_launch', 'tool_observation', 'assistant_note',
  ].includes(event.kind));
  if (latest?.kind === 'runtime_failure') return 'Blocked';
  if (latest?.kind === 'runtime_fallback') return 'Continuing with the approved fallback';
  if (latest?.kind === 'runtime_launch') return `Executing on ${latest.runtime ?? input.session.runtime}`;
  if (latest?.kind === 'tool_observation') return 'Reviewing verification evidence';
  if (latest?.kind === 'assistant_note') {
    return latest.content.replace(/\s+/g, ' ').trim().slice(0, 160) || 'Working on task';
  }
  if (input.session.status === 'completed') return 'Completed';
  if (input.session.status === 'paused') return 'Paused';
  if (input.session.status === 'failed') return 'Failed';
  return 'Working on task';
}

export function deriveTaskProgressSummary(input: TaskProgressSummaryInput): TaskProgressSummaryData {
  const state = taskStateFor(input);
  const continuation = input.continuationState;
  const completed = continuation?.verifiedCompleted ?? input.session.state.completed;
  const remaining = continuation?.remaining ?? input.session.state.pending;
  const total = completed.length + remaining.length;
  const started = startedEvent(input.events);
  const fallback = fallbackEvent(input.events);
  const latestLaunch = [...input.events].reverse().find((event) => event.kind === 'runtime_launch') ?? null;
  const verified = unique(state.verificationEvidence.map((item) => item.fact));
  const now = currentActivity(input);
  const blocker = friendlyBlocker(state.currentBlocker ?? continuation?.blockers[0] ?? input.session.state.blockers[0] ?? null);
  return {
    goal: state.currentGoal || input.session.state.objective || 'Not recorded',
    progress: total > 0 ? `${Math.min(completed.length, total)}/${total}` : 'Unknown',
    now,
    blocker,
    verified,
    next: state.nextStep || continuation?.nextAction || 'Not recorded',
    model: input.modelLabel || modelName(input.session.binding.modelId),
    gateway: gatewayName(fallback ?? started),
    fallback: fallbackText(fallback ?? started),
    providerRetry: providerRetryText(latestLaunch, input.session),
  };
}

export function TaskProgressSummary(input: TaskProgressSummaryInput) {
  const summary = deriveTaskProgressSummary(input);
  return (
    <section aria-label="Task progress" className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-xs">
      <div className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
        <span className="font-medium text-zinc-700">Goal</span>
        <span>{summary.goal}</span>
        <span className="font-medium text-zinc-700">Progress</span>
        <span>{summary.progress}</span>
        <span className="font-medium text-zinc-700">Now</span>
        <span>{summary.now}</span>
        <span className="font-medium text-zinc-700">Blocker</span>
        <span>{summary.blocker}</span>
        <span className="font-medium text-zinc-700">Verified</span>
        <span>{summary.verified.length > 0 ? summary.verified.join(' · ') : 'None'}</span>
        <span className="font-medium text-zinc-700">Next</span>
        <span>{summary.next}</span>
        <span className="font-medium text-zinc-700">Model</span>
        <span>{summary.model}</span>
        <span className="font-medium text-zinc-700">Gateway</span>
        <span>{summary.gateway}</span>
        {summary.fallback && <><span className="font-medium text-zinc-700">Fallback used</span><span>{summary.fallback.replace(/^Fallback used:\s*/, '')}</span></>}
        {summary.providerRetry && <><span className="font-medium text-zinc-700">Provider route</span><span>{summary.providerRetry}</span></>}
      </div>
    </section>
  );
}
