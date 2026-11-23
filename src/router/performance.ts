import { classifyTask } from './classify';
import type { RouterComplexity, RouterTaskType, TaskClassification } from './types';
import type { ExecutionSession } from '../sessions/types';
import { catalogModel } from '../models/catalog';

export const MIN_HISTORICAL_SAMPLES = 5;
export const MAX_RECENT_HISTORICAL_OUTCOMES = 50;
export const HISTORICAL_WINDOW_DAYS = 90;

export interface HistoricalExecutionOutcome {
  modelId: string;
  taskType: RouterTaskType;
  complexity: RouterComplexity;
  success: boolean;
  verificationSuccess: boolean;
  fallbackUsed: boolean;
  latencyMs: number | null;
  failureCode: string | null;
  recordedAt: string;
}

export interface HistoricalPerformanceSignal {
  modelId: string;
  sampleCount: number;
  verifiedSuccessRate: number;
  recentSuccessRate: number;
  failureRate: number;
  fallbackRate: number;
  score: number;
}

export interface HistoricalSessionEvent {
  kind: string;
  content?: string;
  metadata: Record<string, string>;
}

export interface HistoricalSessionSnapshot {
  status: ExecutionSession['status'] | string;
  binding: Pick<ExecutionSession['binding'], 'modelId'>;
  userInstruction: string;
  startedAt: string;
  endedAt: string | null;
  state: Pick<ExecutionSession['state'], 'taskState'>;
}

function isRouterTaskType(value: string): value is RouterTaskType {
  return ['frontend', 'backend', 'app_build', 'bug_fix', 'refactor', 'research', 'analysis', 'multimodal_analysis', 'content', 'other'].includes(value);
}

function isRouterComplexity(value: string): value is RouterComplexity {
  return value === 'low' || value === 'medium' || value === 'high';
}

