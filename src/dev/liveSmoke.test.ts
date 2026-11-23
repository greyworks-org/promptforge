import { describe, expect, it } from 'vitest';
import { verifySmokeMarker } from './liveSmoke';

describe('development live smoke verification', () => {
  it('accepts the exact smoke marker in a real response', () => {
    expect(verifySmokeMarker('PROMPTFORGE_SMOKE_OK').matched).toBe(true);
  });

  it('rejects a response that contains extra text', () => {
    expect(verifySmokeMarker('PROMPTFORGE_SMOKE_OK extra').matched).toBe(false);
  });
});
