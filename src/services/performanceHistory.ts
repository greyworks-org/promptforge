import { listExecutionSessions, listSessionEvents } from '../sessions/executionSessionService';
import {
  parsePerformanceOutcome,
  type HistoricalExecutionOutcome,
} from '../router/performance';

export const PERFORMANCE_HISTORY_SESSION_LIMIT = 50;

/** Read only compact performance events. Prompt/transcript content is never loaded into the router signal. */
export async function listModelPerformanceHistory(
  projectId: string,
  sessionLimit = PERFORMANCE_HISTORY_SESSION_LIMIT,
): Promise<HistoricalExecutionOutcome[]> {
  const sessions = (await listExecutionSessions(projectId)).slice(0, sessionLimit);
  const groups = await Promise.all(sessions.map(async (session) => listSessionEvents(projectId, session.id)));
  return groups
    .flat()
    .filter((event) => event.kind === 'performance_outcome')
    .map((event) => parsePerformanceOutcome(event.metadata))
    .filter((outcome): outcome is HistoricalExecutionOutcome => outcome !== null)
    .sort((left, right) => Date.parse(right.recordedAt) - Date.parse(left.recordedAt));
}
