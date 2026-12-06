import { normalizeCoachFactCandidate } from './coach-facts.js';

// Canonical goal facts remain in the existing user-visible Coach memory store.
// These fields are copied only from explicit user statements, never model advice.
export function weightGoalDetails(facts = []) {
  const candidates = (Array.isArray(facts) ? facts : []).filter(fact => fact?.kind === 'goal_signal' && !fact.supersededAt && !fact.superseded_at)
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  for (const candidate of candidates) {
    const text = String(candidate.fact ?? '');
    const mode = text.match(/^The trainee wants to (lose|gain|maintain) weight\b/i)?.[1]?.toLowerCase();
    if (!mode) continue;
    return {
      mode,
      targetWeightKg: Number(text.match(/; target weight (\d+(?:\.\d+)?) kg\b/)?.[1]) || null,
      reviewDate: text.match(/; review on (\d{4}-\d{2}-\d{2})\b/)?.[1] ?? null,
      preserveStrength: /; preserve strength\b/.test(text),
      factId: candidate.id ?? null
    };
  }
  return null;
}

export function explicitWeightGoalFact(text, { facts = [], today = new Date() } = {}) {
  text = String(text ?? '').replace(/[’]/g, "'");
  const prior = weightGoalDetails(facts);
  const declarations = [...text.matchAll(/\b(?:my goal is(?: now)?(?: to)?|i (?:want|aim|plan) to|i(?: am|'m) trying to)\s+(lose|reduce|gain|maintain)\s+(?:my |body )?(weight)\b/gi)];
  const declaration = declarations.at(-1);
  const mode = declaration ? (declaration[1].toLowerCase() === 'reduce' ? 'lose' : declaration[1].toLowerCase()) : prior?.mode;
  if (!mode) return null;
  // An unrelated lift target must not become a body-weight target.
  const target = text.match(/\b(?:my (?:target weight|weight target)(?: is)?|my target is|i want to weigh|(?:lose|reduce|gain) (?:my )?weight to)\s*(\d+(?:\.\d+)?)\s*(kg|kilograms?|lb|lbs|pounds?)\b/i);
  const targetIsWeight = target && (!/\b(?:bench|squat|deadlift|press|lift)\b/i.test(target.input) || /weight|weigh/i.test(target[0]));
  const removeTarget = /\b(?:remove|clear|drop) my (?:weight )?target\b/i.test(text);
  const review = text.match(/\breview (?:this |my (?:weight|goal|progress) )?on (\d{4}-\d{2}-\d{2})\b/i);
  const relativeReview = text.match(/\breview (?:this |my (?:weight|goal|progress) )?in (\d{1,3}) (days?|weeks?)\b/i);
  const preserve = /\b(?:preserv(?:e|ing)|retain(?:ing)?|keep(?:ing)?|maintain(?:ing)?) (?:my )?strength\b/i.test(text);
  const removeStrength = /\b(?:no longer|don't) (?:want|need) to (?:preserv(?:e|ing)|retain(?:ing)?|keep(?:ing)?|maintain(?:ing)?) (?:my )?strength\b/i.test(text);
  if (!declaration && !targetIsWeight && !removeTarget && !review && !relativeReview && !preserve && !removeStrength) return null;
  let targetWeightKg = removeTarget || (declaration && mode !== prior?.mode) ? null : prior?.targetWeightKg ?? null;
  if (targetIsWeight) {
    const value = Number(target[1]) / (/^(lb|pound)/i.test(target[2]) ? 2.20462 : 1);
    if (value >= 20 && value <= 300) targetWeightKg = Math.round(value * 10) / 10;
  }
  let reviewDate = prior?.reviewDate ?? null;
  if (review) {
    const parsed = new Date(`${review[1]}T00:00:00Z`);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === review[1]) reviewDate = review[1];
  } else if (relativeReview) {
    const days = Number(relativeReview[1]) * (/week/i.test(relativeReview[2]) ? 7 : 1);
    if (days > 0 && days <= 365) {
      const date = new Date(today);
      date.setUTCDate(date.getUTCDate() + days);
      reviewDate = date.toISOString().slice(0, 10);
    }
  }
  const preserveStrength = !removeStrength && (preserve || prior?.preserveStrength === true);
  const fact = `The trainee wants to ${mode} weight${targetWeightKg == null ? '' : `; target weight ${targetWeightKg} kg`}${reviewDate ? `; review on ${reviewDate}` : ''}${preserveStrength ? '; preserve strength' : ''}.`;
  return normalizeCoachFactCandidate({ kind: 'goal_signal', fact, confidence: 1 });
}
