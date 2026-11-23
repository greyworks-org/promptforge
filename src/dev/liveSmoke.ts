import { executeSessionViaGateway } from '../gateway/executeSession';
import { invokeIpc } from '../ipc';
import { availableCatalogModelIds } from '../router/route';
import { appendSessionEvent, finishExecutionSession, renderSessionTask, startExecutionSession, updateSessionInstruction, updateSessionState } from '../sessions/executionSessionService';
import type { ExecutionSession } from '../sessions/types';
import { getActiveProject, getProjectByRepoPath } from '../services/projectsService';
import { listProfiles } from '../services/settingsService';
import { detectRuntime } from '../services/runtimeService';

export const LIVE_SMOKE_MARKER = 'PROMPTFORGE_SMOKE_OK';
export const LIVE_SMOKE_INSTRUCTION = `Inspect the active project and reply with exactly: ${LIVE_SMOKE_MARKER}. Do not modify files.`;

export interface LiveSmokeVerification {
  expectedMarker: string;
  matched: boolean;
  evidence: string;
}

export interface LiveSmokeResult {
  projectId: string;
  sessionId: string;
  runtime: 'opencode';
  approvedModelIds: string[];
  configuredProviderIds: string[];
  selectedModel: string | null;
  finalModel: string | null;
  actualModelRef: string | null;
  gateway: string;
  response: string;
  verification: LiveSmokeVerification;
  taskState: 'completed' | 'failed';
}

export function verifySmokeMarker(response: string, expectedMarker = LIVE_SMOKE_MARKER): LiveSmokeVerification {
  const expected = expectedMarker.trim();
  const matched = response.trim() === expected;
  return {
    expectedMarker: expected,
    matched,
    evidence: matched
      ? `Response matched the exact smoke marker '${expected}'.`
      : `Response did not exactly match the smoke marker '${expected}'.`,
  };
}

async function smokeProjectOrThrow(repoPath?: string): Promise<{ id: string; repoPath: string }> {
  const project = repoPath?.trim() !== '' && repoPath !== undefined
    ? await getProjectByRepoPath(repoPath)
    : await getActiveProject();
  if (project === null) throw new Error('Live smoke requires an active registered project.');
  return { id: project.id, repoPath: project.repoPath };
}

function smokeState(session: ExecutionSession, verification: LiveSmokeVerification): ExecutionSession['state'] {
  return {
    ...session.state,
    objective: LIVE_SMOKE_INSTRUCTION,
    completed: verification.matched ? [verification.evidence] : [],
    pending: verification.matched ? [] : [verification.evidence],
    lastAction: 'Autonomous development live smoke execution',
    lastValidation: verification.evidence,
  };
}

/** Development-only entry point. It uses the production router/session/gateway path. */
export async function runDevelopmentLiveSmoke(repoPath?: string): Promise<LiveSmokeResult> {
  const project = await smokeProjectOrThrow(repoPath);
  const profiles = await listProfiles();
  const approvedModelIds = availableCatalogModelIds(profiles);
  if (approvedModelIds.length === 0) {
    throw new Error('Live smoke requires at least one configured approved provider profile.');
  }
  const runtime = await detectRuntime('opencode');
  if (!runtime.installed || !runtime.canLaunch) {
    throw new Error(runtime.error ?? 'OpenCode runtime is unavailable for the live smoke.');
  }

  const session = await startExecutionSession({ projectId: project.id, runtime: 'opencode', task: null });
  await updateSessionInstruction(project.id, session.id, LIVE_SMOKE_INSTRUCTION);
  const prompt = await renderSessionTask(project.id, session.id, LIVE_SMOKE_INSTRUCTION);
  try {
    const execution = await executeSessionViaGateway({
      projectId: project.id,
      sessionId: session.id,
      mode: 'start',
      continuationPrompt: prompt,
      captureResponse: true,
    });
    const response = execution.response ?? '';
    const verification = verifySmokeMarker(response);
    const state = smokeState(session, verification);
    await updateSessionState(project.id, session.id, state);
    await appendSessionEvent(
      project.id,
      session.id,
      'tool_observation',
      `Development live smoke verification: ${verification.matched ? 'PASS' : 'FAIL'}. ${verification.evidence}`,
      null,
      {
        smoke: 'development-live',
        verification: verification.matched ? 'PASS' : 'FAIL',
        expectedMarker: verification.expectedMarker,
        selectedModel: execution.finalModel ?? execution.requestedModel ?? '',
        gateway: execution.gateway,
      },
    );
    if (verification.matched) {
      await finishExecutionSession(project.id, session.id, 'completed');
    } else {
      await finishExecutionSession(project.id, session.id, 'failed');
    }
    return {
      projectId: project.id,
      sessionId: session.id,
      runtime: 'opencode',
      approvedModelIds,
      configuredProviderIds: [...new Set(profiles.map((profile) => profile.providerId).filter((id): id is string => id !== undefined))],
      selectedModel: execution.requestedModel,
      finalModel: execution.finalModel,
      actualModelRef: execution.executionModelRef,
      gateway: execution.gateway,
      response,
      verification,
      taskState: verification.matched ? 'completed' : 'failed',
    };
  } catch (error) {
    await appendSessionEvent(
      project.id,
      session.id,
      'tool_observation',
      `Development live smoke failed before verification: ${error instanceof Error ? error.message : 'unknown execution failure'}`,
      null,
      { smoke: 'development-live', verification: 'NOT_RUN' },
    );
    throw error;
  }
}

export function liveSmokeReport(result: LiveSmokeResult): Record<string, string> {
  return {
    projectId: result.projectId,
    sessionId: result.sessionId,
    runtime: result.runtime,
    approvedModelIds: result.approvedModelIds.join(','),
    configuredProviderIds: result.configuredProviderIds.join(','),
    selectedModel: result.selectedModel ?? '',
    finalModel: result.finalModel ?? '',
    actualModelRef: result.actualModelRef ?? '',
    gateway: result.gateway,
    response: result.response.slice(0, 500),
    verification: result.verification.matched ? 'PASS' : 'FAIL',
    taskState: result.taskState,
  };
}

export async function reportLiveSmoke(result: LiveSmokeResult): Promise<void> {
  await invokeIpc('dev_smoke_report', { report: JSON.stringify(liveSmokeReport(result)) });
}

export async function reportLiveSmokeFailure(error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : 'Development live smoke failed.';
  await invokeIpc('dev_smoke_report', { report: JSON.stringify({ status: 'FAILED', message }) });
}