function boolValue(value: string | undefined): boolean | null {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function modelFromEvents(session: HistoricalSessionSnapshot, events: HistoricalSessionEvent[]): string | null {
  if (session.binding.modelId?.trim()) return session.binding.modelId.trim();
  for (const event of [...events].reverse()) {
    const model = event.metadata.finalSuccessfulModel || event.metadata.final_model || event.metadata.attemptedModel || event.metadata.attempted_model;
    if (model?.trim()) return model.trim();
  }
  return null;
}

function verificationSucceeded(session: HistoricalSessionSnapshot, events: HistoricalSessionEvent[]): boolean {
  if ((session.state.taskState?.verificationEvidence?.length ?? 0) > 0) return true;
  return events.some((event) => {
    if (event.kind !== 'tool_observation') return false;
    return event.metadata.verification === 'PASS'
      || event.metadata.outcome === 'READY'
      || /verification:\s*(pass|ready)\b/i.test(event.content ?? '');
  });
}

function taskClassification(session: HistoricalSessionSnapshot, events: HistoricalSessionEvent[]): TaskClassification {
  const fallback = classifyTask(session.userInstruction);
  const routing = [...events].reverse().find((event) => event.metadata.taskType || event.metadata.task_type);
  const taskType = routing?.metadata.taskType || routing?.metadata.task_type;
  const complexity = routing?.metadata.complexity;
  return {
    ...fallback,
    taskType: taskType && isRouterTaskType(taskType) ? taskType : fallback.taskType,
    complexity: complexity && isRouterComplexity(complexity) ? complexity : fallback.complexity,
  };
}

/** Derives a compact outcome. Prompt text and runtime transcript never enter the record. */
export function deriveHistoricalOutcome(
  session: HistoricalSessionSnapshot,
  events: HistoricalSessionEvent[],
  recordedAt = new Date().toISOString(),
): HistoricalExecutionOutcome | null {
  const modelId = modelFromEvents(session, events);
  if (modelId === null) return null;
  const classification = taskClassification(session, events);
  const ended = session.endedAt === null ? Date.parse(recordedAt) : Date.parse(session.endedAt);
  const started = Date.parse(session.startedAt);
  const latencyMs = Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : null;
  const failure = [...events].reverse().find((event) => event.kind === 'runtime_failure');
  const fallbackUsed = events.some((event) => event.kind === 'runtime_fallback'
    || event.metadata.fallbackUsed === 'true'
    || event.metadata.fallback_used === 'true');
  return {
    modelId,
    taskType: classification.taskType,
    complexity: classification.complexity,
    success: session.status === 'completed',
    verificationSuccess: verificationSucceeded(session, events),
    fallbackUsed,
    latencyMs,
    failureCode: failure?.metadata.failureCode || failure?.metadata.failure_code || null,
    recordedAt,
  };
}

export function performanceOutcomeMetadata(outcome: HistoricalExecutionOutcome): Record<string, string> {
  return {
    model_id: outcome.modelId,
    task_type: outcome.taskType,
    complexity: outcome.complexity,
    success: String(outcome.success),
    verification_success: String(outcome.verificationSuccess),
    fallback_used: String(outcome.fallbackUsed),
    latency_ms: outcome.latencyMs === null ? '' : String(outcome.latencyMs),
    failure_code: outcome.failureCode ?? '',
    recorded_at: outcome.recordedAt,
  };
}

export function parsePerformanceOutcome(metadata: Record<string, string>): HistoricalExecutionOutcome | null {
  const modelId = metadata.model_id?.trim();
  const taskType = metadata.task_type;
  const complexity = metadata.complexity;
  const success = boolValue(metadata.success);
  const verificationSuccess = boolValue(metadata.verification_success);
  const fallbackUsed = boolValue(metadata.fallback_used);
  const recordedAt = metadata.recorded_at;
  if (!modelId || !taskType || !isRouterTaskType(taskType) || !complexity || !isRouterComplexity(complexity)
    || success === null || verificationSuccess === null || fallbackUsed === null || !recordedAt || !Number.isFinite(Date.parse(recordedAt))) {
    return null;
  }
  const latency = metadata.latency_ms === '' ? null : Number(metadata.latency_ms);
  return {
    modelId,
    taskType,
    complexity,
    success,
    verificationSuccess,
    fallbackUsed,
    latencyMs: latency === null || !Number.isFinite(latency) || latency < 0 ? null : latency,
    failureCode: metadata.failure_code?.trim() || null,
    recordedAt,
  };
}

function historyEligible(classification: TaskClassification): boolean {
  return classification.complexity !== 'high'
    && classification.preferences.costSensitivity !== 'high'
    && !classification.flags.needsResearch
    && !classification.flags.needsMultimodal
    && !classification.flags.needsLargeContext;
}

function recentRelevantOutcomes(
  modelId: string,
  classification: TaskClassification,
  history: HistoricalExecutionOutcome[],
  now: number,
): HistoricalExecutionOutcome[] {
  const cutoff = now - HISTORICAL_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  return history
    .filter((outcome) => outcome.modelId === modelId && outcome.taskType === classification.taskType)
    .filter((outcome) => {
      const time = Date.parse(outcome.recordedAt);
      return Number.isFinite(time) && time >= cutoff && time <= now;
    })
    .sort((left, right) => Date.parse(right.recordedAt) - Date.parse(left.recordedAt))
    .slice(0, MAX_RECENT_HISTORICAL_OUTCOMES);
}

export function historicalPerformanceSignal(
  modelId: string,
  classification: TaskClassification,
  history: HistoricalExecutionOutcome[] = [],
  now = Date.now(),
): HistoricalPerformanceSignal | null {
  if (!historyEligible(classification)) return null;
  const outcomes = recentRelevantOutcomes(modelId, classification, history, now);
  if (outcomes.length < MIN_HISTORICAL_SAMPLES) return null;
  const totalWeight = outcomes.reduce((sum, _outcome, index) => sum + (1 - index / (outcomes.length * 2)), 0);
  const recentSuccessWeight = outcomes.reduce((sum, outcome, index) => sum + (outcome.success ? (1 - index / (outcomes.length * 2)) : 0), 0);
  const verifiedSuccessRate = outcomes.filter((outcome) => outcome.success && outcome.verificationSuccess).length / outcomes.length;
  const recentSuccessRate = recentSuccessWeight / totalWeight;
  const failureRate = outcomes.filter((outcome) => !outcome.success).length / outcomes.length;
  const fallbackRate = outcomes.filter((outcome) => outcome.fallbackUsed).length / outcomes.length;
  const score = verifiedSuccessRate * 60 + recentSuccessRate * 20 - failureRate * 10 - fallbackRate * 5;
  return {
    modelId,
    sampleCount: outcomes.length,
    verifiedSuccessRate,
    recentSuccessRate,
    failureRate,
    fallbackRate,
    score,
  };
}

export function historicalReason(signal: HistoricalPerformanceSignal, taskType: RouterTaskType): string {
  const label = catalogModel(signal.modelId)?.displayName ?? signal.modelId;
  return `${label} promoted based on ${signal.sampleCount} recent ${taskType} tasks with ${Math.round(signal.verifiedSuccessRate * 100)}% historical verified success.`;
}
