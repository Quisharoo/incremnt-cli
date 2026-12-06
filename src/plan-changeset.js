import { canonicalExerciseName } from './queries/exercise-identity.js';
import { PROGRAM_DRAFT_LIMITS } from './program-draft.js';

// Single source of truth for the AI coach's <plan_changeset> block: extraction,
// JSON-shape validation, and normalization. Mirrors program-draft.js so both the
// runtime (askCoach drops invalid changesets) and the eval harness validate
// against the exact same rules.
//
// Qualitative edits use the iOS progression engine. set_prescription carries
// explicit user-supplied values through the same review/apply path; it never
// grants the model authority to invent a prescription.

export const PLAN_CHANGESET_VERSION = 1;

// v1 ships engine-grounded prescription/set ops plus tactical exercise swaps.
// Broader structural ops (reorder, add, remove) remain deferred.
export const VALID_PLAN_EDIT_OPS = new Set(['modify_prescription', 'modify_sets', 'swap', 'set_prescription', 'set_rest_prescription']);

export const VALID_PLAN_EDIT_DIRECTIONS = {
  modify_prescription: new Set(['deload_reset', 'progress']),
  modify_sets: new Set(['reduce_volume', 'increase_volume']),
  swap: new Set(['replace']),
  set_prescription: new Set(['exact']),
  set_rest_prescription: new Set(['exact'])
};

export const PLAN_CHANGESET_LIMITS = {
  summaryMaxLen: 280,
  exerciseMaxLen: 120,
  rationaleMaxLen: 400,
  minEdits: 1,
  // A whole-plan exercise refresh on a typical 4-5 day plan fits one review.
  maxEdits: 30
};

// An edit may ONLY carry these keys. weight / reps / sets / delta / etc.
// are deliberately excluded at the edit root. Explicit values belong only to
// the validated prescription of a set_prescription edit.
// `day` scopes an edit to one programme day by title. Only clients that advertise
// day-scoped edits receive it; older apps ignore it and would edit every day.
const ALLOWED_EDIT_KEYS = new Set(['op', 'exercise', 'direction', 'replacement', 'rationale', 'prescription', 'day']);
// startDate (yyyy-MM-dd) holds the change until that day. Coach sets it only for
// clients declaring plan_change_start_date_v1: older apps ignore it and apply at once.
const ALLOWED_CHANGESET_KEYS = new Set(['summary', 'edits', 'startDate']);
const ALLOWED_PROVENANCE_KEYS = new Set(['source', 'type', 'version', 'createdAt']);

