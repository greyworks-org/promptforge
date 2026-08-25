import { describe, expect, it } from 'vitest';
import { extractRuntimeResponse } from './runtimeResponse';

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
});
