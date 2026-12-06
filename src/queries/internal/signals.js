// Priority-signal ranking shared by the context builders across the cycle,
// workout, ask, and vitals surfaces (programs + sessions + health domains), so it
// lives in internal/ with no back-imports from domain modules.
import { clampSignalDimension } from './tool-result.js';

export function rankPrioritySignals(candidates, { max = 5 } = {}) {
  const scored = (candidates ?? [])
    .filter((candidate) => candidate && candidate.summary)
    .map((candidate, index) => {
      const impact = clampSignalDimension(candidate.impact);
      const confidence = clampSignalDimension(candidate.confidence);
      const novelty = clampSignalDimension(candidate.novelty);
      const actionability = clampSignalDimension(candidate.actionability);
      const rawScore = (impact * 0.45) + (confidence * 0.2) + (novelty * 0.2) + (actionability * 0.15);
      return {
        id: candidate.id ?? `signal-${index + 1}`,
        category: candidate.category ?? 'general',
        summary: candidate.summary,
        detail: candidate.detail ?? null,
        components: { impact, confidence, novelty, actionability },
        rawScore
      };
    })
    .sort((a, b) => b.rawScore - a.rawScore)
    .slice(0, max);

  return scored.map((signal, index) => ({
    id: signal.id,
    category: signal.category,
    summary: signal.summary,
    detail: signal.detail,
    components: signal.components,
    score: Math.round(signal.rawScore * 10) / 10,
    rank: index + 1
  }));
}
