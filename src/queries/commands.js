import { requiredOption } from './internal/tool-result.js';

import {
  exerciseHistory,
  plannedVsActual,
  sessionDetails,
  sessionInsights,
  whyDidThisChange
} from './sessions.js';

import {
  cycleSummaryList,
  cycleSummaryShow,
  getCycleProgressionSummary,
  getProgramProgress,
  goalDetail,
  goalsList,
  programChangeHistory,
  programDetail,
  programList,
  programSummary
} from './programs.js';

import {
  getHealthHistory,
  healthHistoryCommandParams,
  healthSummary,
  incrementScoreCurrent,
  incrementScoreHistory,
  trainingLoad
} from './health.js';

import {
  getExerciseProgressSummary,
  getTrainingProfile,
  records
} from './records-progress.js';

export function executeReadCommand(snapshot, normalizedCommand, options = {}) {
  if (normalizedCommand === 'session-insights') {
    const limit = Number.parseInt(options.limit ?? '10', 10);
    return {
      ok: true,
      payload: sessionInsights(snapshot, Number.isNaN(limit) ? 10 : limit)
    };
  }

  if (normalizedCommand === 'session-show') {
    const sessionId = requiredOption(options, 'id');
    if (!sessionId) {
      return { ok: false, error: '--id is required' };
    }

    const payload = sessionDetails(snapshot, sessionId);
    if (!payload) {
      return { ok: false, error: `Session not found: ${sessionId}` };
    }

    return { ok: true, payload };
  }

  if (normalizedCommand === 'exercise-history') {
    const exerciseName = requiredOption(options, 'name', 'exercise');
    if (!exerciseName) {
      return { ok: false, error: '--name is required' };
    }

    return {
      ok: true,
      payload: exerciseHistory(snapshot, exerciseName)
    };
  }

  if (normalizedCommand === 'records') {
    return { ok: true, payload: records(snapshot) };
  }

  if (normalizedCommand === 'program-list') {
    return { ok: true, payload: programList(snapshot) };
  }

  if (normalizedCommand === 'program-summary') {
    return { ok: true, payload: programSummary(snapshot) };
  }

  if (normalizedCommand === 'program-detail') {
    const programId = requiredOption(options, 'id');
    const payload = programDetail(snapshot, programId ?? null);
    if (!payload) {
      return { ok: false, error: programId ? `Program not found: ${programId}` : 'No programs found' };
    }

    return { ok: true, payload };
  }

  if (normalizedCommand === 'program-progress') {
    return {
      ok: true,
      payload: getProgramProgress(snapshot, {
        programId: requiredOption(options, 'program-id'),
        since: options.since ?? null,
        limitExercises: options.limitExercises
      })
    };
  }

  if (normalizedCommand === 'program-history') {
    const payload = programChangeHistory(snapshot, {
      programId: requiredOption(options, 'program-id'),
      limit: options.limit
    });
    if (!payload) {
      return { ok: false, error: options['program-id'] ? `Program not found: ${options['program-id']}` : 'No programs found' };
    }
    return { ok: true, payload };
  }

  if (normalizedCommand === 'exercise-progress-summary') {
    const exerciseName = requiredOption(options, 'name', 'exercise');
    return {
      ok: true,
      payload: getExerciseProgressSummary(snapshot, {
        exercises: exerciseName ? [exerciseName] : [],
        since: options.since ?? null,
        programId: requiredOption(options, 'program-id'),
        limit: options.limit
      })
    };
  }

  if (normalizedCommand === 'planned-vs-actual') {
    const sessionId = requiredOption(options, 'session-id');
    if (!sessionId) {
      return { ok: false, error: '--session-id is required' };
    }

    const payload = plannedVsActual(snapshot, sessionId);
    if (!payload) {
      return { ok: false, error: `Session not found: ${sessionId}` };
    }

    return { ok: true, payload };
  }

  if (normalizedCommand === 'why-did-this-change') {
    const sessionId = requiredOption(options, 'session-id');
    if (!sessionId) {
      return { ok: false, error: '--session-id is required' };
    }

    const payload = whyDidThisChange(snapshot, sessionId);
    if (!payload) {
      return { ok: false, error: `Session not found: ${sessionId}` };
    }

    return { ok: true, payload };
  }

  if (normalizedCommand === 'goals-list') {
    return { ok: true, payload: goalsList(snapshot) };
  }

  if (normalizedCommand === 'goals-show') {
    const planId = requiredOption(options, 'id');
    const payload = goalDetail(snapshot, planId ?? null);
    if (!payload) {
      return { ok: false, error: planId ? `Plan not found: ${planId}` : 'No strength plans found' };
    }
    return { ok: true, payload };
  }

  if (normalizedCommand === 'cycle-summary-list') {
    const programId = requiredOption(options, 'program-id');
    return { ok: true, payload: cycleSummaryList(snapshot, programId ?? null) };
  }

  if (normalizedCommand === 'cycle-summary-show') {
    const summaryId = requiredOption(options, 'id');
    if (!summaryId) {
      return { ok: false, error: '--id is required' };
    }

    const payload = cycleSummaryShow(snapshot, summaryId);
    if (!payload) {
      return { ok: false, error: `Cycle summary not found: ${summaryId}` };
    }

    return { ok: true, payload };
  }

  if (normalizedCommand === 'cycle-progression-summary') {
    return {
      ok: true,
      payload: getCycleProgressionSummary(snapshot, {
        programId: requiredOption(options, 'program-id'),
        limit: options.limit
      })
    };
  }

  if (normalizedCommand === 'health-history') {
    try {
      return { ok: true, payload: getHealthHistory(snapshot, healthHistoryCommandParams(options)) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  if (normalizedCommand === 'health-summary') {
    const days = Number.parseInt(options.days ?? '14', 10);
    return { ok: true, payload: healthSummary(snapshot, Number.isNaN(days) ? 14 : days) };
  }

  if (normalizedCommand === 'health-ai') {
    const entries = (snapshot.vitalsSummaries ?? [])
      .sort((a, b) => b.date.localeCompare(a.date));
    if (entries.length === 0) {
      return { ok: true, payload: { available: false, message: 'No AI vitals summaries found' } };
    }
    return {
      ok: true,
      payload: {
        available: true,
        latest: entries[0],
        history: entries
      }
    };
  }

  if (normalizedCommand === 'training-load') {
    return { ok: true, payload: trainingLoad(snapshot) };
  }

  if (normalizedCommand === 'training-profile') {
    return { ok: true, payload: getTrainingProfile(snapshot, { since: options.since ?? null }) };
  }

  if (normalizedCommand === 'increment-score-current') {
    return { ok: true, payload: incrementScoreCurrent(snapshot, options) };
  }

  if (normalizedCommand === 'increment-score-history') {
    return { ok: true, payload: incrementScoreHistory(snapshot, options) };
  }

  if (normalizedCommand === 'ask-history') {
    const conversations = Array.isArray(snapshot.askConversations)
      ? snapshot.askConversations
        .filter((conversation) => !conversation?.kind || conversation.kind === 'ask')
        .map((conversation) => {
          const firstUserMsg = conversation?.messages?.find?.((m) => m.role === 'user');
          return {
            id: conversation.id,
            preview: (firstUserMsg?.content ?? '').slice(0, 120),
            messageCount: conversation?.messages?.length ?? 0,
            createdAt: conversation.createdAt ?? null,
            updatedAt: conversation.updatedAt ?? conversation.createdAt ?? null
          };
        })
        .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')) || String(a.id).localeCompare(String(b.id)))
        .slice(0, Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Math.min(Number(options.limit), 100) : 20)
      : [];
    return {
      ok: true,
      payload: { conversations }
    };
  }

  if (normalizedCommand === 'ask-show') {
    const conversationId = requiredOption(options, 'id');
    if (!conversationId) {
      return { ok: false, error: '--id is required' };
    }

    const conversation = (snapshot.askConversations ?? []).find((item) => item.id === conversationId);
    if (!conversation || (conversation.kind && conversation.kind !== 'ask')) {
      return { ok: false, error: `Conversation not found: ${conversationId}` };
    }
    return { ok: true, payload: conversation };
  }

  return { ok: false, error: `Unknown read command: ${normalizedCommand}` };
}
