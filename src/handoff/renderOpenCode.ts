import type { HandoffSnapshot } from './snapshot';
import { renderCurrentContinuation } from './renderCurrentState';

export function renderHandoffOpenCode(snapshot: HandoffSnapshot): string {
  return renderCurrentContinuation(snapshot, 'OpenCode (Gemini)', ['AGENTS.md'], 'Continue');
}
