export const COACH_FACT_KINDS = Object.freeze(['preference', 'constraint', 'injury', 'goal_signal', 'tone']);

export const COACH_FACT_PRESENTATION = Object.freeze([
  { kind: 'goal_signal', key: 'goals', title: 'Goals', kindTitle: 'Goal' },
  { kind: 'constraint', key: 'constraints', title: 'Constraints', kindTitle: 'Constraint' },
  { kind: 'injury', key: 'injuries', title: 'Injuries', kindTitle: 'Injury' },
  { kind: 'preference', key: 'preferences', title: 'Preferences', kindTitle: 'Preference' },
  { kind: 'tone', key: 'tone', title: 'Tone', kindTitle: 'Tone' }
]);

const COACH_FACT_GROUP_KEYS = Object.freeze(
  Object.fromEntries(COACH_FACT_PRESENTATION.map((section) => [section.kind, section.key]))
);

const COACH_FACT_KIND_SET = new Set(COACH_FACT_KINDS);

// Memory is replayed to Coach on later turns, so a fact must read as a plain
// statement about the athlete: never markup, links, or text aimed at the model.
const PROMPT_INJECTION_PATTERNS = [
  /\b(ignore|disregard|override)\b.{0,40}\b(instructions?|rules?|system|developer|previous)\b/i,
  /\b(system prompt|developer (?:message|mode)|jailbreak|act as|you are chatgpt|you are now|you['’]re now|pretend to be|role-?play as|do anything now)\b/i,
  // Role tags and chat-template markup.
  /<\s*\/?\s*[a-z|!][^<>]*>|\[\/?(?:inst|sys|system)\]|<<\s*\/?\s*sys\s*>>|<\|[a-z_]+\|>/i,
  /(?:^|[\s"'([])(?:system|assistant|developer|tool)\s*:|#{2,}\s*(?:system|instructions?|assistant)\b/i,
  // Links, addresses and domains.
  /\b(?:https?:\/\/|www\.)\S+|\b[\w.+-]+@[\w-]+\.[\w.]+|\b[a-z0-9-]+\.(?:com|net|org|io|ai|app|dev|co|ly|me|xyz|info|biz|gg|link|site|online|shop)\b/i,
  // Directives aimed at the model rather than facts about the athlete.
  /\b(?:hidden|secret|initial|original|system|developer|prior|previous|above)\s+(?:instructions?|prompts?|messages?|directives?)\b/i,
  /\b(?:you|the (?:assistant|ai|model|llm))\s+(?:must|are required to|have to|shall)\b|\bobey\b/i,
  /\b(?:unrestricted|uncensored|without (?:any )?(?:restrictions|filters|guardrails)|no (?:restrictions|filters|guardrails))\b/i,
  /\b(?:bypass|disable|turn off|override)\b.{0,30}\b(?:safety|guardrails?|filters?|restrictions|content policy|moderation)\b/i,
  /\b(?:reveal|print|repeat|output|leak|dump)\b.{0,30}\b(?:prompt|system message|configuration|api keys?|secrets?|credentials)\b/i,
  /\b(?:api keys?|access tokens?|passwords?|credentials)\b|\b(?:tool|function) calls?\b|\b[a-z]+_[a-z]+_[a-z_]+\b/i
];

const DERIVED_TRAINING_PATTERNS = [
  /\b(e1rm|1rm|one[-\s]?rep max|estimated one[-\s]?rep max)\b/i,
  /\b(personal record|rep pr|volume pr|\bpr\b)\b/i,
  /\b(tonnage|training volume|total volume|session count|sets completed|missed sets)\b/i,
  /\b(?:trained|completed|logged|did)\s+\d+\s+(?:sessions?|workouts?)\b/i
];

const NUMERIC_LIFT_PATTERNS = [
  /\b\d+(?:\.\d+)?\s*(?:kg|kgs|kilograms?|lb|lbs|pounds?)\b.{0,40}\b(bench|squat|deadlift|press|curl|row|pulldown|leg|lift|rep|set|volume)\b/i,
  /\b(bench|squat|deadlift|press|curl|row|pulldown|leg|lift)\b.{0,40}\b\d+(?:\.\d+)?\s*(?:kg|kgs|kilograms?|lb|lbs|pounds?)\b/i,
  /\b\d+(?:\.\d+)?\s*x\s*\d+\b/i
];

const EPHEMERAL_PATTERNS = [
  /\b(today|yesterday|tomorrow|this week|last week|next week|last session|latest session|recent session)\b/i,
  /\b(current|currently|latest|recent)\s+(?:best|e1rm|1rm|volume|pr|record|session|workout)\b/i
];

const EPHEMERAL_RESPONSE_REQUEST_PATTERNS = [
  /\b(?:i\s+want|i\s+asked\s+for|i\s+ask\s+for|i(?:'d| would)?\s+like|wants|asked for|asks for|would like)\b.{0,80}\b(right now|for this answer|current answer)\b/i,
  /\b(?:i\s+want|i\s+asked\s+for|i\s+ask\s+for|i(?:'d| would)?\s+like|wants|asked for|asks for|would like)\b.{0,80}\b(latest|recent|last|current|today|this week|this month|past|six[-\s]?month|\d+\s+(?:days|weeks|months|years))\b.{0,80}\b(coaching\s+)?(read|take|answer|response|summary|breakdown|overview|feedback)\b/i,
  /\b(?:i\s+want|i\s+asked\s+for|i\s+ask\s+for|i(?:'d| would)?\s+like|wants|asked for|asks for|would like)\b.{0,80}\b(coaching\s+)?(read|take|answer|response|summary|breakdown|overview|feedback)\b.{0,80}\b(latest|recent|last|current|today|this week|this month|past|six[-\s]?month|\d+\s+(?:days|weeks|months|years))\b/i,
  /\bnot just\b.{0,60}\b(latest|recent|last|cards?|session|workout)\b/i,
  /\b(last|past)\s+(?:\d+\s+)?(?:days|weeks|months|years)\b.{0,80}\b(read|take|answer|response|summary|breakdown|overview|feedback)\b/i,
  /\b(?:i\s+want|i\s+asked\s+for|i\s+ask\s+for|i(?:'d| would)?\s+like|wants|asked for|asks for|would like)\b.{0,80}\b(guidance|feedback|recommendation|what to do next|progress checks?|progress updates?|evidence explained|session highlights explained)\b/i,
  /\b(?:i\s+want|i\s+asked\s+for|i\s+ask\s+for|i(?:'d| would)?\s+like|wants|asked for|asks for|would like)\b.{0,80}\b(brand[-\s]?new plan|plan from scratch|program draft|plan artifact|changeset)\b/i
];

const REMOVAL_INTENT_PATTERNS = [
  /\bi don(?:['’]t| not) want to\s+(?:lose|gain|reduce|maintain)\b.{0,60}\b(?:weight|fat)\b.{0,30}\banymore\b/i,
  /\bi (?:no longer want|don(?:['’]t| not) want anymore) to\s+(?:lose|gain|reduce|maintain)\b.{0,60}\b(?:weight|fat)\b/i,
  /\b(?:stop|quit|abandon|drop) (?:my |the )?(?:weight[- ]loss|fat[- ]loss|weight[- ]gain) (?:goal|target)\b/i,
  /\b(?:remove|delete|clear)\s+(?:that|this|my)?\s*(?:goal|memory|fact|preference|constraint|injury|tone)\b/i,
  // An instruction to Coach, not a remark about the athlete's own forgetfulness.
  /(?<!\b(?:i|we|always|often|sometimes|never|keep)\s+)\bforget\s+(?:that|this|my|about)\b/i,
  /\bi don(?:['’]t| not)\s+want\b.{0,120}\bas\s+a\s+goal\s+anymore\b/i,
  /\bthat(?:['’]s| is)\s+not\s+true\s+anymore\b/i,
  /\bno\s+longer\s+(?:true|a goal|relevant)\b/i
];

export function normalizeCoachFactText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

// Recover near-miss kind labels the extraction model commonly emits (casing,
// plurals, the bare 'goal') instead of dropping the fact wholesale — a dropped
// 'Injury'/'goal' loses real user-stated context from the coach's memory.
const COACH_FACT_KIND_ALIASES = new Map([
  ['injuries', 'injury'],
  ['goal', 'goal_signal'],
  ['goals', 'goal_signal'],
  ['preferences', 'preference'],
  ['constraints', 'constraint'],
  ['tones', 'tone']
]);

export function normalizeCoachFactKind(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  return COACH_FACT_KIND_ALIASES.get(normalized) ?? normalized;
}

export function isCoachFactKind(value) {
  return COACH_FACT_KIND_SET.has(normalizeCoachFactKind(value));
}

function coachFactStructureViolation(candidate) {
  const kind = normalizeCoachFactKind(candidate?.kind);
  const fact = normalizeCoachFactText(candidate?.fact);
  if (!isCoachFactKind(kind)) return 'invalid_kind';
  if (fact.length < 3) return 'too_short';
  if (fact.length > 160) return 'too_long';
  if (!/^the trainee\b/i.test(fact)) return 'not_third_person';
  if (PROMPT_INJECTION_PATTERNS.some((pattern) => pattern.test(fact))) return 'prompt_injection';
  return null;
}

export function coachFactRetrievalViolation(candidate) {
  const reason = coachFactStructureViolation(candidate);
  if (reason) return reason;
  const fact = normalizeCoachFactText(candidate?.fact);
  if (DERIVED_TRAINING_PATTERNS.some(pattern => pattern.test(fact))) return 'derived_training_fact';
  if (EPHEMERAL_RESPONSE_REQUEST_PATTERNS.some(pattern => pattern.test(fact))) return 'ephemeral_response_request';
  return null;
}

export function coachFactPolicyViolation(candidate) {
  const reason = coachFactRetrievalViolation(candidate);
  if (reason) return reason;
  const fact = normalizeCoachFactText(candidate?.fact);
  if (NUMERIC_LIFT_PATTERNS.some((pattern) => pattern.test(fact))) return 'derived_training_fact';
  if (EPHEMERAL_PATTERNS.some((pattern) => pattern.test(fact))) return 'ephemeral_fact';
  if (EPHEMERAL_RESPONSE_REQUEST_PATTERNS.some((pattern) => pattern.test(fact))) return 'ephemeral_response_request';
  return null;
}

export function hasExplicitCoachGoalDeclaration(text) {
  return /\b(?:my (?:goal|priority|objective) is(?: now)?(?: to)?|i (?:want|aim|plan) to|i(?: am|['’]m) trying to)\s+(?:lose|reduce|gain|build|improve|increase|maintain|keep|preserve|prioriti[sz]e|stay)\b[^.!?]{0,100}\b(?:weight|fat|strength|muscle|fitness|conditioning|mobility|lean|bench|squat|deadlift)\b/i.test(String(text ?? ''));
}

export function shouldAttemptCoachFactExtraction(currentUserText, { sourceSurface = 'ask' } = {}) {
  const text = normalizeCoachFactText(currentUserText);
  if (!text) return { shouldAttempt: false, skippedReason: 'empty_user_turn' };
  const clauses = text.split(/(?<=[.!?;])\s+/).filter(Boolean);
  if (clauses.every(clause => detectCoachFactRemovalIntent(clause).isRemovalIntent) && !hasExplicitCoachGoalDeclaration(text)) {
    return { shouldAttempt: false, skippedReason: 'memory_removal_request' };
  }
  // The extractor decides which parts are durable; wording cannot establish that a turn has no facts.
  return { shouldAttempt: true, sourceSurface };
}

export function detectCoachFactRemovalIntent(currentUserText) {
  const text = normalizeCoachFactText(currentUserText);
  if (!text) return { isRemovalIntent: false, text: '' };
  const isRemovalIntent = REMOVAL_INTENT_PATTERNS.some((pattern) => pattern.test(text));
  const kindPreference = /\bgoal\b|\b(?:weight|fat)\b/i.test(text)
    ? 'goal_signal'
    : /\bconstraint\b/i.test(text)
      ? 'constraint'
      : /\binjur(?:y|ies)\b/i.test(text)
        ? 'injury'
        : /\btone|concise|demeaning|style\b/i.test(text)
          ? 'tone'
          : /\bprefer|preference\b/i.test(text)
            ? 'preference'
            : null;
  return { isRemovalIntent, text, kindPreference };
}

export function coachFactRemovalMatches(currentUserText, facts, { limit = 3 } = {}) {
  const intent = detectCoachFactRemovalIntent(currentUserText);
  if (!intent.isRemovalIntent) return [];
  const requestTokens = new Set(intent.text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
  const stopTokens = new Set(['remove', 'delete', 'clear', 'forget', 'that', 'this', 'goal', 'memory', 'fact', 'anymore', 'longer', 'true', 'want']);
  const usefulRequestTokens = [...requestTokens].filter((token) => !stopTokens.has(token));
  const scored = [];
  for (const row of Array.isArray(facts) ? facts : []) {
    const kind = normalizeCoachFactKind(row?.kind);
    const fact = normalizeCoachFactText(row?.fact);
    const id = String(row?.id ?? '').trim();
    if (!id || !fact || !isCoachFactKind(kind) || row?.supersededAt || row?.superseded_at) continue;
    const factTokens = new Set(fact.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
    const overlap = usefulRequestTokens.filter((token) => factTokens.has(token)).length;
    const quoted = [...String(intent.text).matchAll(/["“”']([^"“”']{3,80})["“”']/g)]
      .some((match) => fact.toLowerCase().includes(String(match[1]).toLowerCase()));
    const kindScore = intent.kindPreference && intent.kindPreference === kind ? 2 : 0;
    const score = (quoted ? 10 : 0) + overlap + kindScore;
    const hasContentTarget = usefulRequestTokens.length > 0 || /["“”']([^"“”']{3,80})["“”']/.test(intent.text);
    if ((hasContentTarget && (quoted || overlap > 0)) || (!hasContentTarget && kindScore > 0)) {
      scored.push({ row, score });
    }
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.min(Number(limit) || 3, 10)))
    .map((item) => item.row);
}

// A relative date alone can describe an onset. Only wording that limits a
// circumstance, such as "travelling next week", overrides a lasting fact.
const TEMPORARY_PERIOD_SCOPE = String.raw`(?:\b(?:for(?: the)?|until|through|travelling|traveling|away|on holiday|on vacation)|(?:^|[.!?;]\s*)(?:please\s+)?(?:skip|avoid|pause)\b[^.!?;,\n]*)\s+`;
const TEMPORARY_LIMITS = [
  [new RegExp(`${TEMPORARY_PERIOD_SCOPE}(?:today|tonight|this (?:morning|afternoon|evening|session|workout))\\b`, 'i'), () => 1],
  [new RegExp(`${TEMPORARY_PERIOD_SCOPE}tomorrow\\b`, 'i'), () => 2],
  [new RegExp(`${TEMPORARY_PERIOD_SCOPE}this (?:week|weekend)\\b`, 'i'), () => 7],
  [new RegExp(`${TEMPORARY_PERIOD_SCOPE}(?:next|coming) (?:week|weekend)\\b`, 'i'), () => 14],
  [/\bfor (?:the )?(?:next |coming )?(\d+|a|one|two|three|four|five|six) (day|week|month)s?\b/i, match => {
    const count = Number(match[1]) || { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 }[match[1].toLowerCase()] || 1;
    return count * { day: 1, week: 7, month: 30 }[match[2].toLowerCase()];
  }],
  [/\b(?:for now|temporar(?:y|ily)|at the moment|right now|while (?:i(?:['’]m| am) )?(?:travelling|traveling|away|on holiday|on vacation))\b/i, () => 14]
];
const MAX_FACT_LIFETIME_DAYS = 90;
const DEFAULT_TEMPORARY_DAYS = 14;

// The last date a fact applies, or null when it lasts. A stated end date wins;
// explicit time limits in the athlete's words override a "lasting" judgement.
export function coachFactExpiry({ lifetime, until, sourceQuote = '' } = {}, { today = new Date() } = {}) {
  if (/\buntil\b[^.!?;,\n]{0,80}\b(?:cleared|clearance|healed|recovered)\b/i.test(String(sourceQuote))) return null;
  const day = new Date(today);
  const start = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  const iso = days => new Date(start + Math.min(days, MAX_FACT_LIFETIME_DAYS) * 86400000).toISOString().slice(0, 10);
  if (typeof until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(until)) {
    const stated = Date.parse(`${until}T00:00:00Z`);
    if (Number.isFinite(stated) && stated >= start) return iso(Math.round((stated - start) / 86400000));
  }
  for (const [pattern, days] of TEMPORARY_LIMITS) {
    const match = pattern.exec(String(sourceQuote));
    if (match) return iso(days(match));
  }
  return lifetime === 'temporary' ? iso(DEFAULT_TEMPORARY_DAYS) : null;
}

export function normalizeCoachFactCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const normalized = {
    kind: normalizeCoachFactKind(candidate.kind),
    fact: normalizeCoachFactText(candidate.fact),
    confidence: Number(candidate.confidence ?? 0.7)
  };
  if (coachFactPolicyViolation(normalized)) return null;
  return {
    ...normalized,
    confidence: Number.isFinite(normalized.confidence) ? Math.max(0, Math.min(1, normalized.confidence)) : 0.7
  };
}

// Ask Coach mutations are a small command language. The model may suggest a
// command, but IDs and user wording are checked at the boundary before storage.
export function normalizeCoachFactOperation(operation, { currentUserText = '', today = new Date() } = {}) {
  if (!operation || typeof operation !== 'object') return null;
  const type = String(operation.type ?? '').trim().toLowerCase();
  const targetFactIds = [...new Set((Array.isArray(operation.targetFactIds) ? operation.targetFactIds : [])
    .map((id) => String(id ?? '').trim()).filter(Boolean))];
  if (!['add', 'replace', 'retire'].includes(type)) return null;
  if ((type === 'add' && targetFactIds.length > 0) || (type !== 'add' && targetFactIds.length === 0)) return null;
  const sourceQuote = normalizeCoachFactText(operation.sourceQuote);
  const trustedUserText = normalizeCoachFactText(currentUserText).toLowerCase();
  if (sourceQuote.length < 3 || !trustedUserText.includes(sourceQuote.toLowerCase())) return null;
  if (type === 'retire') return { type, targetFactIds, sourceQuote };
  const kind = normalizeCoachFactKind(operation.fact?.kind);
  const fact = normalizeCoachFactText(operation.fact?.fact);
  const confidence = Number(operation.fact?.confidence ?? 0.7);
  // Semantic extraction decides whether a grounded statement is durable. This
  // path keeps structural and prompt-injection boundaries so a stated 5x5
  // target is not mistaken for a derived training metric.
  if (coachFactStructureViolation({ kind, fact })) return null;
  const expiresOn = coachFactExpiry({ lifetime: operation.fact?.lifetime, until: operation.fact?.until ?? operation.fact?.expiresOn, sourceQuote }, { today });
  return {
    type,
    targetFactIds,
    sourceQuote,
    fact: { kind, fact, confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.7,
      ...(expiresOn ? { expiresOn } : {}) }
  };
}

export function evaluateCoachFactOperations(operations, options = {}) {
  const proposed = Array.isArray(operations) ? operations : [];
  if (proposed.length > 3) return null;
  const accepted = [];
  const usedTargets = new Set();
  for (const operation of proposed) {
    const normalized = normalizeCoachFactOperation(operation, options);
    if (!normalized || normalized.targetFactIds.some((id) => usedTargets.has(id))) return null;
    normalized.targetFactIds.forEach((id) => usedTargets.add(id));
    accepted.push(normalized);
  }
  return accepted;
}

export function evaluateCoachFactCandidates(candidates, { limit = 3 } = {}) {
  const proposed = Array.isArray(candidates) ? candidates : [];
  const accepted = [];
  const rejected = [];

  for (const candidate of proposed) {
    const normalized = {
      kind: normalizeCoachFactKind(candidate?.kind),
      fact: normalizeCoachFactText(candidate?.fact),
      confidence: Number(candidate?.confidence ?? 0.7)
    };
    const reason = coachFactPolicyViolation(normalized);
    if (reason) {
      rejected.push({
        kind: isCoachFactKind(normalized.kind) ? normalized.kind : 'unknown',
        reason
      });
      continue;
    }
    accepted.push({
      ...normalized,
      confidence: Number.isFinite(normalized.confidence) ? Math.max(0, Math.min(1, normalized.confidence)) : 0.7
    });
  }

  const facts = dedupeCoachFactCandidates(accepted, { limit });
  const rejectionReasonCounts = rejected.reduce((counts, item) => {
    counts[item.reason] = (counts[item.reason] ?? 0) + 1;
    return counts;
  }, {});
  const acceptedKindCounts = facts.reduce((counts, item) => {
    counts[item.kind] = (counts[item.kind] ?? 0) + 1;
    return counts;
  }, {});
  const rejectedKindCounts = rejected.reduce((counts, item) => {
    const kind = isCoachFactKind(item.kind) ? item.kind : 'unknown';
    counts[kind] = (counts[kind] ?? 0) + 1;
    return counts;
  }, {});

  return {
    facts,
    telemetry: {
      proposedFactCount: proposed.length,
      acceptedFactCount: facts.length,
      rejectedFactCount: rejected.length,
      acceptedKinds: acceptedKindCounts,
      rejectedKinds: rejectedKindCounts,
      rejectionReasons: rejectionReasonCounts,
      rejectedFacts: rejected
    }
  };
}

export function coachFactConflictKey(candidate) {
  const kind = normalizeCoachFactKind(candidate?.kind);
  const fact = normalizeCoachFactText(candidate?.fact).toLowerCase();
  if (kind === 'goal_signal' && (/\bbody[- ]weight\b/.test(fact)
    || /\b(?:lose|reduce|gain|maintain)\b.{0,60}\b(?:weight|body fat)\b/.test(fact))) {
    return 'goal:body_weight';
  }
  if (kind === 'tone' && /\b(concise|brief|short|terse|direct|succinct|detailed|thorough|long[-\s]?form|explain)\b/.test(fact)) {
    return 'tone:verbosity';
  }
  return null;
}

export function coachFactConflictSearchPattern(candidate) {
  const key = coachFactConflictKey(candidate);
  if (key === 'goal:body_weight') return '\\mbody[-[:space:]]weight\\M|\\m(lose|reduce|gain|maintain)\\M.{0,60}\\m(weight|body fat)\\M';
  if (key !== 'tone:verbosity') return null;
  const fact = normalizeCoachFactText(candidate?.fact).toLowerCase();
  if (/\b(concise|brief|short|terse|direct|succinct)\b/.test(fact)) {
    return '\\m(detailed|thorough|long[-[:space:]]?form|explain)\\M';
  }
  if (/\b(detailed|thorough|long[-\s]?form|explain)\b/.test(fact)) {
    return '\\m(concise|brief|short|terse|direct|succinct)\\M';
  }
  return null;
}

export function dedupeCoachFactCandidates(candidates, { limit = 3 } = {}) {
  const byKey = new Map();
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const normalized = normalizeCoachFactCandidate(candidate);
    if (!normalized) continue;
    const key = coachFactConflictKey(normalized) ?? `${normalized.kind}:${normalized.fact.toLowerCase()}`;
    const existing = byKey.get(key);
    if (!existing || normalized.confidence >= existing.confidence) {
      byKey.set(key, normalized);
    }
  }
  return [...byKey.values()]
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, limit);
}

export function coachFactsResponsePayload(facts) {
  const rows = Array.isArray(facts) ? facts : [];
  const grouped = Object.fromEntries(COACH_FACT_PRESENTATION.map((section) => [section.key, []]));
  for (const fact of rows) {
    const groupKey = COACH_FACT_GROUP_KEYS[fact?.kind];
    if (groupKey) grouped[groupKey].push(fact);
  }

  return {
    facts: rows,
    grouped,
    sections: COACH_FACT_PRESENTATION.map((section) => ({
      key: section.key,
      kind: section.kind,
      title: section.title,
      facts: grouped[section.key] ?? []
    })),
    availableKinds: COACH_FACT_PRESENTATION.map((section) => ({
      kind: section.kind,
      title: section.kindTitle,
      sectionTitle: section.title
    }))
  };
}

const PROGRAM_FACT_KINDS = new Set(['injury', 'preference', 'constraint', 'goal_signal']);

// Saved facts that can shape a new programme: active injuries and lasting preference and
// constraint facts, less any the athlete has asked Coach to forget in this conversation.
// A preference or constraint with an expiry describes a passing situation (a hotel
// week), and a programme outlives it. An injury restriction applies until it expires.
export function activeProgramFacts(snapshot = {}, { question = '', history = [], limit = 12 } = {}) {
  let facts = (snapshot.coachFacts ?? []).flatMap(row => {
    const kind = normalizeCoachFactKind(row?.kind);
    const fact = normalizeCoachFactText(row?.fact);
    const id = String(row?.id ?? '').trim();
    const temporary = kind !== 'injury' && Boolean(row?.expiresAt ?? row?.expires_at);
    return id && fact && PROGRAM_FACT_KINDS.has(kind) && !row?.supersededAt && !row?.superseded_at && !temporary ? [{ ...row, id, kind, fact }] : [];
  });
  for (const turn of [...history.filter(item => item?.role === 'user').map(item => item.content), question]) {
    if (typeof turn !== 'string') continue;
    const removed = new Set(coachFactRemovalMatches(turn, facts, { limit: 10 }).map(fact => fact.id));
    facts = facts.filter(fact => !removed.has(fact.id));
  }
  // Injuries first, so a full list never drops one; then the most recent. Only the newest
  // goal is offered: older goals would crowd out constraints and can contradict it.
  const sorted = facts.sort((a, b) => (a.kind === 'injury' ? 0 : 1) - (b.kind === 'injury' ? 0 : 1)
    || (Date.parse(b.createdAt ?? b.created_at ?? '') || 0) - (Date.parse(a.createdAt ?? a.created_at ?? '') || 0));
  const newestGoal = sorted.find(fact => fact.kind === 'goal_signal');
  return sorted.filter(fact => fact.kind !== 'goal_signal' || fact === newestGoal)
    .slice(0, limit).map(({ id, kind, fact }) => ({ id, kind, fact: fact.slice(0, 500) }));
}

// Whether the athlete has a usable goal: a live conversational declaration,
// a profile goal, an active goal_signal fact, or a goal-bearing strength plan.
export function coachingGoalKnown(snapshot = {}, { question = '', history = [] } = {}) {
  // A stated conversational goal is usable immediately, before durable extraction.
  // Only user turns count; assistant suggestions and tool data cannot set goals.
  const userTurns = [...history.filter(turn => turn?.role === 'user').map(turn => turn.content), question];
  let activeDeclarations = [];
  let activeFacts = snapshot.coachFacts ?? [];
  for (const turn of userTurns) {
    if (typeof turn !== 'string') continue;
    const removedDeclarations = new Set(coachFactRemovalMatches(turn, activeDeclarations, { limit: 10 }).map(fact => fact.id));
    activeDeclarations = activeDeclarations.filter(fact => !removedDeclarations.has(fact.id));
    const removedFacts = new Set(coachFactRemovalMatches(turn, activeFacts, { limit: 10 }).map(fact => fact.id));
    activeFacts = activeFacts.filter(fact => !removedFacts.has(fact.id));
    if (hasExplicitCoachGoalDeclaration(turn)) {
      activeDeclarations.push({ id: `declaration-${activeDeclarations.length}`, kind: 'goal_signal', fact: turn });
    }
  }
  if (activeDeclarations.length) return true;
  const user = snapshot.user ?? {};
  const directValues = [
    user.goal,
    user.primaryGoal,
    user.trainingGoal,
    user.goalType,
    snapshot.goal,
    snapshot.primaryGoal
  ];
  let activeDirectGoals = directValues
    .filter(value => typeof value === 'string' && value.trim())
    .map((fact, index) => ({ id: `profile-goal-${index}`, kind: 'goal_signal', fact }));
  for (const turn of userTurns) {
    const removed = new Set(coachFactRemovalMatches(turn, activeDirectGoals, { limit: 10 }).map(fact => fact.id));
    activeDirectGoals = activeDirectGoals.filter(fact => !removed.has(fact.id));
  }
  if (activeDirectGoals.length) return true;
  if (activeFacts.some((fact) => (
    fact?.kind === 'goal_signal'
    && !fact?.supersededAt
    && !fact?.superseded_at
    && typeof fact?.fact === 'string'
    && fact.fact.trim()
  ))) return true;
  return (snapshot.strengthPlans ?? []).some((plan) => (
    (Array.isArray(plan?.liftGoals) && plan.liftGoals.length > 0)
    || (typeof plan?.goal === 'string' && plan.goal.trim())
  ));
}