function collapseBlankLines(text) {
  return String(text ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function hasOnlyAllowedKeys(value, allowedKeys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

export function normalizeRequestedPrescription(raw) {
  if (!hasOnlyAllowedKeys(raw, new Set(['sets', 'reps', 'weight', 'unit', 'restSeconds']))) return null;
  if (!['sets', 'reps', 'weight', 'restSeconds'].some(key => Object.hasOwn(raw, key))) return null;
  if (Object.hasOwn(raw, 'sets') && (!Number.isInteger(raw.sets) || raw.sets < 1 || raw.sets > PROGRAM_DRAFT_LIMITS.maxSetsPerExercise)) return null;
  if (Object.hasOwn(raw, 'reps') && (!Number.isInteger(raw.reps) || raw.reps < 1 || raw.reps > PROGRAM_DRAFT_LIMITS.maxReps)) return null;
  if (Object.hasOwn(raw, 'restSeconds') && (!Number.isInteger(raw.restSeconds) || raw.restSeconds < 1 || raw.restSeconds > 3600)) return null;
  if (Object.hasOwn(raw, 'weight')) {
    if (typeof raw.weight !== 'number' || !Number.isFinite(raw.weight) || raw.weight < 0 || !['kg', 'lb'].includes(raw.unit)) return null;
    if ((raw.unit === 'lb' ? raw.weight / 2.20462 : raw.weight) > PROGRAM_DRAFT_LIMITS.maxWeight) return null;
  } else if (Object.hasOwn(raw, 'unit')) return null;
  return { ...(raw.sets != null ? { sets: raw.sets } : {}), ...(raw.reps != null ? { reps: raw.reps } : {}),
    ...(raw.weight != null ? { weight: raw.weight, unit: raw.unit } : {}),
    ...(raw.restSeconds != null ? { restSeconds: raw.restSeconds } : {}) };
}

// Extract explicit values only; rest minutes convert to seconds. No inferred
// prescription or rounding is performed. Missing units require clarification.
const PRESCRIPTION_NUMBER_WORDS = Object.freeze({ zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 });

function prescriptionTextWithNumbers(text) {
  // Spoken numbers are still explicit athlete input. Normalize before matching
  // units, never fill omitted fields from an assistant response or a default.
  text = String(text ?? '');
  // Do not reinterpret only the tail of an unsupported compound number.
  if (new RegExp(`\\b(?:${Object.keys(PRESCRIPTION_NUMBER_WORDS).join('|')}|\\d+)\\s+(?:hundred|thousand|point)\\b`, 'i').test(text)) return '';
  text = text.replace(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[ -](one|two|three|four|five|six|seven|eight|nine)\b/gi,
    (_, tens, ones) => String(PRESCRIPTION_NUMBER_WORDS[tens.toLowerCase()] + PRESCRIPTION_NUMBER_WORDS[ones.toLowerCase()]));
  return text.replace(new RegExp(`\\b(${Object.keys(PRESCRIPTION_NUMBER_WORDS).join('|')})\\b`, 'gi'), word => String(PRESCRIPTION_NUMBER_WORDS[word.toLowerCase()]));
}

export function requestedPrescriptionFromText(text) {
  text = prescriptionTextWithNumbers(text);
  const result = {};
  const rest = /(?<![\d.-])(-?\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?)\s*(?:of\s+)?rest\b|\brest(?:\s+(?:for|at|to))?\s+(-?\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?)\b/i.exec(text);
  if (rest) result.restSeconds = Number(rest[1] ?? rest[3]) * (/^min/i.test(rest[2] ?? rest[4]) ? 60 : 1);
  const pair = /(?<![\d.-])(-?\d+(?:\.\d+)?)\s*(?:[x×]\s*|(?:working\s+)?sets?\s+(?:of\s+)?)(-?\d+(?:\.\d+)?)\b/i.exec(text);
  const sets = /(?<![\d.-])(-?\d+(?:\.\d+)?)\s*(?:working\s+)?sets?\b/i.exec(text);
  const reps = /(?<![\d.-])(-?\d+(?:\.\d+)?)\s*reps?\b/i.exec(text);
  const load = /(?<![\d.-])(-?\d+(?:[.,]\d+)?)\s*(kg|kilograms?|lbs?|pounds?)\b/i.exec(text);
  const unqualifiedLoad = /\bat\s+(-?\d+(?:[.,]\d+)?)(?!\d|[.,]\d)(?!\s*(?:reps?|sets?|seconds?|secs?|minutes?|mins?)\b)\b/i.exec(text);
  const unitOnly = /^\s*(kg|kilograms?|lbs?|pounds?)[.!]?\s*$/i.exec(text);
  if (pair || sets) result.sets = Number(pair?.[1] ?? sets[1]);
  if (pair || reps) result.reps = Number(pair?.[2] ?? reps[1]);
  if (load || unqualifiedLoad) result.weight = Number((load?.[1] ?? unqualifiedLoad[1]).replace(',', '.'));
  if (load || unitOnly) result.unit = /^(?:lb|pound)/i.test(load?.[2] ?? unitOnly[1]) ? 'lb' : 'kg';
  return result;
}

function requestedUnqualifiedLoadForExercise(text, mention, nextMention) {
  const prefix = text.slice(0, mention.start);
  if (!/(?:^|[.!?;,]\s*|\band\s+)(?:set|change)\s+$/i.test(prefix)) return undefined;
  const suffix = prescriptionTextWithNumbers(text.slice(mention.end, nextMention?.start));
  // "to 60", optionally followed by where it applies: "in my plan", "for the working sets".
  const load = /^\s+to\s+(-?\d+(?:[.,]\d+)?)(?=\s*(?:[.!?;,](?:\s|$)|$|(?:in|on|for|across|throughout)\s+(?:my|the|this|all|every)\b))/i.exec(suffix);
  return load ? Number(load[1].replace(',', '.')) : undefined;
}

export function requestedPrescriptionForExercise(exercise, { question, history = [], artifactHistory = [], exerciseNames = [], valuesFromUserTextIndex = 0 }) {
  const target = canonicalExerciseName(exercise);
  const known = new Set(exerciseNames.map(canonicalExerciseName));
  let values = {};
  // Canonical server artifacts preserve earlier explicit values across corrections.
  for (const artifact of artifactHistory) {
    for (const edit of artifact.planChangeset?.edits ?? []) {
      if (['set_prescription', 'set_rest_prescription'].includes(edit.op) && canonicalExerciseName(edit.exercise) === target) values = { ...edit.prescription };
    }
  }
  let refersToTarget = Object.keys(values).length > 0;
  if (valuesFromUserTextIndex > 0) values = {};
  for (const [index, text] of [...history.filter(message => message.role === 'user').map(message => message.content), question].entries()) {
    // Reuse exercise identity, including aliases. Longest matches win so Incline
    // Bench Press cannot donate its numbers to Bench Press. Separate named
    // exercises before extracting values; ambiguous shared values require input.
    const words = [...String(text ?? '').matchAll(/[a-z0-9]+(?:[.-][a-z0-9]+)*/gi)];
    const mentions = [];
    for (let i = 0; i < words.length; i++) {
      for (let j = Math.min(words.length, i + 8); j > i; j--) {
        const start = words[i].index, end = words[j - 1].index + words[j - 1][0].length;
        const canonical = canonicalExerciseName(String(text).slice(start, end));
        if (!known.has(canonical)) continue;
        mentions.push({ canonical, start, end });
        i = j - 1;
        break;
      }
    }
    if (mentions.length) {
      refersToTarget = mentions.at(-1).canonical === target;
      if (index < valuesFromUserTextIndex) continue;
      for (let i = 0; i < mentions.length; i++) {
        if (mentions[i].canonical !== target) continue;
        const segment = String(text).slice(mentions[i].end, mentions[i + 1]?.start);
        const explicit = requestedPrescriptionFromText(segment);
        if (explicit.weight == null) {
          const weight = requestedUnqualifiedLoadForExercise(String(text), mentions[i], mentions[i + 1]);
          if (weight != null) explicit.weight = weight;
        }
        if (mentions.length === 1 && !Object.keys(explicit).length) Object.assign(explicit, requestedPrescriptionFromText(String(text).slice(0, mentions[i].start)));
        values = { ...values, ...explicit };
      }
    } else if (refersToTarget && index >= valuesFromUserTextIndex) values = { ...values, ...requestedPrescriptionFromText(text) };
  }
  return values;
}

function normalizePlanEdit(edit) {
  // Reject any edit that carries keys beyond the allowed set — this is what
  // bounces a smuggled `delta`, `weight`, or `reps` (R2 boundary).
  if (!hasOnlyAllowedKeys(edit, ALLOWED_EDIT_KEYS)) return null;

  const op = String(edit?.op ?? '').trim();
  if (!VALID_PLAN_EDIT_OPS.has(op)) return null;

  const direction = String(edit?.direction ?? (op === 'swap' ? 'replace' : '')).trim();
  if (!VALID_PLAN_EDIT_DIRECTIONS[op].has(direction)) return null;

  const exercise = String(edit?.exercise ?? '').trim();
  if (!exercise || exercise.length > PLAN_CHANGESET_LIMITS.exerciseMaxLen) return null;

  if (!['set_prescription', 'set_rest_prescription'].includes(op) && edit.prescription !== undefined) return null;
  const prescription = ['set_prescription', 'set_rest_prescription'].includes(op) ? normalizeRequestedPrescription(edit.prescription) : null;
  if (['set_prescription', 'set_rest_prescription'].includes(op) && (!prescription || edit.replacement !== undefined)) return null;

  if (prescription && ((op === 'set_rest_prescription') !== (prescription.restSeconds != null))) return null;

  const replacement = String(edit?.replacement ?? '').trim();
  if (op === 'swap' && (!replacement || replacement.length > PLAN_CHANGESET_LIMITS.exerciseMaxLen)) return null;

  const rationale = String(edit?.rationale ?? '').trim();
  if (!rationale || rationale.length > PLAN_CHANGESET_LIMITS.rationaleMaxLen) return null;

  const day = edit.day === undefined ? null : String(edit.day).trim();
  if (day !== null && (!day || day.length > PLAN_CHANGESET_LIMITS.exerciseMaxLen)) return null;
  const scope = day ? { day } : {};

  if (['set_prescription', 'set_rest_prescription'].includes(op)) return { op, exercise, direction, rationale, prescription, ...scope };
  return op === 'swap'
    ? { op, exercise, direction, replacement, rationale, ...scope }
    : { op, exercise, direction, rationale, ...scope };
}

export function normalizePlanChangeset(rawChangeset, { strict = false } = {}) {
  if (!hasOnlyAllowedKeys(rawChangeset, ALLOWED_CHANGESET_KEYS)) return null;

  const summary = String(rawChangeset?.summary ?? '').trim();
  if (summary.length > PLAN_CHANGESET_LIMITS.summaryMaxLen) return null;

  // strict (eval): any invalid edit rejects the whole changeset — a regression
  // signal. lenient (runtime, default): drop the bad edit and salvage the rest.
  const mappedEdits = Array.isArray(rawChangeset?.edits)
    ? rawChangeset.edits.map(normalizePlanEdit)
    : [];
  if (strict && mappedEdits.some((edit) => !edit)) return null;
  const edits = mappedEdits.filter(Boolean);

  if (edits.length < PLAN_CHANGESET_LIMITS.minEdits || edits.length > PLAN_CHANGESET_LIMITS.maxEdits) {
    return null;
  }

  if (rawChangeset.startDate === undefined) return { summary, edits };
  const startDate = String(rawChangeset.startDate);
  const parsed = new Date(`${startDate}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== startDate) return null;
  return { summary, edits, startDate };
}

// Runtime extraction adds trusted provenance after the model-authored payload
// has passed the strict changeset contract. Storage must validate and retain
// that envelope without teaching the model-facing normalizer to accept
// provenance or other unknown top-level keys.
export function normalizePlanChangesetForStorage(rawChangeset) {
  if (!rawChangeset || typeof rawChangeset !== 'object' || Array.isArray(rawChangeset)) return null;
  const { provenance, ...modelPayload } = rawChangeset;
  const changeset = normalizePlanChangeset(modelPayload, { strict: true });
  if (!changeset) return null;
  if (provenance === undefined) return changeset;
  if (!hasOnlyAllowedKeys(provenance, ALLOWED_PROVENANCE_KEYS)) return null;
  const createdAt = String(provenance.createdAt ?? '');
  const createdAtDate = new Date(createdAt);
  if (
    provenance.source !== 'ai-coach'
    || provenance.type !== 'plan_changeset'
    || provenance.version !== PLAN_CHANGESET_VERSION
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt)
    || Number.isNaN(createdAtDate.getTime())
    || createdAtDate.toISOString() !== createdAt
  ) return null;
  return { ...changeset, provenance: { source: provenance.source, type: provenance.type,
    version: provenance.version, createdAt } };
}

export function extractPlanChangeset(rawText, { strict = false } = {}) {
  const text = String(rawText ?? '');
  const match = text.match(/<plan_changeset>\s*([\s\S]*?)\s*<\/plan_changeset>/i);
  if (!match) {
    return { answerText: text.trim(), planChangeset: null };
  }

  const answerText = collapseBlankLines(text.replace(match[0], ''));
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (err) {
    console.warn('askCoach: <plan_changeset> JSON parse failed — dropping changeset:', err.message);
    return { answerText, planChangeset: null };
  }

  // A dated change comes only from the capability-gated tool; a text block is applied now.
  const undated = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ...parsed } : parsed;
  if (undated && typeof undated === 'object') delete undated.startDate;
  const changeset = normalizePlanChangeset(undated, { strict });
  if (!changeset) {
    console.warn('askCoach: <plan_changeset> payload failed validation — dropping changeset');
    return { answerText, planChangeset: null };
  }

  return {
    answerText,
    planChangeset: {
      summary: changeset.summary,
      edits: changeset.edits,
      provenance: {
        source: 'ai-coach',
        type: 'plan_changeset',
        version: PLAN_CHANGESET_VERSION,
        createdAt: new Date().toISOString()
      }
    }
  };
}

/**
 * Whether `rawText` contains a <plan_changeset> tag at all (valid or not).
 * Lets the eval distinguish "no changeset" from "malformed changeset".
 */
export function hasPlanChangesetBlock(rawText) {
  return /<\s*\/?\s*plan_changeset\b[^>]*>/i.test(String(rawText ?? ''));
}
