import { getCardioWorkoutHistory } from './cardio-history.js';
import { getTrainingAnalysisSummary } from './training-analysis.js';
import { canonicalExerciseName } from './internal/exercise-identity.js';
import { normalizeDateOnly, normalizedToolDateOnly } from './internal/dates.js';
import { boundedInteger, coachToolResult } from './internal/tool-result.js';

import {
  getNextSession,
  getRecentSessions,
  plannedVsActual,
  sessionDetails,
  whyDidThisChange
} from './sessions.js';

import {
  getCycleProgressionSummary,
  getProgramChangeHistory,
  getProgramProgress,
  programDetail,
  programList,
  programSummary
} from './programs.js';

import {
  getBodyWeightSnapshot,
  getHealthHistory,
  getIncrementScore,
  getReadinessSnapshot,
  trainingLoad
} from './health.js';

import {
  getAthleteSnapshot,
  getExerciseHistory,
  getExerciseProgressSummary,
  getMuscleVolumeTrend,
  getRecords,
  getTrainingProfile,
  getWeeklyVolume
} from './records-progress.js';

import {
  compareSessionToObservations,
  getCurrentCoachObservations
} from './coach-observations.js';

const COACH_TOOL_RESULT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['toolName', 'params', 'rows', 'facts', 'sourceTimestamp', 'sourceIds', 'missingDataFlags'],
  properties: {
    toolName: { type: 'string' },
    params: { type: 'object' },
    rows: { type: 'array', items: { type: 'object' } },
    facts: { type: 'object' },
    sourceTimestamp: { type: ['string', 'null'] },
    sourceIds: { type: 'array', items: { type: 'string' } },
    missingDataFlags: { type: 'array', items: { type: 'string' } }
  }
});

