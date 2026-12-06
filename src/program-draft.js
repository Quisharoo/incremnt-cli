import { randomUUID } from 'node:crypto';

// Single source of truth for the AI coach's <program_draft> block: extraction,
// JSON-shape validation, and normalization. Lives here (not in sync-service.js)
// so both the runtime (askCoach drops invalid drafts) and the eval harness
// (summary-evals.js catches malformed drafts in CI, before they ship and get
// silently dropped in prod) validate against the exact same rules. Moved verbatim
// from sync-service.js — behaviour-preserving.

export const PROGRAM_DRAFT_VERSION = 1;
export const VALID_PROGRAM_DRAFT_EQUIPMENT_TIERS = new Set(['fullGym', 'benchDumbbells', 'dumbbellsOnly', 'bodyweightOnly']);
export const VALID_PROGRAM_DRAFT_VOLUME_LEVELS = new Set(['minimum', 'moderate', 'high']);

export const PROGRAM_DRAFT_LIMITS = {
  nameMaxLen: 120,
  muscleGroupMaxLen: 60,
  dayLabelMaxLen: 60,
  dayTitleMaxLen: 120,
  daySubtitleMaxLen: 120,
  noteMaxLen: 1000,
  supersetKeyMaxLen: 64,
  minWeight: 0,
  maxWeight: 600,
  minReps: 1,
  maxReps: 30,
  minRir: 0,
  maxRir: 5,
  minSupersetOrder: 0,
  maxSupersetOrder: 24,
  minSetsPerExercise: 1,
  maxSetsPerExercise: 12,
  minExercisesPerDay: 1,
  maxExercisesPerDay: 24,
  minDaysPerWeek: 1,
  maxDaysPerWeek: 7,
  minDays: 1,
  maxDays: 14
};

