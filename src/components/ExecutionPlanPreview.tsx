import { useMemo } from 'react';
import type { ProviderProfile } from '../schemas/providerProfile';
import { catalogModel } from '../models/catalog';
import { availableCatalogModelIds, recommendAndSelectExecutionPlan } from '../router/route';
import type { ExplicitSelection, RouterFlags } from '../router/types';
import type { HistoricalExecutionOutcome } from '../router/performance';

/**
 * Execution-plan preview (Phase 1 intent routing).
 *
 * A compact, read-only recommendation shown before execution. It never blocks
 * or replaces the manual selectors — an explicit user selection stays
 * authoritative. Kept deliberately small: detect → recommend → rationale.
 */

const RUNTIME_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  'qwen-code': 'Qwen Code',
  codex: 'Codex',
  opencode: 'OpenCode',
};

function modelLabel(modelId: string | null): string {
  if (modelId === null) return '—';
  return catalogModel(modelId)?.displayName ?? modelId;
}

function flagChips(flags: RouterFlags): string[] {
  const chips: string[] = [];
  if (flags.needsCoding) chips.push('coding');
  if (flags.needsResearch) chips.push('research');
  if (flags.needsMultimodal) chips.push('multimodal');
  if (flags.needsLargeContext) chips.push('large context');
  if (flags.needsBrowserVerification) chips.push('browser verification');
  if (flags.needsTests) chips.push('tests');
  return chips;
}

export interface ExecutionPlanPreviewProps {
  rawRequest: string;
  /** Configured provider profiles used to determine available models. */
  profiles: ProviderProfile[];
  /** Current explicit model/runtime choices, when the user supplied them. */
  explicitSelection?: ExplicitSelection | null;
  /** Compact project-scoped outcomes used only to rank approved candidates. */
  historicalOutcomes?: HistoricalExecutionOutcome[];
}

export function ExecutionPlanPreview({ rawRequest, profiles, explicitSelection = null, historicalOutcomes = [] }: ExecutionPlanPreviewProps) {
  const plan = useMemo(() => {
    if (rawRequest.trim().length < 6) return null;
    const available = availableCatalogModelIds(profiles);
    return { available, ...recommendAndSelectExecutionPlan(rawRequest, available, explicitSelection, historicalOutcomes) };
  }, [rawRequest, profiles, explicitSelection, historicalOutcomes]);

  if (plan === null) return null;

  const { classification, recommendation, selection } = plan;
  const chips = flagChips(classification.flags);

  return (
    <div className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium uppercase tracking-wide text-zinc-500">Recommended execution plan</p>
        <span className="text-zinc-400">confidence {Math.round(recommendation === null ? 0 : recommendation.confidence * 100)}%</span>
      </div>

      {/* Detected */}
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="rounded bg-zinc-200 px-1.5 py-0.5 font-medium text-zinc-700">{classification.taskType}</span>
        <span className="rounded bg-zinc-200 px-1.5 py-0.5 text-zinc-600">{classification.complexity}</span>
        {chips.map((chip) => (
          <span key={chip} className="rounded border border-zinc-300 px-1.5 py-0.5 text-zinc-500">{chip}</span>
        ))}
      </div>

      {recommendation === null ? (
        <p className="mt-2 text-amber-600">
          No configured model is available to route this task. Configure a provider in Settings.
        </p>
      ) : (
        <>
          {/* Recommended */}
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-zinc-700 sm:grid-cols-4">
            <div>
              <dt className="text-zinc-400">Primary</dt>
              <dd className="font-medium">
                {modelLabel(selection?.modelId ?? recommendation.primaryModel)}
                <span className="ml-1 text-zinc-400">· {RUNTIME_LABELS[selection?.runtime ?? recommendation.primaryRuntime] ?? selection?.runtime ?? recommendation.primaryRuntime}</span>
              </dd>
            </div>
            <div>
              <dt className="text-zinc-400">Fallback</dt>
              <dd className="font-medium">
                {recommendation.fallbackModels.length > 0 ? modelLabel(recommendation.fallbackModels[0]) : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-zinc-400">Verifier</dt>
              <dd className="font-medium">{modelLabel(recommendation.verifierModel)}</dd>
            </div>
            <div>
              <dt className="text-zinc-400">Verification</dt>
              <dd className="font-medium">{recommendation.verification.join(' + ')}</dd>
            </div>
          </dl>

          {/* Rationale */}
          <p className="mt-2 text-zinc-500">{selection?.metadata.reason ?? recommendation.rationale}</p>
          <p className="mt-1 text-[11px] text-zinc-400">
            Automatic selection is used unless a manual model/runtime choice overrides it.
          </p>
        </>
      )}
    </div>
  );
}
