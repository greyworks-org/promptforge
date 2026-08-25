import { executeSessionViaGateway } from '../gateway/executeSession';
import { invokeIpc } from '../ipc';
import { availableCatalogModelIds } from '../router/route';
import { appendSessionEvent, finishExecutionSession, renderSessionTask, startExecutionSession, updateSessionState } from '../sessions/executionSessionService';
import type { ExecutionSession } from '../sessions/types';
import { readTextFile } from '../services/projectFs';
import { getActiveProject, getProjectByRepoPath } from '../services/projectsService';
import { listProfiles } from '../services/settingsService';
import { detectRuntime } from '../services/runtimeService';

export const LIVE_SMOKE_INSTRUCTION = 'Inspect the active project and return its package name. Do not modify files.';

export interface LiveSmokeVerification {
  expectedPackageName: string;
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
  gateway: string;
  response: string;
  verification: LiveSmokeVerification;
  taskState: 'completed' | 'failed';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function verifyPackageName(response: string, expectedPackageName: string): LiveSmokeVerification {
  const expected = expectedPackageName.trim();
  const matched = expected !== ''
    && new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(expected)}(?:$|[^a-z0-9_-])`, 'i').test(response);
  return {
    expectedPackageName: expected,
    matched,
    evidence: matched
      ? `Response contained the active project's package name '${expected}'.`
      : `Response did not contain the active project's package name '${expected}'.`,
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

  const packageJson = JSON.parse(await readTextFile(project.id, 'package.json')) as { name?: unknown };
  if (typeof packageJson.name !== 'string' || packageJson.name.trim() === '') {
    throw new Error('The active project package.json has no usable name.');
  }

  const session = await startExecutionSession({ projectId: project.id, runtime: 'opencode', task: null });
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
    const verification = verifyPackageName(response, packageJson.name);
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
        expectedPackageName: verification.expectedPackageName,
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