function collapseBlankLines(text) {
  return String(text ?? '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function titleCaseExerciseName(name) {
  return String(name ?? '')
    .split(' ')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function normalizedExerciseDisplayName(name, canonicalizeExerciseName) {
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return '';
  const canonical = canonicalizeExerciseName ? canonicalizeExerciseName(trimmed) : trimmed.toLowerCase();
  return titleCaseExerciseName(canonical);
}

function hasOnlyAllowedKeys(value, allowedKeys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.keys(value).every((key) => allowedKeys.has(key));
}

function normalizeProgramDraftSet(set, timed = false) {
  // Normalized/materialized previews persist the fixed completion marker. It
  // remains server-owned (always false) but must round-trip for semantic checks.
  if (!hasOnlyAllowedKeys(set, new Set(['weight', 'reps', 'isWarmup', 'isComplete', 'targetDurationSeconds', 'rir', 'isTargetManuallyEdited']))) return null;

  if (set.rir != null && (!Number.isInteger(set.rir) || set.rir < 0 || set.rir > PROGRAM_DRAFT_LIMITS.maxRir)) return null;
  if (set.isTargetManuallyEdited != null && typeof set.isTargetManuallyEdited !== 'boolean') return null;
  const weight = Number(set?.weight);
  const reps = Number(set?.reps);
  if (!Number.isFinite(weight) || !Number.isInteger(reps)) return null;
  if (
    weight < PROGRAM_DRAFT_LIMITS.minWeight ||
    weight > PROGRAM_DRAFT_LIMITS.maxWeight ||
    (timed ? reps !== 0 || !Number.isInteger(set.targetDurationSeconds) || set.targetDurationSeconds < 1 || set.targetDurationSeconds > 86400 : reps < PROGRAM_DRAFT_LIMITS.minReps || reps > PROGRAM_DRAFT_LIMITS.maxReps || set.targetDurationSeconds != null)
  ) return null;
  return {
    weight,
    reps,
    isComplete: false,
    isWarmup: set?.isWarmup === true,
    ...(set.rir != null ? { rir: set.rir } : {}),
    ...(set.isTargetManuallyEdited ? { isTargetManuallyEdited: true } : {}),
    ...(timed ? { targetDurationSeconds: set.targetDurationSeconds } : {})
  };
}

function normalizeProgramDraftExercise(exercise, canonicalizeExerciseName, strict = false) {
  if (!hasOnlyAllowedKeys(exercise, new Set(['name', 'muscleGroup', 'sets', 'rir', 'note', 'supersetKey', 'supersetOrder', 'lastSuggestion', 'nextSuggestion', 'plannedRestSeconds', 'generatedSlotPurpose', 'needsCalibration', 'tracking', 'activityKind', 'warmupPolicy', 'progressionOverride']))) return null;

  if (exercise.warmupPolicy != null && !['automatic', 'custom', 'disabled'].includes(exercise.warmupPolicy)) return null;
  if (exercise.progressionOverride != null && !['inherit', 'off', 'conservative', 'assertive'].includes(exercise.progressionOverride)) return null;
  if (exercise.needsCalibration != null && typeof exercise.needsCalibration !== 'boolean') return null;
  const name = normalizedExerciseDisplayName(exercise?.name, canonicalizeExerciseName);
  const muscleGroup = String(exercise?.muscleGroup ?? '').trim();
  // strict (eval): any invalid set rejects the whole draft — catches partial
  // malformation as a regression signal. lenient (runtime, default): drop the
  // bad set and salvage a usable program for the user.
  const timed = exercise.tracking === 'duration';
  const kinds = ['hold', 'stairs', 'walking', 'running', 'cycling', 'rowing', 'elliptical', 'flexibility', 'other'];
  if (exercise.tracking != null && !['duration', 'repetitions'].includes(exercise.tracking)) return null;
  if (exercise.activityKind != null && (!timed || !kinds.includes(exercise.activityKind))) return null;
  const mappedSets = Array.isArray(exercise?.sets) ? exercise.sets.map(set => normalizeProgramDraftSet(set, timed)) : [];
  if (strict && mappedSets.some((set) => !set)) return null;
  const sets = mappedSets.filter(Boolean);

  if (!name || name.length > PROGRAM_DRAFT_LIMITS.nameMaxLen) return null;
  if (!muscleGroup || muscleGroup.length > PROGRAM_DRAFT_LIMITS.muscleGroupMaxLen) return null;
  if (
    sets.length < PROGRAM_DRAFT_LIMITS.minSetsPerExercise ||
    sets.length > PROGRAM_DRAFT_LIMITS.maxSetsPerExercise
  ) return null;

  const rir = exercise?.rir == null ? null : Number(exercise.rir);
  if (rir != null && (
    !Number.isInteger(rir) ||
    rir < PROGRAM_DRAFT_LIMITS.minRir ||
    rir > PROGRAM_DRAFT_LIMITS.maxRir
  )) return null;

  const note = exercise?.note == null ? null : String(exercise.note);
  if (note && note.length > PROGRAM_DRAFT_LIMITS.noteMaxLen) return null;
  const lastSuggestion = exercise?.lastSuggestion == null ? '' : String(exercise.lastSuggestion);
  const nextSuggestion = exercise?.nextSuggestion == null ? '' : String(exercise.nextSuggestion);
  const plannedRestSeconds = exercise?.plannedRestSeconds == null ? null : Number(exercise.plannedRestSeconds);
  const generatedSlotPurpose = exercise?.generatedSlotPurpose == null ? null : String(exercise.generatedSlotPurpose).trim();
  if (lastSuggestion.length > PROGRAM_DRAFT_LIMITS.noteMaxLen || nextSuggestion.length > PROGRAM_DRAFT_LIMITS.noteMaxLen) return null;
  if (plannedRestSeconds != null && (!Number.isInteger(plannedRestSeconds) || plannedRestSeconds < 1 || plannedRestSeconds > 600)) return null;
  if (generatedSlotPurpose != null && (!generatedSlotPurpose || generatedSlotPurpose.length > 80)) return null;

  const supersetKey = exercise?.supersetKey == null ? null : String(exercise.supersetKey).trim();
  if (supersetKey != null && (
    !supersetKey ||
    supersetKey.length > PROGRAM_DRAFT_LIMITS.supersetKeyMaxLen
  )) return null;

  const supersetOrder = exercise?.supersetOrder == null ? null : Number(exercise.supersetOrder);
  if (supersetKey == null && supersetOrder != null) return null;
  if (supersetKey != null && (
    !Number.isInteger(supersetOrder) ||
    supersetOrder < PROGRAM_DRAFT_LIMITS.minSupersetOrder ||
    supersetOrder > PROGRAM_DRAFT_LIMITS.maxSupersetOrder
  )) return null;

  return {
    name,
    muscleGroup,
    lastSuggestion,
    nextSuggestion,
    sets,
    ...(timed ? { tracking: 'duration', ...(exercise.activityKind ? { activityKind: exercise.activityKind } : {}) } : {}),
    ...(exercise.warmupPolicy ? { warmupPolicy: exercise.warmupPolicy } : {}),
    ...(exercise.progressionOverride ? { progressionOverride: exercise.progressionOverride } : {}),
    ...(exercise.needsCalibration === true ? { needsCalibration: true } : {}),
    ...(note ? { note } : {}),
    ...(rir != null ? { rir } : {}),
    ...(plannedRestSeconds != null ? { plannedRestSeconds } : {}),
    ...(generatedSlotPurpose != null ? { generatedSlotPurpose } : {}),
    ...(supersetKey != null ? { supersetKey, supersetOrder } : {})
  };
}

function hasValidDaySupersets(exercises) {
  const grouped = new Map();
  for (const exercise of exercises) {
    if (!exercise.supersetKey) continue;
    const existing = grouped.get(exercise.supersetKey) ?? [];
    existing.push(exercise);
    grouped.set(exercise.supersetKey, existing);
  }

  for (const group of grouped.values()) {
    if (group.length < 2) return false;
    const orders = new Set();
    for (const exercise of group) {
      if (!Number.isInteger(exercise.supersetOrder)) return false;
      if (orders.has(exercise.supersetOrder)) return false;
      orders.add(exercise.supersetOrder);
    }
  }

  return true;
}

function normalizeProgramDraftDay(day, canonicalizeExerciseName, strict = false) {
  if (!hasOnlyAllowedKeys(day, new Set(['dayLabel', 'title', 'subtitle', 'exercises']))) return null;

  const dayLabel = String(day?.dayLabel ?? '').trim();
  const title = String(day?.title ?? '').trim();
  const subtitle = String(day?.subtitle ?? '').trim();
  const mappedExercises = Array.isArray(day?.exercises)
    ? day.exercises.map((exercise) => normalizeProgramDraftExercise(exercise, canonicalizeExerciseName, strict))
    : [];
  if (strict && mappedExercises.some((exercise) => !exercise)) return null;
  const exercises = mappedExercises.filter(Boolean);

  if (!dayLabel || dayLabel.length > PROGRAM_DRAFT_LIMITS.dayLabelMaxLen) return null;
  if (!title || title.length > PROGRAM_DRAFT_LIMITS.dayTitleMaxLen) return null;
  if (subtitle.length > PROGRAM_DRAFT_LIMITS.daySubtitleMaxLen) return null;
  if (
    exercises.length < PROGRAM_DRAFT_LIMITS.minExercisesPerDay ||
    exercises.length > PROGRAM_DRAFT_LIMITS.maxExercisesPerDay
  ) return null;
  if (!hasValidDaySupersets(exercises)) return null;

  return { dayLabel, title, subtitle, exercises };
}

export function normalizeProgramDraft(rawProgram, { canonicalizeExerciseName, strict = false } = {}) {
  if (!rawProgram || typeof rawProgram !== 'object' || Array.isArray(rawProgram)) return null;
  if (!hasOnlyAllowedKeys(rawProgram, new Set([
    'name',
    'daysPerWeek',
    'equipmentTier',
    'volumeLevel',
    // Normalized drafts include this fixed public marker; accept it again so
    // semantic validation can re-check a materialized preview.
    'source',
    'currentDayIndex',
    'trainingWeekdays',
    'days',
    'block'
  ]))) return null;

  const name = String(rawProgram.name ?? '').trim();
  const mappedDays = Array.isArray(rawProgram.days)
    ? rawProgram.days.map((day) => normalizeProgramDraftDay(day, canonicalizeExerciseName, strict))
    : [];
  if (strict && mappedDays.some((day) => !day)) return null;
  const days = mappedDays.filter(Boolean);
  const daysPerWeek = Number(rawProgram.daysPerWeek);
  const currentDayIndex = rawProgram.currentDayIndex == null ? 0 : Number(rawProgram.currentDayIndex);
  const equipmentTier = String(rawProgram.equipmentTier ?? 'fullGym').trim();
  const volumeLevel = String(rawProgram.volumeLevel ?? 'moderate').trim();
  const trainingWeekdays = rawProgram.trainingWeekdays == null
    ? null
    : Array.isArray(rawProgram.trainingWeekdays)
      ? [...new Set(rawProgram.trainingWeekdays.map((day) => Number(day)))]
      : null;

  if (!name || name.length > PROGRAM_DRAFT_LIMITS.nameMaxLen) return null;
  if (days.length < PROGRAM_DRAFT_LIMITS.minDays || days.length > PROGRAM_DRAFT_LIMITS.maxDays) return null;
  if (
    !Number.isInteger(daysPerWeek) ||
    daysPerWeek < PROGRAM_DRAFT_LIMITS.minDaysPerWeek ||
    daysPerWeek > PROGRAM_DRAFT_LIMITS.maxDaysPerWeek
  ) return null;
  if (!Number.isInteger(currentDayIndex) || currentDayIndex < 0 || currentDayIndex >= days.length) return null;
  if (!VALID_PROGRAM_DRAFT_EQUIPMENT_TIERS.has(equipmentTier) || !VALID_PROGRAM_DRAFT_VOLUME_LEVELS.has(volumeLevel)) return null;
  if (trainingWeekdays != null && (
    trainingWeekdays.length < 1 ||
    trainingWeekdays.length > PROGRAM_DRAFT_LIMITS.maxDaysPerWeek ||
    trainingWeekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6)
  )) return null;

  let block = null;
  if (rawProgram.block != null) {
    block = normalizeProgramBlock(rawProgram.block);
    if (!block) return null;
  }

  return {
    name,
    daysPerWeek,
    equipmentTier,
    volumeLevel,
    source: 'guided',
    days,
    currentDayIndex,
    ...(trainingWeekdays ? { trainingWeekdays } : {}),
    ...(block ? { block } : {})
  };
}

export const PROGRAM_BLOCK_LIMITS = Object.freeze({ minWeeks: 4, maxWeeks: 16, defaultWeeks: 8 });

// A dated block: the programme runs for durationWeeks from startDate. A null
// startDate starts when the athlete applies it; a null durationWeeks keeps going
// with no end. Blocks carry no goals or targets.
export function normalizeProgramBlock(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !hasOnlyAllowedKeys(value, new Set(['startDate', 'durationWeeks']))) return null;
  // A null length is an ongoing programme: it only needs a dated start to queue.
  const durationWeeks = value.durationWeeks ?? null;
  if (durationWeeks !== null && (!Number.isInteger(durationWeeks) || durationWeeks < PROGRAM_BLOCK_LIMITS.minWeeks || durationWeeks > PROGRAM_BLOCK_LIMITS.maxWeeks)) return null;
  const startDate = value.startDate ?? null;
  if (durationWeeks === null && startDate === null) return null;
  if (startDate !== null) {
    if (typeof startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return null;
    const parsed = new Date(`${startDate}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== startDate) return null;
  }
  return { startDate, durationWeeks };
}

// Native previews carry IDs and provenance. Their client-reported copy can
// describe a prior draft, but none of those fields establish review or authority.
export function normalizeProgramDraftContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const pick = (item, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]]));
  const object = item => item && typeof item === 'object' && !Array.isArray(item);
  if (!Array.isArray(value.days) || value.days.length > PROGRAM_DRAFT_LIMITS.maxDays) return null;
  const draft = pick(value, ['name', 'daysPerWeek', 'equipmentTier', 'volumeLevel', 'currentDayIndex', 'trainingWeekdays']);
  draft.days = value.days.map(day => {
    if (!object(day) || !Array.isArray(day.exercises) || day.exercises.length > PROGRAM_DRAFT_LIMITS.maxExercisesPerDay) return null;
    return { ...pick(day, ['dayLabel', 'title', 'subtitle']), exercises: day.exercises.map(exercise => {
      if (!object(exercise) || !Array.isArray(exercise.sets) || exercise.sets.length > PROGRAM_DRAFT_LIMITS.maxSetsPerExercise) return null;
      return { ...pick(exercise, ['name', 'muscleGroup', 'rir', 'note', 'lastSuggestion', 'nextSuggestion',
        'plannedRestSeconds', 'generatedSlotPurpose', 'needsCalibration', 'tracking', 'activityKind', 'supersetKey', 'supersetOrder', 'warmupPolicy', 'progressionOverride']),
        ...(exercise.generatedPrescriptionSource?.needsCalibration === true ? { needsCalibration: true } : {}),
        ...(exercise.supersetGroupId != null ? { supersetKey: exercise.supersetGroupId } : {}),
        sets: exercise.sets.map(set => object(set) ? pick(set, ['weight', 'reps', 'isWarmup', 'targetDurationSeconds', 'rir', 'isTargetManuallyEdited']) : null) };
    }) };
  });
  // Reject malformed children before the strict normalizer examines their fields.
  if (draft.days.some(day => !day || day.exercises.some(exercise => !exercise || exercise.sets.some(set => !set)))) return null;
  return normalizeProgramDraft(draft, { strict: true });
}

function defaultWeekdaysForDaysPerWeek(daysPerWeek) {
  const schedule = {
    1: [1],
    2: [1, 4],
    3: [1, 3, 5],
    4: [1, 2, 4, 5],
    5: [1, 2, 3, 4, 5],
    6: [1, 2, 3, 4, 5, 6],
    7: [0, 1, 2, 3, 4, 5, 6]
  };
  return schedule[daysPerWeek] ?? schedule[3];
}

function defaultProgramIdFactory() {
  return randomUUID();
}

function defaultChildIdFactory() {
  return randomUUID();
}

function defaultSupersetIdFactory() {
  return randomUUID();
}

export function buildProgramFromDraft(rawProgram, {
  now = new Date(),
  idFactory = defaultProgramIdFactory,
  childIdFactory = defaultChildIdFactory,
  supersetIdFactory = defaultSupersetIdFactory,
  provenanceSource = 'cli-agent',
  sourceType = 'program',
  sourceVersion = PROGRAM_DRAFT_VERSION
} = {}) {
  const draft = normalizeProgramDraft(rawProgram, { strict: true });
  if (!draft) {
    throw new Error('Invalid generated program draft.');
  }

  const createdAt = now instanceof Date ? now.toISOString() : new Date(now).toISOString();
  const trustedProvenance = (provenanceSource === 'ai-coach' && sourceType === 'program' && sourceVersion === 2)
    || (provenanceSource === 'cli-agent' && sourceType === 'program' && sourceVersion === PROGRAM_DRAFT_VERSION)
    || (provenanceSource === 'chatgpt-mcp' && sourceType === 'program_generation' && sourceVersion === 1);
  if (!trustedProvenance) {
    throw new Error('Invalid trusted program provenance.');
  }
  const days = draft.days.map((day) => {
    const supersetGroupIds = new Map();
    const groupIdForKey = (key) => {
      if (!supersetGroupIds.has(key)) {
        supersetGroupIds.set(key, supersetIdFactory('superset'));
      }
      return supersetGroupIds.get(key);
    };

    return {
      id: childIdFactory('day'),
      dayLabel: day.dayLabel,
      title: day.title,
      subtitle: day.subtitle,
      exercises: day.exercises.map((exercise) => ({
        id: childIdFactory('exercise'),
        name: exercise.name,
        muscleGroup: exercise.muscleGroup,
        lastSuggestion: exercise.lastSuggestion,
        nextSuggestion: exercise.nextSuggestion,
        ...(exercise.tracking === 'duration' ? { tracking: exercise.tracking, ...(exercise.activityKind ? { activityKind: exercise.activityKind } : {}) } : {}),
        ...(exercise.warmupPolicy ? { warmupPolicy: exercise.warmupPolicy } : {}),
        ...(exercise.progressionOverride ? { progressionOverride: exercise.progressionOverride } : {}),
        ...(exercise.plannedRestSeconds != null ? { plannedRestSeconds: exercise.plannedRestSeconds } : {}),
        ...(exercise.generatedSlotPurpose != null ? { generatedSlotPurpose: exercise.generatedSlotPurpose } : {}),
        ...(exercise.needsCalibration === true ? { generatedPrescriptionSource: { source: 'fallbackEstimate', needsCalibration: true, confidence: 'low' } } : {}),
        sets: exercise.sets.map((set) => ({
          id: childIdFactory('set'),
          weight: set.weight,
          reps: set.reps,
          isComplete: false,
          isWarmup: set.isWarmup === true,
          ...(set.rir != null ? { rir: set.rir } : {}),
          ...(set.isTargetManuallyEdited ? { isTargetManuallyEdited: true } : {}),
          ...(set.targetDurationSeconds != null ? { targetDurationSeconds: set.targetDurationSeconds } : {})
        })),
        ...(exercise.note ? { note: exercise.note } : {}),
        ...(exercise.rir != null ? { rir: exercise.rir } : {}),
        ...(exercise.supersetKey
          ? {
              supersetGroupId: groupIdForKey(exercise.supersetKey),
              supersetOrder: exercise.supersetOrder
            }
          : {})
      }))
    };
  });

  return {
    id: idFactory('program'),
    name: draft.name,
    daysPerWeek: draft.daysPerWeek,
    equipmentTier: draft.equipmentTier,
    volumeLevel: draft.volumeLevel,
    source: 'aiCoach',
    days,
    currentDayIndex: draft.currentDayIndex,
    completedDayIndices: [],
    completedCyclesCount: 0,
    cycleProgressionUpdates: [],
    adaptationEvents: [],
    trainingWeekdays: draft.trainingWeekdays ?? defaultWeekdaysForDaysPerWeek(draft.daysPerWeek),
    weekdayOverrides: {},
    activatedAt: createdAt,
    externalInputProvenance: {
      source: provenanceSource,
      type: sourceType,
      version: sourceVersion,
      createdAt,
      tokenHint: null
    },
    changeHistory: []
  };
}

export function extractAskProgramDraft(rawText, { canonicalizeExerciseName, strict = false } = {}) {
  const text = String(rawText ?? '');
  const match = text.match(/<program_draft>\s*([\s\S]*?)\s*<\/program_draft>/i);
  if (!match) {
    return { answerText: text.trim(), programDraft: null };
  }

  const answerText = collapseBlankLines(text.replace(match[0], ''));
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (err) {
    console.warn('askCoach: <program_draft> JSON parse failed — dropping draft:', err.message);
    return { answerText, programDraft: null };
  }

  const program = normalizeProgramDraft(parsed, { canonicalizeExerciseName, strict });
  if (!program) {
    console.warn('askCoach: <program_draft> payload failed validation — dropping draft');
    return { answerText, programDraft: null };
  }

  return {
    answerText,
    programDraft: {
      program,
      provenance: {
        source: 'ai-coach',
        type: 'program',
        version: PROGRAM_DRAFT_VERSION,
        createdAt: new Date().toISOString(),
        tokenHint: null
      }
    }
  };
}

/**
 * Whether `rawText` contains a <program_draft> tag at all (valid or not).
 * Lets the eval distinguish "no draft" from "malformed draft".
 */
export function hasProgramDraftBlock(rawText) {
  return /<\s*\/?\s*program_draft\b[^>]*>/i.test(String(rawText ?? ''));
}
