/**
 * Prompt Version Management
 *
 * Centralized version tracking for all extraction prompts.
 * Increment version when prompt logic changes significantly.
 */

export type PromptType = 'diff-summary' | 'viewpoint-map' | 'code-tips';

/**
 * Version history entry
 */
interface VersionHistoryEntry {
  version: string;
  date: string;
  description: string;
}

/**
 * Prompt version metadata with change history
 */
interface PromptVersionInfo {
  current: string;
  history: VersionHistoryEntry[];
}

/**
 * Structured prompt versions with full change history
 *
 * Version format: MAJOR.MINOR
 * - MAJOR: Breaking changes to output structure
 * - MINOR: Improvements to prompt quality
 */
export const PROMPT_VERSION_INFO: Record<PromptType, PromptVersionInfo> = {
  'diff-summary': {
    current: '1.9',
    history: [
      {
        version: '1.9',
        date: '2026-12-27',
        description:
          'Stop asking the LLM to copy article IDs (attached in code instead); drop only the topics whose description fails validation instead of regenerating the whole response',
      },
      {
        version: '1.8',
        date: '2026-08-16',
        description:
          'Move threshold/type classification and generic-topic exclusion out of the prompt into topic-classifier.ts; enforce banned description terms via Zod instead of prose self-check',
      },
      {
        version: '1.7',
        date: '2026-01-05',
        description:
          'Exclude generic topics (ai, llm, 機械学習) that match too broadly in search',
      },
      {
        version: '1.6',
        date: '2026-01-05',
        description:
          'Fix example output to not contain forbidden patterns (critical fix)',
      },
      {
        version: '1.5',
        date: '2026-01-05',
        description:
          'Ban entire words (見出し, 記事, 関心, 注目) and add rewriting tips',
      },
      {
        version: '1.4',
        date: '2026-01-05',
        description:
          'Strict forbidden word list to eliminate generic patterns like 見出しが多く, 関心が高い',
      },
      {
        version: '1.3',
        date: '2026-01-05',
        description:
          'Require meaningful insights (why it matters) instead of just listing headlines',
      },
      {
        version: '1.2',
        date: '2026-01-05',
        description:
          'Add minimum threshold (3+ articles) to filter out noise from minor changes',
      },
      {
        version: '1.1',
        date: '2026-01-05',
        description:
          'Improved description quality: require numbers and specific keywords from headlines',
      },
      {
        version: '1.0',
        date: '2026-01-04',
        description: 'Initial version with change detection and categorization',
      },
    ],
  },
  'viewpoint-map': {
    current: '1.0',
    history: [
      {
        version: '1.0',
        date: '2026-01-04',
        description:
          'Initial version with issue extraction and stance analysis',
      },
    ],
  },
  'code-tips': {
    current: '1.0',
    history: [
      {
        version: '1.0',
        date: '2026-01-04',
        description:
          'Initial version with code block extraction and quality scoring',
      },
    ],
  },
};

/**
 * Current prompt versions (for backward compatibility)
 */
export const PROMPT_VERSIONS: Record<PromptType, string> = Object.fromEntries(
  Object.entries(PROMPT_VERSION_INFO).map(([key, info]) => [key, info.current])
) as Record<PromptType, string>;

/**
 * Get the current version for a prompt type
 */
export function getPromptVersion(type: PromptType): string {
  return PROMPT_VERSION_INFO[type].current;
}

/**
 * Get the full version history for a prompt type
 */
export function getPromptVersionHistory(
  type: PromptType
): VersionHistoryEntry[] {
  return PROMPT_VERSION_INFO[type].history;
}
