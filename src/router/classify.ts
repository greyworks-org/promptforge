import type {
  RouterComplexity,
  RouterFlags,
  RouterTaskType,
  TaskClassification,
} from './types';

/**
 * Deterministic task classification (Phase 1 intent routing).
 *
 * Pure keyword/phrase heuristics over the raw task text. No model calls — the
 * classifier must produce identical output for identical input. Word-boundary
 * matching avoids substring false positives ("fix" must not match "prefix").
 */

function escapeRegExp(term: string): string {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function termRegex(term: string): RegExp {
  const pattern = escapeRegExp(term.trim()).replace(/\s+/g, '[\\s-]+');
  return new RegExp(`\\b${pattern}\\b`, 'i');
}

function hasAny(text: string, terms: readonly string[]): boolean {
  return terms.some((term) => termRegex(term).test(text));
}

const MULTIMODAL_TERMS = [
  'image', 'screenshot', 'screenshots', 'video', 'audio', 'photo', 'picture',
  'diagram', 'chart', 'ocr', 'transcribe', 'transcription', 'multimodal',
  'vision', 'mockup', 'wireframe', 'pdf', 'look at this', 'analyze this image',
] as const;

const RESEARCH_TERMS = [
  'research', 'investigate', 'survey', 'benchmark', 'literature',
  'state of the art', 'find out', 'explore options', 'which library',
  'which framework', 'pros and cons', 'compare', 'evaluate options',
] as const;

const ANALYSIS_TERMS = [
  'analyze', 'analysis', 'analyse', 'root cause', 'diagnose', 'audit',
  'measure', 'profile the', 'understand why', 'metrics', 'telemetry',
  'review the data', 'performance of',
] as const;

const FRONTEND_TERMS = [
  'frontend', 'front-end', 'ui', 'user interface', 'css', 'layout',
  'responsive', 'component', 'components', 'react', 'styling', 'tailwind',
  'design system', 'accessibility', 'a11y', 'button', 'modal', 'navbar',
  'landing page', 'web page', 'webpage', 'viewport', 'flexbox', 'dashboard',
] as const;

const BACKEND_TERMS = [
  'backend', 'back-end', 'api', 'server', 'endpoint', 'database', 'rest',
  'graphql', 'queue', 'microservice', 'worker', 'webhook', 'orm', 'redis',
  'postgres', 'sql', 'service layer', 'schema migration', 'authentication flow',
] as const;

const APP_BUILD_TERMS = [
  'build an app', 'create an app', 'new app', 'scaffold', 'mvp', 'prototype',
  'build a website', 'create a website', 'build a site', 'web app',
  'mobile app', 'desktop app', 'from scratch', 'greenfield', 'bootstrap a project',
] as const;

const BUG_FIX_TERMS = [
  'fix', 'bug', 'error', 'broken', 'crash', 'crashes', 'fails', 'failing',
  'failure', 'regression', 'not working', 'issue', 'defect', 'exception',
  'stack trace', 'throws', 'incorrect', 'wrong output',
] as const;

const REFACTOR_TERMS = [
  'refactor', 'restructure', 'reorganize', 'clean up', 'cleanup', 'simplify',
  'decouple', 'modularize', 'reduce duplication', 'technical debt', 'tech debt',
  're-architect', 'extract the',
] as const;

const CONTENT_TERMS = [
  'write a blog', 'blog post', 'documentation', 'article', 'readme',
  'tutorial', 'copywriting', 'release notes', 'changelog', 'draft a',
  'write documentation', 'write an article',
] as const;

const HIGH_COMPLEXITY_TERMS = [
  'complex', 'complicated', 'large-scale', 'large scale', 'across the codebase',
  'codebase-wide', 'entire codebase', 'whole codebase', 'many files',
  'architecture', 'architectural', 'end-to-end', 'distributed', 'monorepo',
  'multi-step', 'security-critical', 'breaking change', 'cross-cutting',
  'system-wide',
] as const;

const LOW_COMPLEXITY_TERMS = [
  'simple', 'trivial', 'tiny', 'small change', 'minor', 'typo', 'one-line',
  'one line', 'single file', 'quick fix', 'small tweak', 'cosmetic',
] as const;

const LARGE_CONTEXT_TERMS = [
  'large codebase', 'entire codebase', 'whole codebase', 'across the codebase',
  'codebase-wide', 'many files', 'monorepo', 'large context', 'long document',
  'repository-wide', 'system-wide', 'every file',
] as const;

const BROWSER_VERIFICATION_TERMS = [
  'browser', 'in the browser', 'mobile behavior', 'responsive', 'e2e',
  'end-to-end', 'cross-browser', 'viewport', 'visual behavior', 'ui behavior',
  'verify mobile', 'on mobile',
] as const;

const TEST_TERMS = [
  'test', 'tests', 'unit test', 'integration test', 'spec', 'coverage',
  'tdd', 'regression test', 'test plan',
] as const;

const HIGH_COST_TERMS = [
  'cheap', 'cheapest', 'low cost', 'low-cost', 'budget', 'cost-sensitive',
  'cost sensitive', 'minimize cost', 'save tokens', 'free tier', 'economical',
  'inexpensive', 'keep costs down',
] as const;

const LOW_COST_TERMS = [
  'best quality', 'highest quality', 'no budget limit', 'regardless of cost',
  'premium', 'most capable', 'quality first', 'best possible', 'spare no expense',
] as const;

function detectTaskType(text: string): RouterTaskType {
  // Precedence: strongest/most-specific signals first. Domain categories
  // (frontend/backend/app_build) outrank action categories (bug_fix/refactor)
  // so "fix responsive layout" classifies as frontend.
  if (hasAny(text, MULTIMODAL_TERMS)) return 'multimodal_analysis';
  if (hasAny(text, RESEARCH_TERMS)) return 'research';
  if (hasAny(text, ANALYSIS_TERMS)) return 'analysis';
  if (hasAny(text, FRONTEND_TERMS)) return 'frontend';
  if (hasAny(text, BACKEND_TERMS)) return 'backend';
  if (hasAny(text, APP_BUILD_TERMS)) return 'app_build';
  if (hasAny(text, BUG_FIX_TERMS)) return 'bug_fix';
  if (hasAny(text, REFACTOR_TERMS)) return 'refactor';
  if (hasAny(text, CONTENT_TERMS)) return 'content';
  return 'other';
}

function detectComplexity(text: string, flags: RouterFlags, taskType: RouterTaskType): RouterComplexity {
  let complexity: RouterComplexity = 'medium';
  if (hasAny(text, HIGH_COMPLEXITY_TERMS)) {
    complexity = 'high';
  } else if (hasAny(text, LOW_COMPLEXITY_TERMS)) {
    complexity = 'low';
  }
  // Large-context, multimodal and greenfield work is never truly "low".
  if (complexity === 'low'
    && (flags.needsLargeContext || flags.needsMultimodal || taskType === 'app_build')) {
    complexity = 'medium';
  }
  return complexity;
}

function detectFlags(text: string, taskType: RouterTaskType): RouterFlags {
  const needsCoding = ['frontend', 'backend', 'app_build', 'bug_fix', 'refactor'].includes(taskType);
  const needsResearch = ['research', 'analysis'].includes(taskType);
  const needsMultimodal = taskType === 'multimodal_analysis';
  // Large context is only inferred from explicit evidence, never from generic
  // words like website/app/build/frontend — ordinary builds stay on the coding
  // route instead of being promoted to the large-context/multimodal route.
  const needsLargeContext = hasAny(text, LARGE_CONTEXT_TERMS);
  const needsBrowserVerification = hasAny(text, BROWSER_VERIFICATION_TERMS)
    && (taskType === 'frontend' || needsCoding);
  const needsTests = hasAny(text, TEST_TERMS) || taskType === 'bug_fix';
  return {
    needsCoding,
    needsResearch,
    needsMultimodal,
    needsLargeContext,
    needsBrowserVerification,
    needsTests,
  };
}

function detectCostSensitivity(text: string): 'low' | 'medium' | 'high' {
  if (hasAny(text, HIGH_COST_TERMS)) return 'high';
  if (hasAny(text, LOW_COST_TERMS)) return 'low';
  return 'medium';
}

/** Classify a raw task description deterministically. */
export function classifyTask(rawText: string): TaskClassification {
  const text = rawText.toLowerCase();
  const taskType = detectTaskType(text);
  const flags = detectFlags(text, taskType);
  const complexity = detectComplexity(text, flags, taskType);
  return {
    taskType,
    complexity,
    flags,
    preferences: { costSensitivity: detectCostSensitivity(text) },
  };
}
