/**
 * t3Memory's own LLM jobs (dream --llm, rerank, …) run through agent CLIs that may log the call as
 * a regular session. Every such prompt starts with this marker so the session is never indexed.
 */
export const T3MEMORY_INTERNAL_MARKER = '[t3memory:internal-llm-task]';

const LEGACY_INTERNAL_PREFIXES = [
  'You are cleaning conversation metadata for a local coding-agent search index',
  'Distill durable long-term memories from this user',
];

export function isT3MemoryInternalPrompt(text: string | null | undefined): boolean {
  if (!text) return false;
  const head = text.trimStart().slice(0, 400);
  return head.includes(T3MEMORY_INTERNAL_MARKER) || LEGACY_INTERNAL_PREFIXES.some((p) => head.startsWith(p));
}