export const COACH_READ_TOOL_SCHEMAS = Object.freeze({
  get_training_analysis_summary: Object.freeze({
    description: 'Read compact completed-week training consistency, effective-set coverage and separate fixed-load rep trends for comparable lifts. Includes sample counts, prescription uncertainty and session IDs; does not infer scheduled adherence, plateaus or causal recovery effects.',
    inputSchema: { type: 'object', properties: { today: { type: 'string', format: 'date' }, weeks: { type: 'integer', minimum: 2, maximum: 12, default: 8 }, limitExercises: { type: 'integer', minimum: 1, maximum: 20, default: 12 } }, additionalProperties: false },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_session: Object.freeze({
    description: 'Read one completed strength session by an ID returned from get_recent_sessions.',
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string', minLength: 1, description: 'Session ID from get_recent_sessions.' } }, additionalProperties: false },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  compare_session_to_plan: Object.freeze({
    description: 'Compare one completed session with its recorded programme prescription.',
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string', minLength: 1, description: 'Session ID from get_recent_sessions.' } }, additionalProperties: false },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  explain_session_context: Object.freeze({
    description: 'Read the recorded progression, adaptation, effort, and recommendation context for one session.',
    inputSchema: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string', minLength: 1, description: 'Session ID from get_recent_sessions.' } }, additionalProperties: false },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  list_programs: Object.freeze({
    description: 'List the connected athlete’s programmes and identify the active programme.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_program: Object.freeze({
    description: 'Read the active or requested programme, including its training days and prescribed exercises.',
    inputSchema: { type: 'object', properties: { programId: { type: 'string', description: 'Optional programme ID from list_programs; defaults to the active programme.' } }, additionalProperties: false },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_training_load: Object.freeze({
    description: 'Read the athlete’s recorded 7-day and 28-day training-load comparison and per-workout-type breakdown.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_weekly_volume: Object.freeze({
    description: 'Summarize current and previous ISO-week strength volume.',
    inputSchema: {
      type: 'object',
      properties: {
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_recent_sessions: Object.freeze({
    description: 'Read recent completed strength sessions with completed sets and user-authored notes.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 3 },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' },
        recencyCutoffDays: { type: 'integer', minimum: 1, maximum: 365, default: 14 },
        includeStale: { type: 'boolean', default: true }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_exercise_history: Object.freeze({
    description: 'Read recent set history and current plan targets for canonical exercise identities.',
    inputSchema: {
      type: 'object',
      properties: {
        exercises: {
          type: 'array',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                required: ['canonical'],
                properties: {
                  canonical: { type: 'string' },
                  displayName: { type: 'string' }
                },
                additionalProperties: false
              }
            ]
          },
          default: []
        },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 6 },
        comparisonMode: { type: 'string', enum: ['same_working_weight'] },
        comparisonCount: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
        workingWeightKg: { type: 'number', minimum: 0, description: 'Optional recorded working-set weight to compare. Defaults to the latest completed top working-set weight.' },
        since: { type: 'string', format: 'date', description: 'Optional inclusive start date.' },
        until: { type: 'string', format: 'date', description: 'Optional inclusive end date.' },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' },
        recencyCutoffDays: { type: 'integer', minimum: 1, maximum: 365, default: 14 }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_next_session: Object.freeze({
    description: 'Read the active program day marked up next plus relevant recent exercise history.',
    inputSchema: {
      type: 'object',
      properties: {
        historyLimit: { type: 'integer', minimum: 1, maximum: 20, default: 8 },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' },
        recencyCutoffDays: { type: 'integer', minimum: 1, maximum: 365, default: 14 }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_readiness_snapshot: Object.freeze({
    description: 'Read recent recovery, readiness, training-load, and cardio context without deriving exact workout facts from memory.',
    inputSchema: {
      type: 'object',
      properties: {
        recentDays: { type: 'integer', minimum: 1, maximum: 60, default: 14 },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' },
        exclude: {
          type: 'array',
          items: { type: 'string', enum: ['recovery', 'otherWorkouts', 'bodyWeight', 'trainingLoad'] },
          default: []
        }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_body_weight_snapshot: Object.freeze({
    description: 'Read profile body weight plus recent HealthKit body-mass readings, compact trend facts, and chartable rows when body weight sharing is enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        recentDays: { type: 'integer', minimum: 1, maximum: 365, default: 30 },
        since: { type: 'string', format: 'date', description: 'Optional inclusive start date for a calendar-aligned trend window.' },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' },
        exclude: {
          type: 'array',
          items: { type: 'string', enum: ['bodyWeight'] },
          default: []
        }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_cardio_workout_history: Object.freeze({
    description: 'Read bounded individual non-strength Apple Health workouts, including activity type, local date/time, duration, distance and recorded heart rate when shared. Includes weekly typed totals for the whole window and a nextCursor for more workouts. Use for run counts, cardio adherence and whether more cardio is needed. Missing workouts do not prove inactivity. Average HR and exercise minutes do not prove Zone 2; intensity remains unknown without zone evidence.',
    inputSchema: { type: 'object', properties: {
      since: { type: 'string', format: 'date' }, until: { type: 'string', format: 'date' },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      cursor: { type: 'string', maxLength: 64 },
      exclude: { type: 'array', items: { type: 'string', enum: ['otherWorkouts', 'recovery'] }, default: [] }
    }, additionalProperties: false }, outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_health_history: Object.freeze({
    description: 'Read bounded daily HealthKit history for body measurements (waist circumference and height in cm, BMI in kg/m², body fat in percent, lean mass in kg; explicit body-measurement sharing required), recovery, activity, and logged nutrition (dietary energy in kcal; protein, fat, carbohydrates in grams). Food logs can be incomplete. Resting energy in kcal requires explicit resting-energy sharing. Add resting and active energy once for recorded expenditure on matched dates; never add workout calories again. Today may be incomplete. Active energy alone is not total expenditure or calorie intake.',
    inputSchema: {
      type: 'object',
      properties: {
        metrics: {
          type: 'array',
          items: { type: 'string', enum: ['body_weight', 'body_fat_percentage', 'lean_body_mass', 'waist_circumference', 'height', 'body_mass_index', 'sleep_duration', 'resting_heart_rate', 'hrv', 'vo2_max', 'respiratory_rate', 'body_temperature', 'steps', 'active_energy', 'resting_energy', 'walking_running_distance', 'exercise_minutes', 'stand_minutes', 'dietary_energy', 'dietary_protein', 'dietary_fat', 'dietary_carbohydrates'] },
          default: []
        },
        since: { type: 'string', format: 'date', description: 'Inclusive start date; defaults to 30 days before until.' },
        until: { type: 'string', format: 'date', description: 'Inclusive end date; defaults to today.' },
        granularity: { type: 'string', enum: ['day'], default: 'day' },
        exclude: { type: 'array', items: { type: 'string', enum: ['recovery', 'otherWorkouts', 'bodyWeight', 'bodyMeasurements', 'restingEnergy', 'nutrition'] }, default: [] }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_increment_score: Object.freeze({
    description: 'Read the latest Increment Score with components, top positive/negative drivers, day-over-day delta, and recent score history.',
    inputSchema: {
      type: 'object',
      properties: {
        historyDays: { type: 'integer', minimum: 1, maximum: 60, default: 14 }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_records: Object.freeze({
    description: 'Read best estimated 1RM records, optionally scoped to canonical exercise identities.',
    inputSchema: {
      type: 'object',
      properties: {
        exercises: {
          type: 'array',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                required: ['canonical'],
                properties: {
                  canonical: { type: 'string' },
                  displayName: { type: 'string' }
                },
                additionalProperties: false
              }
            ]
          },
          default: []
        },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
        recentSince: { type: 'string', description: 'Optional YYYY-MM-DD lower bound for recent all-time record facts.' },
        today: { type: 'string', description: 'Optional YYYY-MM-DD upper bound for recent all-time record facts.' }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_exercise_progress_summary: Object.freeze({
    description: 'Summarize first, best, and latest progress for scoped exercises over a date window.',
    inputSchema: {
      type: 'object',
      properties: {
        exercises: {
          type: 'array',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                required: ['canonical'],
                properties: {
                  canonical: { type: 'string' },
                  displayName: { type: 'string' }
                },
                additionalProperties: false
              }
            ]
          },
          default: []
        },
        since: { type: 'string', description: 'Optional start date, e.g. 2026-01-01.' },
        until: { type: 'string', format: 'date', description: 'Optional inclusive end date.' },
        programId: { type: 'string', description: 'Optional program ID used to scope exercise names.' },
        sessionProgramId: { type: 'string', description: 'Optional program ID used to restrict source sessions.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 12 },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_program_progress: Object.freeze({
    description: 'Summarize active program progress using cycles, training load, and exercise first/best/latest evidence.',
    inputSchema: {
      type: 'object',
      properties: {
        programId: { type: 'string', description: 'Optional program ID; defaults to active program.' },
        since: { type: 'string', description: 'Optional start date, e.g. 2026-01-01.' },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' },
        limitExercises: { type: 'integer', minimum: 1, maximum: 50, default: 10 }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_program_change_history: Object.freeze({
    description: 'Read recent durable program prescription and schedule changes for the active or requested program.',
    inputSchema: {
      type: 'object',
      properties: {
        programId: { type: 'string', description: 'Optional program ID; defaults to active program.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_training_profile: Object.freeze({
    description: 'Summarize stable lifter profile evidence from current program, logged exercises, cadence, and recent notes.',
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'Optional start date, e.g. 2026-01-01.' },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_athlete_snapshot: Object.freeze({
    description: 'Read a compact athlete-state snapshot for Coach curation: profile, score, volume, readiness, records, recent sessions, and notes.',
    inputSchema: {
      type: 'object',
      properties: {
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' },
        windowDays: { type: 'integer', minimum: 1, maximum: 365, default: 35 },
        exclude: {
          type: 'array',
          items: { type: 'string', enum: ['recovery', 'records', 'notes', 'score', 'volume', 'muscleVolume', 'bodyweight'] },
          default: []
        }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_muscle_volume_trend: Object.freeze({
    description: 'Per-muscle strength volume (weight×reps) and effective sets per ISO week for the last N weeks. Use effective sets for muscle coverage/neglect; use volume only for load moved.',
    inputSchema: {
      type: 'object',
      properties: {
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' },
        weeks: { type: 'integer', minimum: 1, maximum: 12, default: 4 }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_cycle_progression_summary: Object.freeze({
    description: 'Summarize completed cycle progression counts and adherence.',
    inputSchema: {
      type: 'object',
      properties: {
        programId: { type: 'string', description: 'Optional program ID.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 8 }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  get_current_coach_observations: Object.freeze({
    description: 'Read current persisted Coach observations available to Ask Coach.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
        includeDismissed: { type: 'boolean', default: false },
        includeOutcomeHistory: { type: 'boolean', default: false },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  }),
  compare_session_to_observations: Object.freeze({
    description: 'Compare the latest or requested workout session against durable Coach observations, optionally including retired observations that still carry outcome history.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional session id; defaults to the newest session.' },
        observationLimit: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
        includeOutcomeHistory: { type: 'boolean', default: false },
        today: { type: 'string', format: 'date', description: 'Optional anchor date; defaults to today.' }
      },
      additionalProperties: false
    },
    outputSchema: COACH_TOOL_RESULT_SCHEMA
  })
});

export const COACH_READ_TOOL_NAMES = Object.freeze(Object.keys(COACH_READ_TOOL_SCHEMAS));


export function normalizeToolExercises(exercises) {
  if (!Array.isArray(exercises)) return [];
  const isSlotId = value => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value).trim());
  return exercises
    .map((exercise) => {
      if (typeof exercise === 'string') {
        if (isSlotId(exercise)) throw new Error('Use an exercise name, not a programme slot ID.');
        const canonical = canonicalExerciseName(exercise);
        return canonical ? { canonical, displayName: exercise } : null;
      }
      if (exercise && typeof exercise === 'object') {
        const names = [exercise.canonical, exercise.displayName, exercise.name]
          .filter(value => typeof value === 'string' && value.trim() && !isSlotId(value));
        const canonical = canonicalExerciseName(names[0]);
        if (!canonical) throw new Error('Provide an exercise name in canonical or displayName, not only a programme slot ID.');
        if (names.some(name => canonicalExerciseName(name) !== canonical)) {
          throw new Error('Conflicting exercise names. Use the same exercise name or equivalent alias in canonical and displayName.');
        }
        return {
          canonical,
          displayName: names.find(name => name === exercise.displayName || name === exercise.name) ?? names[0]
        };
      }
      return null;
    })
    .filter(Boolean);
}

function normalizeCoachToolInput(toolName, input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  if (['get_session', 'compare_session_to_plan', 'explain_session_context'].includes(toolName)) {
    return { sessionId: String(source.sessionId ?? '') };
  }
  if (toolName === 'list_programs') return {};
  if (toolName === 'get_training_load') {
    return { exclude: new Set([
      ...(Array.isArray(source.exclude) ? source.exclude.map(String) : []),
      ...(Array.isArray(source._privacyExclude) ? source._privacyExclude.map(String) : [])
    ]) };
  }
  if (toolName === 'get_program') return { programId: source.programId ? String(source.programId) : null, today: normalizedToolDateOnly(source.today) };
  if (toolName === 'get_weekly_volume') {
    const today = source.today ? new Date(source.today) : new Date();
    return { today: Number.isNaN(today.getTime()) ? new Date() : today };
  }
  if (toolName === 'get_recent_sessions') {
    return {
      limit: boundedInteger(source.limit, { defaultValue: 3, min: 1, max: 20 }),
      today: normalizedToolDateOnly(source.today),
      recencyCutoffDays: boundedInteger(source.recencyCutoffDays, { defaultValue: 14, min: 1, max: 365 }),
      includeStale: source.includeStale !== false
    };
  }
  if (toolName === 'get_exercise_history') {
    return {
      exercises: normalizeToolExercises(source.exercises),
      limit: boundedInteger(source.limit, { defaultValue: 6, min: 1, max: 20 }),
      comparisonMode: source.comparisonMode === 'same_working_weight' ? 'same_working_weight' : null,
      comparisonCount: boundedInteger(source.comparisonCount, { defaultValue: 5, min: 1, max: 20 }),
      workingWeightKg: typeof source.workingWeightKg === 'number' && Number.isFinite(source.workingWeightKg) && source.workingWeightKg >= 0
        ? source.workingWeightKg
        : null,
      since: normalizeDateOnly(source.since),
      until: normalizeDateOnly(source.until),
      today: normalizedToolDateOnly(source.today),
      recencyCutoffDays: boundedInteger(source.recencyCutoffDays, { defaultValue: 14, min: 1, max: 365 })
    };
  }
  if (toolName === 'get_next_session') {
    return {
      historyLimit: boundedInteger(source.historyLimit, { defaultValue: 8, min: 1, max: 20 }),
      today: normalizedToolDateOnly(source.today),
      recencyCutoffDays: boundedInteger(source.recencyCutoffDays, { defaultValue: 14, min: 1, max: 365 })
    };
  }
  if (toolName === 'get_readiness_snapshot') {
    return {
      recentDays: boundedInteger(source.recentDays, { defaultValue: 14, min: 1, max: 60 }),
      exclude: new Set(Array.isArray(source.exclude) ? source.exclude.map((item) => String(item)) : []),
      today: normalizedToolDateOnly(source.today)
    };
  }
  if (toolName === 'get_body_weight_snapshot') {
    return {
      recentDays: boundedInteger(source.recentDays, { defaultValue: 30, min: 1, max: 365 }),
      since: normalizeDateOnly(source.since),
      exclude: new Set(Array.isArray(source.exclude) ? source.exclude.map((item) => String(item)) : []),
      today: normalizedToolDateOnly(source.today)
    };
  }
  if (toolName === 'get_cardio_workout_history') {
    return { since: normalizeDateOnly(source.since), until: normalizeDateOnly(source.until), limit: source.limit, cursor: source.cursor ?? null,
      exclude: new Set([...(Array.isArray(source.exclude) ? source.exclude.map(String) : []), ...(Array.isArray(source._privacyExclude) ? source._privacyExclude.map(String) : [])]), today: normalizedToolDateOnly(source.until) };
  }
  if (toolName === 'get_health_history') {
    return {
      metrics: Array.isArray(source.metrics) ? source.metrics.map(String) : [],
      since: normalizeDateOnly(source.since),
      until: normalizeDateOnly(source.until),
      exclude: new Set([
        ...(Array.isArray(source.exclude) ? source.exclude.map(String) : []),
        ...(Array.isArray(source._privacyExclude) ? source._privacyExclude.map(String) : [])
      ]),
      today: source.today ? normalizedToolDateOnly(source.today) : new Date()
    };
  }
  if (toolName === 'get_records') {
    return {
      exercises: normalizeToolExercises(source.exercises),
      limit: boundedInteger(source.limit, { defaultValue: 15, min: 1, max: 50 }),
      recentSince: normalizeDateOnly(source.recentSince),
      today: normalizedToolDateOnly(source.today)
    };
  }
  if (toolName === 'get_increment_score') {
    return { historyDays: boundedInteger(source.historyDays, { defaultValue: 14, min: 1, max: 60 }) };
  }
  if (toolName === 'get_exercise_progress_summary') {
    return {
      exercises: normalizeToolExercises(source.exercises),
      since: normalizeDateOnly(source.since),
      until: normalizeDateOnly(source.until),
      programId: source.programId ? String(source.programId) : null,
      sessionProgramId: source.sessionProgramId ? String(source.sessionProgramId) : null,
      limit: boundedInteger(source.limit, { defaultValue: 12, min: 1, max: 50 }),
      today: normalizedToolDateOnly(source.today)
    };
  }
  if (toolName === 'get_program_progress') {
    return {
      programId: source.programId ? String(source.programId) : null,
      since: normalizeDateOnly(source.since),
      today: normalizedToolDateOnly(source.today),
      limitExercises: boundedInteger(source.limitExercises, { defaultValue: 10, min: 1, max: 50 })
    };
  }
  if (toolName === 'get_program_change_history') {
    return {
      programId: source.programId ? String(source.programId) : null,
      limit: boundedInteger(source.limit, { defaultValue: 20, min: 1, max: 100 })
    };
  }
  if (toolName === 'get_training_profile') {
    return {
      since: normalizeDateOnly(source.since),
      today: normalizedToolDateOnly(source.today)
    };
  }
  if (toolName === 'get_training_analysis_summary') {
    return { today: normalizedToolDateOnly(source.today), weeks: boundedInteger(source.weeks, { defaultValue: 8, min: 2, max: 12 }), limitExercises: boundedInteger(source.limitExercises, { defaultValue: 12, min: 1, max: 20 }) };
  }
  if (toolName === 'get_athlete_snapshot') {
    return {
      today: normalizedToolDateOnly(source.today),
      windowDays: boundedInteger(source.windowDays, { defaultValue: 35, min: 1, max: 365 }),
      exclude: Array.isArray(source.exclude) ? source.exclude.map((item) => String(item)) : []
    };
  }
  if (toolName === 'get_muscle_volume_trend') {
    return {
      today: normalizedToolDateOnly(source.today),
      weeks: boundedInteger(source.weeks, { defaultValue: 4, min: 1, max: 12 })
    };
  }
  if (toolName === 'get_cycle_progression_summary') {
    return {
      programId: source.programId ? String(source.programId) : null,
      limit: boundedInteger(source.limit, { defaultValue: 8, min: 1, max: 20 })
    };
  }
  if (toolName === 'get_current_coach_observations') {
    return {
      limit: boundedInteger(source.limit, { defaultValue: 5, min: 1, max: 20 }),
      includeDismissed: Boolean(source.includeDismissed),
      includeOutcomeHistory: Boolean(source.includeOutcomeHistory),
      today: normalizedToolDateOnly(source.today)
    };
  }
  if (toolName === 'compare_session_to_observations') {
    return {
      sessionId: source.sessionId ? String(source.sessionId) : null,
      observationLimit: boundedInteger(source.observationLimit, { defaultValue: 5, min: 1, max: 20 }),
      includeOutcomeHistory: source.includeOutcomeHistory === true,
      today: normalizedToolDateOnly(source.today)
    };
  }
  throw new Error(`Unknown coach read tool: ${toolName}`);
}

export function listCoachReadTools() {
  return COACH_READ_TOOL_NAMES.map((name) => ({
    name,
    ...COACH_READ_TOOL_SCHEMAS[name]
  }));
}

export function executeCoachReadTool(snapshot, toolName, input = {}) {
  const params = normalizeCoachToolInput(toolName, input);
  if (toolName === 'get_training_analysis_summary') return getTrainingAnalysisSummary(snapshot, params);
  if (toolName === 'get_session') {
    const payload = sessionDetails(snapshot, params.sessionId);
    return coachToolResult(toolName, params, { facts: { session: payload }, sourceIds: payload ? [params.sessionId] : [], missingDataFlags: payload ? [] : ['session_not_found'] });
  }
  if (toolName === 'compare_session_to_plan') {
    const payload = plannedVsActual(snapshot, params.sessionId);
    return coachToolResult(toolName, params, { facts: { comparison: payload }, sourceIds: payload ? [params.sessionId] : [], missingDataFlags: payload ? [] : ['session_not_found'] });
  }
  if (toolName === 'explain_session_context') {
    const payload = whyDidThisChange(snapshot, params.sessionId);
    return coachToolResult(toolName, params, { facts: { context: payload }, sourceIds: payload ? [params.sessionId] : [], missingDataFlags: payload ? [] : ['session_not_found'] });
  }
  if (toolName === 'list_programs') {
    const rows = programList(snapshot);
    return coachToolResult(toolName, params, { rows, sourceIds: rows.map((program) => program.programId), missingDataFlags: rows.length ? [] : ['no_programs'] });
  }
  if (toolName === 'get_program') {
    const options = params.today ? { today: params.today } : {};
    const payload = params.programId ? programDetail(snapshot, params.programId, options) : (programDetail(snapshot, null, options) ?? programSummary(snapshot));
    return coachToolResult(toolName, params, { facts: { program: payload }, sourceIds: payload?.programId ? [payload.programId] : [], missingDataFlags: payload ? [] : ['program_not_found'] });
  }
  if (toolName === 'get_training_load') {
    if (params.exclude.has('trainingLoad')) {
      return coachToolResult(toolName, {}, { missingDataFlags: ['training_load_excluded'] });
    }
    const payload = trainingLoad(snapshot, { exclude: params.exclude });
    return coachToolResult(toolName, { excluded: [...params.exclude] }, { facts: { trainingLoad: payload }, missingDataFlags: payload?.available === false ? ['no_training_load'] : [] });
  }
  if (toolName === 'get_weekly_volume') return getWeeklyVolume(snapshot, params);
  if (toolName === 'get_recent_sessions') return getRecentSessions(snapshot, params);
  if (toolName === 'get_exercise_history') return getExerciseHistory(snapshot, params);
  if (toolName === 'get_next_session') return getNextSession(snapshot, params);
  if (toolName === 'get_readiness_snapshot') return getReadinessSnapshot(snapshot, params);
  if (toolName === 'get_body_weight_snapshot') return getBodyWeightSnapshot(snapshot, params);
  if (toolName === 'get_health_history') return getHealthHistory(snapshot, params);
  if (toolName === 'get_cardio_workout_history') return getCardioWorkoutHistory(snapshot, params);
  if (toolName === 'get_records') return getRecords(snapshot, params);
  if (toolName === 'get_increment_score') return getIncrementScore(snapshot, params);
  if (toolName === 'get_exercise_progress_summary') return getExerciseProgressSummary(snapshot, params);
  if (toolName === 'get_program_progress') return getProgramProgress(snapshot, params);
  if (toolName === 'get_program_change_history') return getProgramChangeHistory(snapshot, params);
  if (toolName === 'get_training_profile') return getTrainingProfile(snapshot, params);
  if (toolName === 'get_athlete_snapshot') return getAthleteSnapshot(snapshot, params);
  if (toolName === 'get_muscle_volume_trend') return getMuscleVolumeTrend(snapshot, params);
  if (toolName === 'get_cycle_progression_summary') return getCycleProgressionSummary(snapshot, params);
  if (toolName === 'get_current_coach_observations') return getCurrentCoachObservations(snapshot, params);
  if (toolName === 'compare_session_to_observations') return compareSessionToObservations(snapshot, params);
  throw new Error(`Unknown coach read tool: ${toolName}`);
}
