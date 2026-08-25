import { describe, expect, it } from 'vitest';
import { verifyPackageName } from './liveSmoke';

describe('development live smoke verification', () => {
  it('accepts the active package name in a real response', () => {
    expect(verifyPackageName('The package name is "promptforge-local".', 'promptforge-local').matched).toBe(true);
  });

  it('does not accept a package-name substring', () => {
    expect(verifyPackageName('promptforge-local-copy', 'promptforge-local').matched).toBe(false);
  });
});
