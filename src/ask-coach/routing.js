import { requestedPrescriptionFromText } from '../plan-changeset.js';
import { musclePolicyFor } from '../training-volume-policy.js';
import { weightGoalDetails } from '../coach-goal-review.js';
import { dateOnlyString, relativeDateString } from '../queries/common.js';
import { activeProgram } from '../queries/programs.js';
import { canonicalExerciseName, normalizeExerciseName } from '../queries/exercise-identity.js';
import { buildAskTurnPlan, sanitizeAskTurnPlan } from './turn-plan.js';

function allExerciseNames(snapshot) {
  const names = new Map();
  for (const session of snapshot.sessions ?? []) {
    for (const exercise of session.exercises ?? []) {
      if (!exercise.name) continue;
      names.set(canonicalExerciseName(exercise.name), exercise.name);
    }
    for (const exercise of session.prescriptionSnapshot?.exercises ?? []) {
      const name = exercise.exerciseName ?? exercise.name;
      if (!name) continue;
      names.set(canonicalExerciseName(name), name);
    }
  }
  for (const program of snapshot.programs ?? []) {
    for (const day of program.days ?? []) {
      for (const exercise of day.exercises ?? []) {
        const name = exercise.name ?? exercise.exerciseName;
        if (!name) continue;
        names.set(canonicalExerciseName(name), name);
      }
    }
  }
  return names;
}

function primaryMuscleForExercise(snapshot, canonical) {
  const labels = new Set();
  const collect = (exercise) => {
    if (canonicalExerciseName(exercise.name ?? exercise.exerciseName) !== canonical) return;
    const muscle = musclePolicyFor(exercise.muscleGroup ?? exercise.primaryMuscleGroup ?? exercise.primaryMuscle);
    if (muscle) labels.add(muscle.displayName);
  };
  for (const session of snapshot.sessions ?? []) {
    for (const exercise of session.exercises ?? []) collect(exercise);
    for (const exercise of session.prescriptionSnapshot?.exercises ?? []) collect(exercise);
  }
  for (const program of snapshot.programs ?? []) {
    for (const day of program.days ?? []) {
      for (const exercise of day.exercises ?? []) collect(exercise);
    }
  }
  return labels.size === 1 ? [...labels][0] : null;
}

function namedExercisesFromQuestion(snapshot, question) {
  const normalizedQuestion = normalizeExerciseName(question ?? '');
  const matches = new Map();
  const knownExercises = allExerciseNames(snapshot);
  const knownDisplayByCanonical = new Map(knownExercises);
  const shorthandAliases = new Map([
    ['bench', 'bench press'],
    ['row', 'bent over row'],
    ['rows', 'bent over row'],
    ['squat', 'squat'],
    ['deadlift', 'deadlift'],
    ['pullups', 'pull ups'],
    ['pull ups', 'pull ups'],
    ['pull up', 'pull ups']
  ]);

  for (const [canonical, displayName] of knownExercises) {
    const normalizedDisplay = normalizeExerciseName(displayName);
    if (
      normalizedQuestion.includes(canonical) ||
      normalizedQuestion.includes(normalizedDisplay)
    ) {
      matches.set(canonical, displayName);
    }
  }

  if (matches.size === 0) {
    for (const [canonical, displayName] of knownExercises) {
      const displayTokens = normalizeExerciseName(displayName).split(' ').filter(Boolean);
      const partials = [];
      if (displayTokens.length >= 3) {
        for (let index = 0; index < displayTokens.length; index += 1) {
          const partial = displayTokens.filter((_, tokenIndex) => tokenIndex !== index).join(' ');
          if (partial.split(' ').length >= 2) partials.push(partial);
        }
      }
      if (partials.some((partial) => new RegExp(`(?:^| )${partial}(?: |$)`).test(normalizedQuestion))) {
        matches.set(canonical, displayName);
      }
    }
  }

  for (const [alias, canonical] of shorthandAliases) {
    if (
      (alias === 'row' || alias === 'rows') &&
      [...matches.keys()].some((matchedCanonical) => matchedCanonical.split(' ').includes('row'))
    ) {
      continue;
    }
    if (new RegExp(`(?:^| )${alias}(?: |$)`).test(normalizedQuestion)) {
      const aliasCanonical = canonicalExerciseName(canonical);
      matches.set(aliasCanonical, knownDisplayByCanonical.get(aliasCanonical) ?? canonical);
    }
  }

  return [...matches.entries()].map(([canonical, displayName]) => ({ canonical, displayName }));
}

function knownSessionLabels(snapshot) {
  const labels = new Map();
  for (const session of snapshot.sessions ?? []) {
    const label = String(session.dayName ?? session.programName ?? '').trim();
    if (label) labels.set(normalizeExerciseName(label), label);
  }
  for (const program of snapshot.programs ?? []) {
    for (const day of program.days ?? []) {
      const label = String(day.title ?? '').trim();
      if (label) labels.set(normalizeExerciseName(label), label);
    }
  }
  return [...labels.entries()]
    .filter(([normalized]) => normalized.split(' ').length > 1)
    .sort((a, b) => b[0].length - a[0].length);
}

function referencedSessionLabelFromQuestion(snapshot, question) {
  const normalizedQuestion = normalizeExerciseName(question ?? '');
  if (!normalizedQuestion) return null;
  const matched = knownSessionLabels(snapshot).find(([normalized]) => normalizedQuestion.includes(normalized));
  return matched?.[1] ?? null;
}

function textSentenceBounds(text, start, end = start) {
  const before = Math.max(
    text.lastIndexOf('.', start),
    text.lastIndexOf('!', start),
    text.lastIndexOf('?', start),
    text.lastIndexOf('\n', start)
  );
  const afterCandidates = ['.', '!', '?', '\n']
    .map((char) => text.indexOf(char, end))
    .filter((index) => index >= 0);
  return {
    start: before >= 0 ? before + 1 : 0,
    end: afterCandidates.length > 0 ? Math.min(...afterCandidates) : text.length
  };
}

function referencedWeightedSets(question) {
  const sets = [];
  const pattern = /\b(\d+(?:\.\d+)?)\s*(?:kg|kgs|kilograms?)?\s*(?:x|×|for)\s*(\d+)\b/gi;
  for (const match of String(question ?? '').matchAll(pattern)) {
    sets.push({
      weight: Number(match[1]),
      reps: Number(match[2]),
      index: match.index ?? -1,
      end: (match.index ?? -1) + match[0].length
    });
  }
  return sets;
}

function referencedExerciseMentions(snapshot, question) {
  const text = String(question ?? '');
  const normalized = normalizeExerciseName(text);
  const mentions = [];
  for (const [canonical, displayName] of allExerciseNames(snapshot)) {
    const normalizedDisplay = normalizeExerciseName(displayName);
    const normalizedIndex = normalized.indexOf(normalizedDisplay);
    if (normalizedIndex < 0) continue;
    const sourceIndex = text.toLowerCase().indexOf(String(displayName).toLowerCase());
    mentions.push({
      canonical,
      displayName,
      index: sourceIndex >= 0 ? sourceIndex : normalizedIndex,
      end: (sourceIndex >= 0 ? sourceIndex : normalizedIndex) + displayName.length
    });
  }
  return mentions.sort((lhs, rhs) => lhs.index - rhs.index);
}

function nearestExerciseMentionForSet(mentions, question, set) {
  if (mentions.length === 0) return null;
  if (mentions.length === 1) return mentions[0];
  const bounds = textSentenceBounds(String(question ?? ''), set.index, set.end);
  return mentions
    .filter((mention) => mention.index >= bounds.start && mention.end <= bounds.end)
    .map((mention) => ({
      mention,
      distance: mention.end <= set.index
        ? set.index - mention.end
        : mention.index >= set.end
          ? mention.index - set.end
          : 0
    }))
    .sort((lhs, rhs) => lhs.distance - rhs.distance)[0]?.mention ?? null;
}

