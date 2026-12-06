// Suggestions are optional continuations, never a second answer or an action.
export const COACH_FOLLOW_UP_INSTRUCTION = 'When you answer, offer two short followUpSuggestions the athlete could send next, written as their own requests and built on what your answer established. Use specific exercise or session names. Each should take the conversation in a different useful direction, such as the next decision, a related lift or a change they could ask for, without repeating the current question, an earlier request or something already answered. Do not invent a plateau, recovery problem, preference or numeric prescription. Avoid internal language such as evidence, exposure or next decision. Return [] only when asking for clarification, when limited, or when a proposal is ready to review.';

export const COACH_BENCH_PLAN_FOLLOW_UP_INSTRUCTION = [
  'If you recommend a definite change to Bench Press in the athlete’s recurring plan, and your answer gives the exact replacement target and workout scope, make the first followUpSuggestion a complete request to prepare that change.',
  'Include the exercise, exact changed values and units from the recommendation, and expressly say this is a recurring plan edit. For an edit wherever the lift appears, say "in every matching workout in my regular plan". If the change is only for one recurring workout day, put that day name in the request and still say it is in the regular plan. Do not narrow a change to one named workout day just because it currently has the only matching lift.',
  'Write a short, sendable request, for example "Prepare Bench Press at 3 sets of 8 at 67.5 kg in every matching workout in my regular plan." Use the actual recommendation, not the example values.',
  'When the athlete asks what you recommend before deciding, finish with advice and the follow-up. Wait for their request before preparing a proposal. Offering the follow-up leaves the plan unchanged, so include it when these conditions are met even if the athlete is asking for advice before deciding. Leave it out if the advice is to keep the plan, gives only a conditional tip or range, leaves an essential target or scope open, or concerns the next workout only.'
].join(' ');

export function isBenchPlanAdvice(intent, completion) {
  return completion.scope === 'answer'
    && Boolean(intent.entities?.exercises?.some(exercise => (exercise.canonical ?? exercise.displayName)?.toLowerCase() === 'bench press'));
}

export function waitsForBenchEditDecision(question, intent, completion) {
  return isBenchPlanAdvice(intent, completion) && /\b(?:advice only|just (?:your )?advice|advice before (?:i|we) decide|(?:do not|don['’]t) (?:prepare|draft|make) (?:an? |the )?(?:plan )?(?:edit|change))\b/i.test(question);
}

function normalized(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(my|the|a|an)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function similar(left, right) {
  if (left === right) return true;
  const a = new Set(left.split(' '));
  const b = new Set(right.split(' '));
  const overlap = [...a].filter(word => b.has(word)).length;
  return overlap >= 4 && overlap / new Set([...a, ...b]).size >= 0.8;
}

export function selectFollowUps(candidates, { question = '', answer = '', history = [], blockedSuggestions = [],
  status = 'answered', hasProposal = false, verificationStatus } = {}) {
  if (status !== 'answered' || hasProposal || ['degraded', 'fallback', 'failed'].includes(verificationStatus)) return [];
  // An unanswered question in the prose takes priority over optional branches.
  if (/\?\s*$/.test(answer.trim())) return [];
  const blocked = [question, ...history.filter(item => item.role === 'user').map(item => item.content),
    ...(answer.match(/[^.!?\n]*\?/g) ?? []), ...blockedSuggestions].map(normalized).filter(Boolean);
  const result = [];
  for (const value of Array.isArray(candidates) ? candidates : []) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text || text.length > 120 || /[\n\r<>`]|https?:\/\//i.test(text)) continue;
    const key = normalized(text);
    if (!key || blocked.some(item => similar(key, item))) continue;
    blocked.push(key);
    result.push(text);
    if (result.length === 2) break;
  }
  return result;
}
