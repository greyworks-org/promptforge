import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ExecutionPlanPreview } from './ExecutionPlanPreview';
import { defaultProfile, type ProviderProfile } from '../schemas/providerProfile';

function configuredProfile(providerId: string, modelId: string): ProviderProfile {
  return {
    ...defaultProfile(),
    id: `profile-${providerId}`,
    label: `${providerId} profile`,
    providerId,
    baseUrl: `https://${providerId}.example/v1`,
    modelId,
  };
}

const ALL_PROVIDERS: ProviderProfile[] = [
  configuredProfile('google', 'gemini-configured'),
  configuredProfile('openai', 'luna-configured'),
  configuredProfile('qwen', 'qwen-configured'),
  configuredProfile('deepseek', 'deepseek-configured'),
];

describe('ExecutionPlanPreview', () => {
  it('renders nothing for a trivially short request', () => {
    const { container } = render(<ExecutionPlanPreview rawRequest="fix" profiles={ALL_PROVIDERS} />);
    expect(container.textContent).toBe('');
  });

  it('shows a coding recommendation with primary, fallback, verifier and verification', () => {
    render(
      <ExecutionPlanPreview
        rawRequest="Fix responsive layout and verify mobile behavior"
        profiles={ALL_PROVIDERS}
      />,
    );
    expect(screen.getByText(/Recommended execution plan/)).toBeTruthy();
    expect(screen.getByText('frontend')).toBeTruthy();
    // Model labels also appear in the rationale, so allow multiple matches.
    expect(screen.getAllByText(/Luna 5.6 High/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Codex/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Gemini 3.1 Pro Preview/).length).toBeGreaterThan(0);
    expect(screen.getByText(/build \+ typecheck \+ browser/)).toBeTruthy();
  });

  it('warns when no model is available to route', () => {
    render(
      <ExecutionPlanPreview rawRequest="Fix responsive layout and verify mobile behavior" profiles={[]} />,
    );
    expect(screen.getByText(/No configured model is available/)).toBeTruthy();
  });

  it('notes that manual selection still takes precedence', () => {
    render(
      <ExecutionPlanPreview rawRequest="Research the best database for our workload" profiles={ALL_PROVIDERS} />,
    );
    expect(screen.getByText(/manual model\/runtime selection still takes precedence/)).toBeTruthy();
  });
});