function referencedSessionFromQuestion(snapshot, question) {
  const label = referencedSessionLabelFromQuestion(snapshot, question);
  if (!label) return null;
  const mentions = referencedExerciseMentions(snapshot, question);
  const setHints = referencedWeightedSets(question)
    .map((set) => {
      const mention = nearestExerciseMentionForSet(mentions, question, set);
      return mention ? {
        exerciseCanonical: mention.canonical,
        exerciseName: mention.displayName,
        weight: set.weight,
        reps: set.reps
      } : null;
    })
    .filter(Boolean);
  return {
    label,
    setHints
  };
}

function hasSessionReviewLanguage(question) {
  return /\b(session|workout|you noted|tell me more|went|go|did my)\b/i.test(question ?? '');
}

function hasNamedExerciseActionLanguage(question) {
  return /\b(should|change|swap|deload|increase|decrease|adjust|keep|load|next time)\b/i.test(question ?? '');
}

const REVIEW_WORD_NUMBERS = Object.freeze({
  a: 1, an: 1, one: 1, couple: 2, two: 2, three: 3, four: 4, five: 5, six: 6, several: 4
});

function validDateOnlyString(value) {
  const text = String(value ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const ms = Date.parse(`${text}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === text ? text : null;
}

function explicitDateRange(question) {
  const month = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
  const date = `(?:\\d{4}-\\d{2}-\\d{2}|\\d{1,2}\\s+${month}\\s+\\d{4})`;
  const match = String(question ?? '').match(new RegExp(`\\b(${date})\\s*(?:to|through|until|[–—])\\s*(${date})\\b`, 'i'));
  if (!match) return null;
  const normalize = value => {
    if (/^\d{4}-/.test(value)) return validDateOnlyString(value);
    const [day, name, year] = value.split(/\s+/);
    const monthNumber = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(name.slice(0, 3).toLowerCase()) + 1;
    return validDateOnlyString(`${year}-${String(monthNumber).padStart(2, '0')}-${day.padStart(2, '0')}`);
  };
  const since = normalize(match[1]);
  const until = normalize(match[2]);
  return since && until && since <= until ? { since, until } : null;
}

// Parse relative windows like "last two weeks", "past 10 days", "this month",
// "couple of weeks", "fortnight" into a day count. Returns null when no relative
// window is present so callers can fall back to absolute/`since` parsing.
function inferredRelativeWindowDays(question) {
  const text = String(question ?? '').toLowerCase();
  if (/\bfortnight\b/.test(text)) return 14;
  const match = text.match(
    /\b(?:last|past|previous|recent|this)\s+(?:(\d+|a|an|one|couple|two|three|four|five|six|several)\s+)?(?:of\s+)?(day|days|week|weeks|month|months)\b/
  );
  if (!match) return null;
  const rawCount = match[1];
  const unit = match[2];
  let count;
  if (rawCount == null) count = 1;
  else if (/^\d+$/.test(rawCount)) count = Number.parseInt(rawCount, 10);
  else count = REVIEW_WORD_NUMBERS[rawCount] ?? null;
  if (count == null || count <= 0) return null;
  const perUnit = unit.startsWith('day') ? 1 : unit.startsWith('week') ? 7 : 30;
  return Math.min(count * perUnit, 370);
}

function inferredSinceDate(question, today = new Date()) {
  const text = String(question ?? '');
  const range = explicitDateRange(text);
  if (range) return range.since;
  const explicitDate = text.match(/\bsince\s+(\d{4}-\d{2}-\d{2})\b/i);
  if (explicitDate) return validDateOnlyString(explicitDate[1]);
  const explicitYearMonth = text.match(/\bsince\s+(\d{4}-\d{2})\b/i);
  if (explicitYearMonth) return validDateOnlyString(`${explicitYearMonth[1]}-01`);
  if (/\b(?:this year|year to date|year-to-date|ytd)\b/i.test(text)) {
    return `${new Date(today).getUTCFullYear()}-01-01`;
  }
  const relativeWindow = inferredRelativeWindowDays(text);
  // Query date bounds include both endpoints, including today.
  if (relativeWindow != null) return relativeDateString(today, -(relativeWindow - 1));
  const monthMatch = text.match(/\bsince\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/i);
  if (!monthMatch) return null;
  const months = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12
  };
  const month = months[monthMatch[1].toLowerCase()];
  if (!month) return null;
  const year = new Date(today).getUTCFullYear();
  const monthPart = String(month).padStart(2, '0');
  const candidate = `${year}-${monthPart}-01`;
  return candidate > dateOnlyString(today) ? `${year - 1}-${monthPart}-01` : candidate;
}

function hasBodyWeightLanguage(question) {
  return /\b(?:body ?weight|bodweight|bodywei[a-z]{0,5}|weigh(?:ing|ed|[- ]ins?)?|weight trends?|weight[- ](?:loss|gain)|current weight|my weight|this weight|this light|(?:lose|losing|gain|gaining|maintain|maintaining) (?:body )?weight)\b/i.test(question ?? '')
    || /\b(?:my|the) scale\b.{0,45}\b(?:jump|jumped|up|down|reading|weight)\b/i.test(question ?? '');
}

function deloadScheduleContextFromText(text) {
  const raw = String(text ?? '');
  if (!/\bd(?:e)?load\b/i.test(raw)) return null;
  const match = raw.match(/\b(this|next|coming)\s+(?:training\s+)?week\b/i);
  if (!match) return null;
  return {
    week: match[1].toLowerCase() === 'this' ? 'this' : 'next'
  };
}

function latestDeloadScheduleContext(history = []) {
  const messages = (Array.isArray(history) ? history : []).slice(-2);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!['user', 'assistant'].includes(message?.role) || typeof message.content !== 'string') continue;
    const context = deloadScheduleContextFromText(message.content);
    if (context) return context;
  }
  return null;
}

function continuationReply(question) {
  return String(question ?? '').trim().replace(/[.!]+$/, '').trim()
    .replace(/^(yes|yeah|yep|ok(?:ay)?|sure)[,;]?\s+please$/i, '$1')
    .replace(/^(?:yes|yeah|yep|ok(?:ay)?|sure)[,;]?\s+/i, '');
}

function confirmationReply(question) {
  return continuationReply(String(question ?? '').trim().replace(/\?$/, ''));
}

function isDeloadScheduleConfirmation(question) {
  return /^(?:yes|yeah|yep|ok(?:ay)?|sure|(?:please\s+)?(?:do it|(?:schedule|set) (?:it|that)|make it happen)(?:,?\s+please)?)$/i.test(confirmationReply(question));
}

function hasProgramHistoryLanguage(question, { previousRoute = null, isFollowUp = false } = {}) {
  const text = String(question ?? '').toLowerCase();
  const hasProgramLanguage = /\b(program|plan|routine|split)\b/i.test(text);
  if (/\bwhat changed\b[\s\S]{0,80}\b(program|plan|routine|split)\b/i.test(text) ||
    /\b(program|plan|routine|split)\b[\s\S]{0,80}\bwhat changed\b/i.test(text) ||
    /\bwhy\b[\s\S]{0,80}\b(program|plan|routine|split)\b[\s\S]{0,80}\bchang/i.test(text)) {
    return true;
  }

  const restoreLanguage = /\b(undo that|undo it|revert that|revert it|restore that|restore it|change it back|previous version|last change)\b/i.test(text);
  if (!restoreLanguage) return false;
  if (hasProgramLanguage) return true;
  return isFollowUp && ['program_history', 'program_progress', 'program_schedule_action'].includes(previousRoute);
}

const sessionOccurrence = "(?:(?:today|tomorrow)(?:['’]s\\s+(?:session|workout))?|(?:(?:my|the)\\s+)?(?:this|next)\\s+(?:session|workout)|(?:(?:my|the)\\s+)?(?:session|workout)\\s+(?:today|tomorrow))";
const occurrenceQualifier = new RegExp(`\\b(?:for|in)\\s+${sessionOccurrence}\\b`, 'i');
const programmeObject = '(?:my|the)\\s+(?:(?:current|existing|training)\\s+)*(?:plan|program(?:me)?|routine|split)';
const requestPrefix = '(?:(?:please\\s+)?(?:can you|could you|would you|i want you to)\\s+)?(?:please\\s+)?';
const requestPrefixPattern = new RegExp(`^\\s*${requestPrefix}`, 'i');
const sentenceBoundary = /(?<!\d)\.|\.(?!\d)|[!?;]/;
const planAdjustmentVerbs = ['set', 'adjust', 'update', 'revise', 'modify', 'change', 'edit', 'reduce', 'increase', 'swap', 'replace', 'balance', 'rebalance'];
const planCommandHeadPattern = new RegExp(`^\\s*,?\\s*(?:(if\\s+(?:needed|necessary|required))\\s*,?\\s*)?${requestPrefix}(ask|show|draft|propose|preview|suggest|explain|tell|review|${planAdjustmentVerbs.join('|')})\\b`, 'i');

function planCommandHead(clause) {
  const match = planCommandHeadPattern.exec(clause);
  return match ? {
    adjustment: planAdjustmentVerbs.includes(match[2].toLowerCase()),
    conditional: Boolean(match[1]) || /\bif\s+(?:needed|necessary|required)\b/i.test(clause.slice(match[0].length))
  } : null;
}

function planCommandClauses(text) {
  return text.split(sentenceBoundary).flatMap(sentence => {
    const clauses = [];
    let start = 0;
    for (const boundary of sentence.matchAll(/\b(?:and|then)\b/g)) {
      const next = boundary.index + boundary[0].length;
      if (!planCommandHead(sentence.slice(next))) continue;
      clauses.push(sentence.slice(start, boundary.index));
      start = next;
    }
    clauses.push(sentence.slice(start));
    return clauses;
  });
}

export function isSessionScopedRequest(question) {
  const text = String(question ?? '');
  const directProgramme = new RegExp(`^(?:set|adjust|update|revise|modify|change|reduce|increase)\\s+${programmeObject}\\b`, 'i');
  if (directProgramme.test(text.replace(requestPrefixPattern, '')) && !occurrenceQualifier.test(text)) return false;
  const datedTarget = /\b(?:today|tomorrow)\b/i.test(text)
    ? sessionChangeParts(text.replace(/\s+if\s+(?:needed|necessary|required)[.!]?\s*$/i, '')).namedTarget : null;
  return (/\b(?:this|next) (?:session|workout)\b/i.test(text)
    || /^(?:shorten|trim|cut down)\s+(?:my|the)\s+(?:workout|session)\b/i.test(text.replace(requestPrefixPattern, ''))
    || /\b(?:today|tomorrow)['’]s\s+(?:session|workout)\b|\b(?:session|workout)\s+(?:for\s+)?(?:today|tomorrow)\b/i.test(text)
    || (/\bfor\s+(?:today|tomorrow)\b/i.test(text) && Object.keys(requestedPrescriptionFromText(text)).length > 0)
    || (/\b(?:today|tomorrow)\b/i.test(text) && isSessionChangeRequest(text))
    || Boolean(datedTarget && isPrescriptionRefinement(datedTarget[2])))
    && !/\b(?:make|prepare|propose|apply)\s+(?:a\s+)?permanent\b/i.test(text);
}

function sessionChangeParts(question) {
  const directive = continuationReply(question).replace(/\?$/, '').trim()
    .replace(new RegExp(`^for\\s+${sessionOccurrence}(?:\\s+only)?[,:]?\\s*`, 'i'), '')
    .replace(/^(?:for\s+)?(?:today|tomorrow)[,:]?\s*/i, '')
    .replace(new RegExp(`\\s+(?:(?:just|only)\\s+)?(?:(?:for|in)\\s+)?${sessionOccurrence}$`, 'i'), '')
    .replace(requestPrefixPattern, '')
    .replace(/^(?:please\s+)?(?:make|change|set|adjust|update|reduce|increase)\s+(?:(?:my|the)\s+)?(?:(?:this|next)\s+(?:session|workout)|(?:today|tomorrow)['’]s\s+(?:session|workout))(?:\s+in\s+(?:my|the)\s+(?:current\s+)?program(?:me)?)?\s+(?:to|at)\s+/i, 'use ');
  const namedTarget = /^(?:please\s+)?(?:make|change|set|adjust|update|reduce|increase)\s+(.+?)\s+(?:to|at)\s+(.+)$/i.exec(directive);
  return { directive, namedTarget };
}

export function isSessionChangeRequest(question, exerciseNames = []) {
  const { directive, namedTarget } = sessionChangeParts(question);
  return /^(?:please\s+)?(?:shorten|trim|cut down|adapt|swap|replace|substitute|move|reschedule|shift)\b|^i (?:only )?have\s+\d+\s+minutes?\b/i.test(directive)
    || isPrescriptionRefinement(directive) || Boolean(namedTarget
    && (exerciseNames.some(name => canonicalExerciseName(name) === canonicalExerciseName(namedTarget[1]))
      || (occurrenceQualifier.test(question) && new RegExp(`^${programmeObject}$`, 'i').test(namedTarget[1])))
    && isPrescriptionRefinement(namedTarget[2]));
}

// Explicit requests edit the existing plan; questions about whether to edit remain advice.
function isDirectPlanAdjustmentRequest(question, hasExercise = false) {
  return !isConditionalPlanReviewRequest(question) && hasPlanAdjustmentLanguage(question, hasExercise);
}

function hasPlanAdjustmentLanguage(question, hasExercise = false) {
  const text = String(question ?? '').replace(requestPrefixPattern, '').toLowerCase();
  if (isSessionScopedRequest(text)
    || /\b(should|whether|why|undo|revert|restore|new|from scratch)\b/.test(text)) return false;
  if (/\b(don['’]?t|do not|never)\b/.test(text)) return false;
  if (/\b(?:make|prepare|propose)\b(?:(?<=\d)\.(?=\d)|[^.!?]){0,60}\bpermanent\s+(?:program(?:me)?|plan)\s+(?:edit|change)\b/.test(text)) return true;
  if (hasExercise && /^(?:please\s+)?(?:change|set|adjust|update|reduce|increase)\b(?:(?<=\d)\.(?=\d)|[^.!?]){0,100}\b(?:reps?|sets?|kg|lbs?|pounds?|kilograms?)\b/.test(text)) return true;
  return new RegExp(`\\b(?:${planAdjustmentVerbs.join('|')})\\b(?:(?<=\\d)\\.(?=\\d)|[^.!?]){0,120}\\b(?:my|the current|the existing)\\s+(?:(?:current|existing|training)\\s+)*(?:plan|program(?:me)?|routine|split)\\b`).test(text);
}

// Asking to see possible edits authorizes a proposal, not a mandatory change.
function isConditionalPlanReviewRequest(question) {
  const text = String(question ?? '').toLowerCase();
  if (/\b(new|from scratch|undo|revert|restore)\b/.test(text)) return false;
  if (/\b(?:don['’]?t|do not|never)\s+(?:show|draft|propose|preview|suggest|adjust|change|revise|update|edit)\b/.test(text)) return false;
  const clauses = planCommandClauses(text).map(clause => ({ text: clause, head: planCommandHead(clause) }));
  const explicitAdjustment = clauses.some(clause => clause.head?.adjustment && !clause.head.conditional
    && hasPlanAdjustmentLanguage(clause.text));
  const conditionalAdjustment = clauses.some(clause => clause.head
    ? clause.head.adjustment && clause.head.conditional
    : /\bif\s+(?:needed|necessary|required)\b/.test(clause.text) && hasPlanAdjustmentLanguage(clause.text));
  return /\b(?:my|current|existing)\s+(?:(?:current|existing|training)\s+)*(?:plan|program(?:me)?|routine|split)\b/.test(text)
    && !explicitAdjustment && (conditionalAdjustment
      || /\b(?:show|draft|propose|preview|suggest)\b[^.!?]{0,60}\b(?:changes?|adjustments?|edits?)\b/.test(text));
}

export function healthEvidenceForQuestion(question) {
  const text = String(question ?? '');
  const cutting = !/\bcut(?:ting)?\s+(?:(?:back|down)\s+(?:on\s+)?)?(?:(?:my|the)\s+)?(?:sets?|reps?|volume|sessions?|workouts?)\b/i.test(text) && /\b(?:my|the|a)\s+(?:cut|shred)\b|\b(?:cutting|shredding|fat[- ]loss|lose (?:body )?fat)\b/i.test(text);
  const metrics = new Set(cutting ? ['body_weight', 'steps', 'active_energy', 'resting_energy', 'sleep_duration', 'resting_heart_rate', 'hrv'] : []);
  const patterns = [
    ['steps', /\bstep count\b|\b(?:my|daily|walking|total|average|more|fewer|many|much|\d[\d,]*)\s+steps\b|\bsteps\s+(?:and|over|per|today|yesterday|this|last|have|did)\b/i],
    ['dietary_energy', /\b(?:calorie intake|calories (?:eaten|consumed)|dietary energy|food intake)\b/i],
    ['dietary_protein', /\bprotein\b/i],
    ['dietary_fat', /\b(?:dietary fat|fat intake|fat consumed|grams? of fat)\b/i],
    ['dietary_carbohydrates', /\b(?:carbs?|carbohydrates?)\b/i],
    ['resting_energy', /\b(?:resting energy|resting calories|basal energy|basal calories|tdee|total (?:daily )?energy expenditure)\b/i],
    ['active_energy', /\b(?:active energy|active calories|calories burned|energy expenditure|tdee)\b/i],
    ['sleep_duration', /\bsleep\b/i],
    ['resting_heart_rate', /\b(?:resting (?:heart rate|hr)|rhr)\b/i],
    ['hrv', /\b(?:hrv|heart rate variability)\b/i],
    ['vo2_max', /\bvo2\s*max\b/i],
    ['body_fat_percentage', /\bbody[- ]fat\b/i],
    ['lean_body_mass', /\blean (?:body )?mass\b/i],
    ['waist_circumference', /\bwaist(?:line)?\b/i],
    ['height', /\b(?:my height|height (?:measurement|history|trend)|how tall)\b/i],
    ['body_mass_index', /\b(?:bmi|body mass index)\b/i],
    ['respiratory_rate', /\b(?:respiratory|breathing) rate\b/i],
    ['body_temperature', /\b(?:body|wrist) temperature\b/i],
    ['walking_running_distance', /\b(?:walking|running) distance\b/i],
    ['exercise_minutes', /\bexercise minutes\b/i],
    ['stand_minutes', /\bstand(?:ing)? minutes\b/i]
  ];
  if (/\bbody (?:measurements?|composition)\b/i.test(text)) {
    for (const metric of ['waist_circumference', 'height', 'body_mass_index', 'body_fat_percentage', 'lean_body_mass']) metrics.add(metric);
  }
  if (/\b(?:nutrition|macros?|macronutrients?)\b/i.test(text)) {
    for (const metric of ['dietary_energy', 'dietary_protein', 'dietary_fat', 'dietary_carbohydrates']) metrics.add(metric);
  }
  for (const [metric, pattern] of patterns) if (pattern.test(text)) metrics.add(metric);
  if (metrics.size && /\b(?:body[- ]?weight|scale|weigh[- ]?ins?|weight (?:trend|readings?|loss))\b/i.test(text)) metrics.add('body_weight');
  return { cutting, metrics: [...metrics] };
}

export function isGoalRecallQuestion(question) {
  const text = String(question ?? '');
  // A request to plan training around goals uses them; it does not ask Coach to recall them.
  if (/\b(?:help me|build|create|make|draft|design|write)\b[^.?!]{0,40}\b(?:plan|programme|program|training|split|routine)\b/i.test(text)) return false;
  return /\bgoals?\b/i.test(text) && /\b(?:remember|recall|saved|(?:do|what do|what does) (?:you|coach) know|what (?:is|are|was|were))\b/i.test(text);
}

export function isTrainingProgressAssessmentQuestion(question) {
  const text = String(question ?? '');
  return /\bhow(?:['’]s| is| has)\s+(?:my|the)\s+(?:current\s+)?(?:plan|program(?:me)?|training|routine|split)\s+(?:been\s+)?(?:going(?!\s+to\b)|doing|progress(?:ed|ing)?|improv(?:ed|ing)|working)\b/i.test(text)
    || /\b(?:is|has)\s+(?:my|the)\s+(?:current\s+)?(?:plan|program(?:me)?|training|routine|split)\s+(?:been\s+)?working\b/i.test(text);
}

function routeAskQuestion(snapshot, question, { today = new Date(), previousRoute = null, isFollowUp = false } = {}) {
  const normalizedQuestion = normalizeExerciseName(question ?? '');
  const namedExercises = namedExercisesFromQuestion(snapshot, question);
  const sessionReference = referencedSessionFromQuestion(snapshot, question);
  const sessionLabel = sessionReference?.label ?? null;
  const since = inferredSinceDate(question, today);
  const progressLanguage = /\b(progress(?:ed|ing)?|improv(?:e|ed|ing|ement)|better|stronger|moved|moving|stalled|flat|since)\b/i.test(question ?? '');
  const profileLanguage = /\b(know about me|about me as a lifter|me as a lifter|lifter profile|training profile)\b/i.test(question ?? '');
  const programLanguage = /\b(program(?:me)?|plan|split|routine|full gym|ppl|upper lower)\b/i.test(question ?? '');
  const deloadScheduleContext = deloadScheduleContextFromText(question);
  const weekTarget = '(?:this|next|coming)\\s+(?:training\\s+)?week';
  const deloadTarget = '(?:a\\s+)?d(?:e)?load(?:\\s+week)?';
  const scheduleTarget = `(?:${weekTarget}\\s+(?:(?:as|into|to)\\s+)?${deloadTarget}|${deloadTarget}\\s+(?:for\\s+(?:me\\s+)?)?${weekTarget})`;
  const scheduleCommand = new RegExp(`(^|[.!?;]\\s*|\\b(?:and|then)\\s+)${requestPrefix}(?:make|schedule|set|program|turn|change|adjust)\\s+${scheduleTarget}(?=$|[.!?,;]|\\s+(?:and|then)\\b)`, 'gi');
  const deloadScheduleLanguage = [...String(question ?? '').matchAll(scheduleCommand)].some(match => {
    const priorClause = String(question).slice(0, match.index).split(sentenceBoundary).at(-1)
      .replace(requestPrefixPattern, '');
    return !/^(?:and|then)\b/i.test(match[1]) || !/\b(?:should|would|could|can|may|might|whether|why)\b/i.test(priorClause);
  });
  const windowDays = inferredRelativeWindowDays(question);
  const reviewVerb = /\b(doing|going|look(?:s|ing|ed)?|progress\w*|train(?:s|ing)?|workouts?|fitness)\b/i.test(question ?? '');
  const monthComparison = /\bcompare\s+this\s+month\s+(?:vs\.?|versus|with|to)\s+last\b/i.test(question ?? '');
  const explicitReview = monthComparison || /\b(on (?:the )?(?:right )?track|right track|making (?:good )?progress|overall progress|review (?:my|the)\b|check (?:out\s+)?my\b|how(?:'?s| is| has| have)\s+(?:my|the)\s+(?:training|progress|fitness))\b/i.test(question ?? '');
  const broadReviewIntent = explicitReview || isTrainingProgressAssessmentQuestion(question) || (windowDays != null && reviewVerb);
  const compositeReviewCue =
    broadReviewIntent &&
    /\b(include|including|along with|plus|and)\b/i.test(question ?? '') &&
    /\b(workouts?|training|progress|overall|track)\b/i.test(question ?? '');
  // Questions that clearly target one dedicated route should keep using it.
  const narrowSingleTopic =
    /\b(volume|workload|tonnage|load this week|weekly load)\b/i.test(question ?? '') ||
    /\b(recover|recovery|readiness|hrv|sleep|resting heart|fatigue|tired|sore)\b/i.test(question ?? '') ||
    /\b(increment(?:\s|-)?score|incremnt(?:\s|-)?score|my score|overall score|score (?:trend|trending|going)|what(?:'?s| is) my score|how(?:'?s| is) my score)\b/i.test(question ?? '') ||
    /\b(pr|prs|record|records|max|maxes|1rm|one rep max|one-rep max|strongest)\b/i.test(question ?? '') ||
    /\b(next|tomorrow|up next|coming session|do next|what should i do)\b/i.test(question ?? '');

  if (/\bwhat\s+should\s+i\s+pay\s+attention\s+to\b/i.test(question ?? '')) {
    return { route: 'coach_observation_review', namedExercises };
  }
  if (deloadScheduleLanguage) {
    return { route: 'program_schedule_action', namedExercises, deloadScheduleContext };
  }
  if (hasProgramHistoryLanguage(question, { previousRoute, isFollowUp })) {
    return { route: 'program_history', namedExercises, deloadScheduleContext };
  }

  if (isSessionScopedRequest(question) && isSessionChangeRequest(question, namedExercises.map(exercise => exercise.canonical))) {
    return { route: 'next_session', namedExercises, since };
  }

  if (isDirectPlanAdjustmentRequest(question, namedExercises.length > 0) || isConditionalPlanReviewRequest(question)) {
    return { route: 'program_design', namedExercises };
  }

  if (isGoalRecallQuestion(question)) {
    return { route: weightGoalDetails(snapshot.coachFacts) ? 'body_weight' : 'progress_review', namedExercises, since, deloadScheduleContext };
  }

  if (/\bweight[- ](?:loss|gain|maintenance)\s+goal\b/i.test(question ?? '')) {
    return { route: 'body_weight', namedExercises, since, deloadScheduleContext };
  }

  if (healthEvidenceForQuestion(question).cutting
    && !/\b(build|create|make|generate|draft|rewrite|revise|update|adjust)\b.*\b(program|plan|split|routine)\b/i.test(question ?? '')) {
    return { route: 'progress_review', namedExercises, since, deloadScheduleContext };
  }

  // An explicit weight measurement review stays focused even when it says
  // "review my progress" or asks for a next step.
  if (/\b(?:body[- ]?weight|weight readings?|weigh[- ]?ins?|(?:my|the) scale)\b/i.test(question ?? '')
    && !/\b(build|create|generate|draft)\b.*\b(program|plan|split|routine)\b/i.test(question ?? '')) {
    return { route: 'body_weight', namedExercises, since, deloadScheduleContext };
  }

  // Broad "how am I doing / on the right track / last N weeks" reviews fan out to
  // sessions + volume + records + body weight rather than a single narrow route.
  // Requires an explicit review cue, or a relative window paired with a review verb.
  if (
    namedExercises.length === 0 &&
    (!narrowSingleTopic || compositeReviewCue) &&
    broadReviewIntent
  ) {
    return { route: 'progress_review', namedExercises, since, deloadScheduleContext };
  }
  if (hasBodyWeightLanguage(question) && /\b(build|create|generate|draft)\b.*\b(program|plan|split|routine)\b/i.test(question ?? '')) {
    return { route: 'program_design', namedExercises };
  }
  if (hasBodyWeightLanguage(question)) {
    return { route: 'body_weight', namedExercises, since, deloadScheduleContext };
  }
  if (profileLanguage) {
    return { route: 'training_profile', namedExercises, since, deloadScheduleContext };
  }
  if (programLanguage && progressLanguage) {
    return { route: 'program_progress', namedExercises, since, deloadScheduleContext };
  }
  if (since && progressLanguage) {
    return { route: 'exercise_progress_summary', namedExercises, since };
  }
  const program = activeProgram(snapshot);
  const upcomingTitle = program?.days?.[program.currentDayIndex ?? 0]?.title;
  if (upcomingTitle && normalizedQuestion === `what should i focus on in ${normalizeExerciseName(upcomingTitle)}`) {
    return { route: 'next_session', namedExercises, sessionLabel: upcomingTitle };
  }

  // A workout title is an entity, not a topic keyword (e.g. Upper Volume).
  const questionWithoutSessionLabel = sessionLabel
    ? normalizedQuestion.replace(normalizeExerciseName(sessionLabel), '')
    : normalizedQuestion;
  if (sessionLabel && hasSessionReviewLanguage(question)
    && !(namedExercises.length > 0 && hasNamedExerciseActionLanguage(question))
    && !/\b(volume|workload|tonnage|weekly load)\b/i.test(questionWithoutSessionLabel)) {
    return { route: 'recent_session', namedExercises, sessionLabel, sessionReference };
  }
  if (/\b(volume|workload|tonnage|load this week|weekly load)\b/i.test(questionWithoutSessionLabel)) {
    return { route: 'volume', namedExercises };
  }
  if (namedExercises.length > 0 && hasNamedExerciseActionLanguage(question)) {
    return { route: 'exercise_progress', namedExercises, since };
  }
  if (sessionLabel && hasSessionReviewLanguage(question)) {
    return { route: 'recent_session', namedExercises, sessionLabel, sessionReference };
  }
  if (/\b(next|tomorrow|up next|coming session|do next|what should i do)\b/i.test(question ?? '')) {
    return { route: 'next_session', namedExercises };
  }
  if (/\b(recover|recovery|readiness|hrv|sleep|resting heart|fatigue|tired|sore)\b/i.test(question ?? '')) {
    return { route: 'recovery', namedExercises, since };
  }
  if (/\b(increment(?:\s|-)?score|incremnt(?:\s|-)?score|my score|overall score|score (?:trend|trending|going)|what(?:'?s| is) my score|how(?:'?s| is) my score)\b/i.test(question ?? '')) {
    return { route: 'score', namedExercises };
  }
  if (/\b(pr|prs|record|records|max|maxes|1rm|one rep max|one-rep max|strongest)\b/i.test(question ?? '')) {
    return { route: 'records', namedExercises };
  }
  if (/\b(build|create|make|generate|draft|rewrite|revise|update|adjust)\b.*\b(program(?:me)?|plan|split|routine)\b/i.test(question ?? '')) {
    return { route: 'program_design', namedExercises };
  }
  if (/\b(session|workout|today|yesterday|last time|went|go|fail|failed|miss|missed|last set|last two sets)\b/i.test(question ?? '') && namedExercises.length === 0) {
    return { route: 'recent_session', namedExercises, sessionLabel, sessionReference };
  }
  if (namedExercises.length > 0 || normalizedQuestion.includes('going')) {
    if (progressLanguage || since) return { route: 'exercise_progress_summary', namedExercises, since };
    return { route: 'exercise_progress', namedExercises, since };
  }
  return { route: 'general', namedExercises, since };
}

function isTerseFollowUpQuestion(question) {
  const text = String(question ?? '').trim().toLowerCase();
  if (!text) return false;
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  return wordCount <= 5 || /^(why|how come|what about|and |should i|can i|do that|make it|swap|change it|i trust you|yes\b|every\b|all occurrences\b)/i.test(text);
}

function isPlanEditContinuation(question) {
  const reply = continuationReply(question);
  if (/^(?:please\s+)?(?:yes|yeah|yep|ok(?:ay)?|sure|do that|go ahead|(?:make|change) (?:it|that)|i trust you(?: to make that decision)?)(?:,?\s+please)?$/i.test(confirmationReply(question))) return true;
  if (/^(?:(?:every|all)(?: [a-z][a-z -]*)? occurrences?|(?:every|all)(?: working)? sets?|all of them)$/i.test(reply)) return true;
  return isPrescriptionRefinement(reply);
}

function isPrescriptionRefinement(question) {
  const prescription = question.replace(/^(?:please\s+)?(?:(?:make|change|set|adjust|update|reduce|increase)\s+(?:it|that)(?:\s+to)?|use|do)\s+/i, '')
    .replace(/\s+(?:instead|please)$/i, '');
  return Object.keys(requestedPrescriptionFromText(prescription)).length > 0
    && /^(?:(?:\d+(?:\.\d+)?|kg|lbs?|kilograms?|pounds?|sets?|reps?|x|×|at|of|and)[\s,]*)+$/i.test(prescription);
}

function isArtifactRefinement(question, previousIntent) {
  if (!previousIntent?.turnPlan) return false;
  const text = String(question ?? '').trim();
  if (/\b(?:overall|whole[- ]body|all (?:my )?(?:workouts|exercises)|weekly (?:muscle )?volume|total (?:weekly )?volume)\b/i.test(text)) return false;
  return /^(?:ignore|exclude|include|compare|use|show|plot|chart|change|make|only|instead|no chart|without (?:a )?chart)\b/i.test(text)
    && /\b(?:warm[- ]?ups?|working sets?|comparable|same (?:working )?(?:weight|load)|last|latest|those|these|that|them|it)\b/i.test(text);
}

function continueArtifactPlan(question, currentPlan, previousPlan, { exercises, since, until, route }) {
  const prior = sanitizeAskTurnPlan(previousPlan);
  if (!prior) return currentPlan;
  const current = currentPlan ?? buildAskTurnPlan('chart', { exercises, since, until, route });
  const text = String(question ?? '');
  const changesArtifact = /\b(?:chart|graph|plot|table|tabulate)\b/i.test(text);
  const changesComparison = current?.workingWeightKg != null
    || /\b(?:same|fixed|equal|constant)[- ]+(?:(?:working|external)\s+)?(?:weight|load)\b/i.test(text)
    || /\b(?:all|different|any|across)\s+(?:working\s+)?(?:weights?|loads?)\b/i.test(text);
  return sanitizeAskTurnPlan({
    ...prior,
    ...current,
    exercises,
    since,
    until: until ?? undefined,
    requestedArtifacts: changesArtifact ? currentPlan?.requestedArtifacts ?? [] : prior.requestedArtifacts,
    requestedObservationCount: current?.requestedObservationCount ?? prior.requestedObservationCount,
    observation: current?.requestedObservationCount != null ? current.observation : prior.observation,
    comparison: changesComparison ? current?.comparison ?? 'history' : prior.comparison,
    workingWeightKg: changesComparison ? current?.workingWeightKg ?? null : prior.workingWeightKg,
    requiredTools: exercises.length ? ['get_exercise_history'] : prior.requiredTools,
    completionCriteria: [...new Set([...(prior.completionCriteria ?? []), ...(current?.completionCriteria ?? [])])]
  });
}

function requestedActionForRoute(route, question, { isFollowUp = false, carriedPreviousTopic = false, hasExercise = false } = {}) {
  const text = String(question ?? '').toLowerCase();
  if (route === 'program_schedule_action' && (!carriedPreviousTopic || isDeloadScheduleConfirmation(question))) return 'schedule_program_action';
  if (route === 'program_history' && /\b(undo|revert|restore|change it back|previous version)\b/.test(text)) return 'explain_restore_status';
  if (route === 'program_history') return 'explain_program_history';
  if (route === 'coach_observation_review') return 'review_current_observations';
  if (route === 'body_weight') return /\b(should|next|plan|adjust|change)\b/.test(text) ? 'recommend_action' : 'explain_body_weight';
  if (route === 'next_session') return 'recommend_next_session';
  if (isDirectPlanAdjustmentRequest(question, hasExercise)) return 'draft_changeset';
  if (isConditionalPlanReviewRequest(question)) return 'review_plan_adjustment';
  if (/\b(why|how come)\b/.test(text)) return 'explain_cause';
  if (route === 'program_design' && (!carriedPreviousTopic || isPlanEditContinuation(question))
    && /\b(build|create|make|generate|draft|rewrite|revise|update)\b/.test(text)) return 'draft_plan';
  if (/\badjust\b/.test(text) && /\b(program|plan|split|routine)\b/.test(text)) return 'draft_plan';
  if (/\b(should|change|swap|deload|increase|decrease|adjust)\b/.test(text)) return 'recommend_action';
  if (carriedPreviousTopic) return 'compare_previous_topic';
  if (isFollowUp) return 'continue_previous_topic';
  const byRoute = {
    body_weight: 'explain_body_weight',
    training_profile: 'summarize_profile',
    program_progress: 'explain_program_progress',
    exercise_progress_summary: 'explain_progress',
    exercise_progress: 'explain_exercise',
    volume: 'explain_volume',
    next_session: 'recommend_next_session',
    program_history: 'explain_program_history',
    recovery: 'explain_recovery',
    score: 'explain_score',
    records: 'summarize_records',
    program_design: 'draft_plan',
    recent_session: 'review_recent_session',
    progress_review: 'summarize_progress',
    coach_observation_review: 'review_current_observations',
    general: 'answer_training_question'
  };
  return byRoute[route] ?? 'answer_training_question';
}

export const ASK_RESPONSE_PROFILES = Object.freeze({
  expansive: 'expansive',
  defensive: 'defensive',
  structured: 'structured'
});

function responseProfileForAskIntent(route, requestedAction, question) {
  if (route === 'program_schedule_action' || requestedAction === 'schedule_program_action') return ASK_RESPONSE_PROFILES.structured;
  if (route === 'program_design' || requestedAction === 'draft_plan') return ASK_RESPONSE_PROFILES.structured;
  if (route === 'coach_observation_review') return ASK_RESPONSE_PROFILES.defensive;
  const text = String(question ?? '').toLowerCase();
  if (
    requestedAction === 'recommend_action' ||
    requestedAction === 'recommend_next_session' ||
    requestedAction === 'explain_cause' ||
    /\b(should|can i|safe|increase|decrease|deload|swap|change|adjust)\b/.test(text) ||
    /\b(what should i do|do next|next session|up next)\b/.test(text) ||
    /\b(did i hit|hit target|below target|missed?|failed?|why did i fail)\b/.test(text) ||
    // Decision questions phrased without an imperative verb still want a crisp
    // recommendation, not an expansive dashboard.
    /\b(too heavy|too light|too much|too easy|ready to|time to|worth|good idea|enough|move up|add weight|bump up|push (?:harder|up)|stall(?:ing|ed)?|plateau(?:ing|ed)?|drop[- ]?off|dropping off|falling off|declining|regressing)\b/.test(text) ||
    /\bam i ready\b/.test(text)
  ) {
    return ASK_RESPONSE_PROFILES.defensive;
  }
  const broadReviewRoute = new Set([
    'progress_review',
    'program_progress',
    'training_profile',
    'exercise_progress_summary'
  ]).has(route);
  const explicitBreadth =
    /\b(detailed|in detail|deep dive|comprehensive|big picture|review|break down|talk me through)\b/.test(text) ||
    (route === 'general' && /\b(progress|how am i doing|feedback)\b/.test(text));
  return route === 'general' || broadReviewRoute || explicitBreadth
    ? ASK_RESPONSE_PROFILES.expansive
    : ASK_RESPONSE_PROFILES.defensive;
}

function confidenceForIntent({ rawRoute, route, namedExercises, question, previousRoute, isFollowUp }) {
  let confidence = 0.72;
  if (route !== 'general') confidence += 0.1;
  if (namedExercises.length > 0) confidence += 0.06;
  if (previousRoute && isFollowUp) confidence += 0.04;
  if (rawRoute !== route) confidence -= 0.03;
  if (/\b(or|maybe|not sure|confused)\b/i.test(question ?? '')) confidence -= 0.12;
  return Math.max(0.35, Math.min(0.95, Number(confidence.toFixed(2))));
}

function ambiguityFlagsForIntent({ route, namedExercises, question, isFollowUp, previousRoute }) {
  const flags = [];
  const text = String(question ?? '');
  if (route === 'general') flags.push('no_specific_route');
  if (/\b(or|maybe|not sure|confused)\b/i.test(text)) flags.push('ambiguous_user_intent');
  if (isFollowUp && !previousRoute) flags.push('missing_previous_context');
  if (/\b(this|that|it)\b/i.test(text) && namedExercises.length === 0 && !previousRoute) flags.push('unresolved_reference');
  return flags;
}

function classifyAskIntentWithPrevious(snapshot, question, { previousIntent = null, previousDeloadScheduleContext = null, today = new Date() } = {}) {
  const previous = previousIntent
    ? {
        route: previousIntent.route,
        requestedAction: previousIntent.requestedAction,
        awaitingInput: previousIntent.awaitingInput,
        since: previousIntent.timeframe?.since ?? null,
        namedExercises: previousIntent.entities?.exercises ?? [],
        sessionLabel: previousIntent.entities?.sessionLabel ?? null,
        sessionReference: previousIntent.entities?.sessionReference ?? null,
        deloadScheduleContext: previousIntent.deloadScheduleContext ?? null
      }
    : null;
  const weightFollowUp = previous?.route === 'body_weight'
    && /\b(?:readings?|averages?|check[- ]?in|food|intake|calories|portions|scale|weigh[- ]?ins?)\b/i.test(question ?? '')
    && !/\b(?:sleep|hrv|resting heart|injury|pain)\b/i.test(question ?? '')
    && namedExercisesFromQuestion(snapshot, question).length === 0;
  const artifactRefinement = isArtifactRefinement(question, previousIntent);
  const isFollowUp = Boolean((previous || previousDeloadScheduleContext) && (isTerseFollowUpQuestion(question) || weightFollowUp || artifactRefinement
    || (previous?.route === 'program_design' && isPlanEditContinuation(question))));
  const current = routeAskQuestion(snapshot, question, {
    today,
    previousRoute: previous?.route ?? null,
    isFollowUp
  });
  const currentDeloadScheduleContext = current.deloadScheduleContext ?? deloadScheduleContextFromText(question);
  const carriedDeloadScheduleContext = currentDeloadScheduleContext ?? previousDeloadScheduleContext ?? previous?.deloadScheduleContext ?? null;
  const isDeloadScheduleFollowUp = current.route !== 'program_schedule_action' &&
    Boolean(carriedDeloadScheduleContext) &&
    isDeloadScheduleConfirmation(question);
  let route = current.route;
  let since = current.since ?? null;
  let carriedPreviousTopic = false;

  const genericWeightPlan = current.route === 'program_design' && !isDirectPlanAdjustmentRequest(question)
    && !/\b(training|workout|program|routine|split|exercise|sets)\b/i.test(question ?? '');
  const continuingEdit = previous?.requestedAction === 'draft_changeset' && isFollowUp
    && !isSessionScopedRequest(question) && !/\b(?:new|from scratch|cancel|never mind|forget it)\b/i.test(question)
    && (current.namedExercises.length === 0 || current.namedExercises.every(exercise => previous.namedExercises.some(prior => prior.canonical === exercise.canonical)))
    && isPlanEditContinuation(question);
  const continuingCreation = previous?.requestedAction === 'draft_plan' && isFollowUp
    && !isSessionScopedRequest(question)
    && !/\b(?:cancel|never mind|forget it|stop)\b|^(?:why|how|what|when|where|who)\b/i.test(question)
    && (current.route === 'general' || isPlanEditContinuation(question));
  const continuingClarification = continuingCreation || continuingEdit || (previous?.awaitingInput && isFollowUp && current.route !== 'program_design'
    && !isSessionScopedRequest(question) && isPlanEditContinuation(question));
  if (continuingClarification) {
    route = previous.route;
    since = current.since ?? previous.since ?? null;
    carriedPreviousTopic = true;
  } else if (artifactRefinement && current.namedExercises.length === 0
    && ['general', 'recent_session', 'volume', 'exercise_progress', 'exercise_progress_summary'].includes(current.route)) {
    route = previous.route;
    since = current.since ?? previous.since ?? null;
    carriedPreviousTopic = true;
  } else if (weightFollowUp && (['general', 'next_session'].includes(current.route) || genericWeightPlan)) {
    route = 'body_weight';
    since = current.since ?? previous.since ?? null;
    carriedPreviousTopic = true;
  } else if (isDeloadScheduleFollowUp) {
    route = 'program_schedule_action';
    since = null;
  } else if (
    isFollowUp &&
    previous?.route &&
    current.namedExercises.length > 0 &&
    ['exercise_progress', 'exercise_progress_summary', 'program_progress', 'records'].includes(previous.route) &&
    ['exercise_progress', 'general'].includes(current.route)
  ) {
    route = previous.route;
    since = current.since ?? previous.since ?? null;
    carriedPreviousTopic = true;
  } else if (isFollowUp && current.route === 'general' && previous?.route) {
    route = previous.route;
    since = current.since ?? previous.since ?? null;
    carriedPreviousTopic = true;
  }

  const namedExercises = (carriedPreviousTopic || isDirectPlanAdjustmentRequest(question)) && current.namedExercises.length === 0
    ? previous?.namedExercises ?? []
    : current.namedExercises;
  const sessionLabel = current.sessionLabel ?? (carriedPreviousTopic ? previous?.sessionLabel ?? null : null);
  const sessionReference = current.sessionReference ?? (carriedPreviousTopic ? previous?.sessionReference ?? null : null);
  const requestedHealthEvidence = healthEvidenceForQuestion(question);
  const healthEvidence = carriedPreviousTopic && requestedHealthEvidence.metrics.length === 0
    ? previousIntent?.healthEvidence ?? requestedHealthEvidence
    : requestedHealthEvidence;
  const until = explicitDateRange(question)?.until
    ?? (carriedPreviousTopic && !current.since ? previousIntent?.timeframe?.until : null);
  let turnPlan = buildAskTurnPlan(question, { exercises: namedExercises, since, until, route });
  const sameArtifactSubject = namedExercises.length === previous?.namedExercises.length
    && namedExercises.every((exercise, index) => exercise.canonical === previous.namedExercises[index].canonical);
  const resolvesArtifactSubject = isFollowUp && previousIntent?.turnPlan?.exercises.length === 0
    && previousIntent.turnPlan.requiredTools.includes('get_recent_sessions') && namedExercises.length === 1
    && ['exercise_progress', 'exercise_progress_summary'].includes(route);
  if (resolvesArtifactSubject) since = current.since ?? previous.since ?? null;
  if (isFollowUp && previousIntent?.turnPlan && (resolvesArtifactSubject || (sameArtifactSubject
    && (carriedPreviousTopic || route === previous.route)))) {
    turnPlan = continueArtifactPlan(question, turnPlan, previousIntent.turnPlan, { exercises: namedExercises, since, until, route });
  }
  if (turnPlan?.requiredTools.includes('get_exercise_history')
    && ['general', 'exercise_progress_summary', 'exercise_progress', 'records'].includes(route)) {
    route = 'exercise_progress';
  }
  const inferredAction = requestedActionForRoute(route, question, { isFollowUp, carriedPreviousTopic, hasExercise: current.namedExercises.length > 0 });
  const requestedAction = continuingClarification ? previous.requestedAction
    : carriedPreviousTopic && ['draft_changeset', 'recommend_next_session'].includes(previous?.requestedAction)
      && (previous.requestedAction !== 'draft_changeset' || isPlanEditContinuation(question))
      && ['continue_previous_topic', 'compare_previous_topic'].includes(inferredAction) ? previous.requestedAction : inferredAction;
  const intent = {
    route,
    confidence: confidenceForIntent({
      rawRoute: current.route,
      route,
      namedExercises,
      question,
      previousRoute: previous?.route ?? null,
      isFollowUp
    }),
    entities: {
      exercises: namedExercises.map((exercise) => {
        const primaryMuscle = primaryMuscleForExercise(snapshot, exercise.canonical);
        return {
          canonical: exercise.canonical,
          displayName: exercise.displayName,
          ...(primaryMuscle ? { primaryMuscle } : {})
        };
      }),
      sessionLabel,
      sessionReference
    },
    timeframe: since ? { since, ...(until ? { until } : {}) } : null,
    ...(carriedPreviousTopic && previousIntent?.answerPurpose ? { answerPurpose: previousIntent.answerPurpose } : {}),
    ...(turnPlan ? { turnPlan } : {}),
    healthEvidence,
    requestedAction,
    isFollowUp,
    previousRoute: previous?.route ?? null,
    deloadScheduleContext: route === 'program_schedule_action'
      ? carriedDeloadScheduleContext
      : currentDeloadScheduleContext,
    ambiguityFlags: ambiguityFlagsForIntent({
      route,
      namedExercises,
      question,
      isFollowUp,
      previousRoute: previous?.route ?? null
    })
  };
  return { intent: materializeAskIntent(intent, question),
    carriesTopic: carriedPreviousTopic || isDeloadScheduleFollowUp || (isFollowUp && route === previous?.route),
    awaitingUserInput: Boolean(continuingClarification && previous?.awaitingInput) };
}

function materializeAskIntent(intent, question) {
  return { ...intent,
    effectiveRoute: intent.route === 'exercise_progress' && !intent.entities.exercises.length ? 'general' : intent.route,
    responseProfile: responseProfileForAskIntent(intent.route, intent.requestedAction, question) };
}

export function classifyAskRequest(snapshot, question, { history = [], artifactHistory = [], today = new Date() } = {}) {
  let previousIntent = null;
  let topicMessage = null;
  for (const message of (Array.isArray(history) ? history : []).slice(-20)) {
    if (message?.role === 'user' && typeof message.content === 'string') {
      const classified = classifyAskIntentWithPrevious(snapshot, message.content, { previousIntent, today });
      previousIntent = classified.intent;
      if (!classified.carriesTopic) topicMessage = message;
    } else if (message?.role === 'assistant' && previousIntent) {
      // Only the server's stored transcript supplies structured history. The
      // HTTP boundary strips client-supplied blocks before reaching this path.
      // Restore intent, never old evidence: the next turn retrieves fresh facts.
      if (message.structured?.deliveryDisposition === 'needs_input'
        && ['draft_plan', 'draft_changeset'].includes(message.structured?.requestScope?.requestedAction)) {
        previousIntent = { ...previousIntent, route: 'program_design', requestedAction: message.structured.requestScope.requestedAction, awaitingInput: true };
      }
      const scope = message.structured?.requestScope;
      if (/^\d{4}-\d{2}-\d{2}$/.test(scope?.since ?? '')) {
        previousIntent = { ...previousIntent, timeframe: { since: scope.since,
          ...(validDateOnlyString(scope.until) ? { until: scope.until } : {}) } };
      }
      if (scope?.answerPurpose === 'strength_bodyweight_comparison') {
        previousIntent = { ...previousIntent, answerPurpose: scope.answerPurpose };
      }
      const plan = sanitizeAskTurnPlan(message.structured?.turnPlan);
      if (plan) previousIntent = {
        ...previousIntent,
        turnPlan: plan,
        entities: { ...previousIntent.entities, exercises: plan.exercises },
        timeframe: plan.since ? { since: plan.since, ...(plan.until ? { until: plan.until } : {}) } : null,
        ...(plan.exercises.length ? { route: 'exercise_progress', effectiveRoute: 'exercise_progress' } : {})
      };
    }
  }
  const classified = classifyAskIntentWithPrevious(snapshot, question, {
    previousIntent,
    previousDeloadScheduleContext: latestDeloadScheduleContext(history),
    today
  });
  let intent = classified.intent;
  if (intent.isFollowUp && previousIntent?.route === 'program_design'
    && ['draft_changeset', 'review_plan_adjustment'].includes(previousIntent.requestedAction)
    && isPlanEditContinuation(question) && !isSessionScopedRequest(question) && Object.keys(requestedPrescriptionFromText(question)).length
    && artifactHistory.at(-1)?.planChangeset?.edits?.length === 1) {
    intent = materializeAskIntent({ ...intent, route: 'program_design', requestedAction: 'draft_changeset' }, question);
  }
  const messages = (Array.isArray(history) ? history : []).filter(item => item?.role === 'user' && typeof item.content === 'string');
  const selected = messages.slice(-6);
  const anchor = classified.carriesTopic ? topicMessage : null;
  return { intent, context: {
    question,
    history: selected.map(item => ({ role: 'user', content: item.content.slice(0, 2000) })),
    topicQuestion: anchor && selected.includes(anchor) ? anchor.content.slice(0, 2000) : question,
    awaitingUserInput: classified.awaitingUserInput,
    historyTruncated: selected.length !== messages.length || selected.some(item => item.content.length > 2000)
      || Boolean(anchor && !selected.includes(anchor)),
    topicAnchored: Boolean(anchor && selected.includes(anchor))
  } };
}

export function classifyAskIntent(snapshot, question, options) {
  return classifyAskRequest(snapshot, question, options).intent;
}

export function resolveAskTopicSuggestion(baseline, choice, { question, context } = {}) {
  const reject = reason => ({ intent: baseline, reason });
  const protectedActions = ['draft_plan', 'draft_changeset', 'schedule_program_action', 'review_plan_adjustment'];
  const providerProposal = ['draft_plan', 'draft_changeset', 'schedule_program_action'].includes(choice.action);
  if (providerProposal && choice.action !== baseline.requestedAction) return reject('proposal_authority');
  if (protectedActions.includes(baseline.requestedAction) || ['program_design', 'program_schedule_action'].includes(baseline.route)) {
    return reject(choice.route === baseline.route ? 'unchanged' : 'request_scope');
  }
  if (['program_design', 'program_schedule_action'].includes(choice.route)) return reject('proposal_authority');
  if ((isSessionScopedRequest(question) || baseline.requestedAction === 'recommend_next_session') && choice.route !== baseline.route) return reject('request_scope');
  if (baseline.turnPlan && choice.route !== baseline.route) return reject('artifact_scope');
  if ((context?.topicAnchored || baseline.entities.sessionReference || baseline.answerPurpose) && choice.route !== baseline.route) return reject('request_scope');
  if (choice.route === 'exercise_progress' && !baseline.entities.exercises.length) return reject('missing_subject');
  if (['continue_previous_topic', 'compare_previous_topic'].includes(choice.action)
    && (!baseline.isFollowUp || !baseline.previousRoute)) return reject('discourse_context');
  if (choice.action === 'recommend_next_session' && choice.route !== 'next_session') return reject('request_scope');
  if (choice.route === baseline.route) return reject('unchanged');
  const requestedAction = requestedActionForRoute(choice.route, question, {
    isFollowUp: baseline.isFollowUp, carriedPreviousTopic: context?.topicAnchored,
    hasExercise: baseline.entities.exercises.length > 0
  });
  if (protectedActions.includes(requestedAction)) return reject('proposal_authority');
  return { reason: 'accepted', intent: materializeAskIntent({ ...baseline,
    route: choice.route, requestedAction,
    confidence: confidenceForIntent({ rawRoute: baseline.route, route: choice.route,
      namedExercises: baseline.entities.exercises, question, previousRoute: baseline.previousRoute, isFollowUp: baseline.isFollowUp }),
    ambiguityFlags: ambiguityFlagsForIntent({ route: choice.route, namedExercises: baseline.entities.exercises,
      question, previousRoute: baseline.previousRoute, isFollowUp: baseline.isFollowUp })
  }, question) };
}
