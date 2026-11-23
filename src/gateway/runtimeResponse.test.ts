import { describe, expect, it } from 'vitest';
import { extractRuntimeFailure, extractRuntimeResponse } from './runtimeResponse';

describe('extractRuntimeResponse', () => {
  it('extracts assistant text from OpenCode JSON events', () => {
    const output = [
      JSON.stringify({ type: 'step_start', part: { text: 'ignored' } }),
      JSON.stringify({ type: 'text', part: { text: '"promptforge-local"' } }),
      JSON.stringify({ type: 'step_finish', part: { text: 'ignored' } }),
    ].join('\n');

    expect(extractRuntimeResponse(output)).toBe('"promptforge-local"');
  });

  it('returns null when no assistant text event exists', () => {
    expect(extractRuntimeResponse(JSON.stringify({ type: 'step_finish' }))).toBeNull();
  });

  it('bounds and trims a plain runtime response', () => {
    expect(extractRuntimeResponse('  promptforge-local  ')).toBe('promptforge-local');
  });

  it('ignores an OpenCode progress handoff and returns the later terminal message', () => {
    const progress = [
      '## Objective',
      '- Inspect the active project and return its package name.',
      '## Work State',
      '### Completed',
      '- Located the package manifests.',
      '### Active',
      '- Package name has not yet been read.',
      '## Next Move',
      '1. Read package.json.',
      'Continue if you have next steps.',
    ].join('\n');
    const output = [
      JSON.stringify({
        type: 'text',
        sessionID: 'ses_promptforge123',
        part: { type: 'text', messageID: 'msg-progress', text: progress },
      }),
      JSON.stringify({
        type: 'text',
        sessionID: 'ses_promptforge123',
        part: { type: 'text', messageID: 'msg-terminal', text: 'promptforge-local' },
      }),
    ].join('\n');

    expect(extractRuntimeResponse(output)).toBe('promptforge-local');
  });

  it('does not expose a progress handoff as a terminal response', () => {
    const progress = JSON.stringify({
      type: 'text',
      sessionID: 'ses_promptforge123',
      part: { type: 'text', messageID: 'msg-progress', text: '## Objective\n## Work State\n### Active\n## Next Move\nContinue if you have next steps.' },
    });

    expect(extractRuntimeResponse(progress)).toBeNull();
  });

  it('extracts a safe provider rate-limit failure from an OpenCode error event', () => {
    const output = JSON.stringify({
      type: 'error',
      error: {
        name: 'AI_APICallError',
        message: 'Rate limit reached for gpt-5.6-luna on tokens per min.',
      },
    });

    expect(extractRuntimeFailure(output)).toBe('Provider rate limit reached.');
  });
});
