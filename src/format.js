import chalk from 'chalk';
import { stripVTControlCharacters } from 'node:util';
import { agentCommandSchema, commandSchema, writeCommandSchema } from './contract.js';

const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// --- Shared helpers ---

function parseDate(dateString) {
  // A workout day has no UTC offset. Only timestamps should follow the viewer's time zone.
  const day = typeof dateString === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateString);
  const date = new Date(day ? dateString + 'T00:00:00' : dateString);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatShortDate(dateString) {
  const date = parseDate(dateString);
  return date ? `${date.getDate()} ${shortMonths[date.getMonth()]}` : dateString;
}

function formatDayAndDate(dateString) {
  const date = parseDate(dateString);
  return date
    ? `${shortDays[date.getDay()]} ${date.getDate()} ${shortMonths[date.getMonth()]}`
    : dateString;
}

function header(text) {
  return chalk.bold(` ${text}`);
}

function dimDot() {
  return chalk.dim(' \u00b7 ');
}

function formatWeight(weight) {
  return chalk.bold.cyan(`${Number(weight).toFixed(1)} kg`);
}

function formatDuration(seconds) {
  return `${Math.round(seconds / 60)} min`;
}

function keyValue(key, value, keyWidth = 12) {
  return ` ${chalk.dim(key.padEnd(keyWidth))} ${chalk.bold(value)}`;
}

// --- Formatters ---

function formatRecords(payload) {
  if (!Array.isArray(payload) || payload.length === 0) {
    return 'No records found.';
  }

  const maxNameLength = Math.max(...payload.map((record) => record.exerciseName.length));
  const lines = [header('PERSONAL RECORDS'), ''];

  for (const record of payload) {
    const name = record.exerciseName.padEnd(maxNameLength);
    const date = formatShortDate(record.sessionDate);
    const isBodyweight = Number(record.weight) === 0;

    if (isBodyweight) {
      const reps = `${record.reps} reps`.padStart(12);
      lines.push(` ${name}  ${chalk.bold.cyan(reps)}  ${chalk.dim('BW')}${dimDot()}${chalk.dim(date)}`);
    } else {
      const weight = `${Number(record.weight).toFixed(1)} kg`.padStart(12);
      lines.push(` ${name}  ${chalk.bold.cyan(weight)}  ${chalk.dim('e1RM')}${dimDot()}${chalk.dim(date)}`);
    }
  }

  return lines.join('\n');
}

function formatSessionInsights(payload) {
  if (!Array.isArray(payload) || payload.length === 0) {
    return 'No sessions found.';
  }

  const lines = [header('RECENT SESSIONS'), ''];
  const maxDateLength = Math.max(...payload.map((session) => formatDayAndDate(session.sessionDate).length));

  for (const session of payload) {
    const date = formatDayAndDate(session.sessionDate).padEnd(maxDateLength);
    const dayName = session.dayName ?? 'Workout';
    const exercises = `${session.exerciseCount ?? '?'} exercises`;
    const duration = session.durationSeconds ? formatDuration(session.durationSeconds) : '';
    const suffix = duration
      ? `${dimDot()}${chalk.dim(exercises)}${dimDot()}${chalk.dim(duration)}`
      : `${dimDot()}${chalk.dim(exercises)}`;

    lines.push(` ${chalk.bold(date)}  ${dayName}${suffix}`);
  }

  return lines.join('\n');
}

function formatSessionShow(payload) {
  if (!payload) {
    return 'Session not found.';
  }

  const date = formatDayAndDate(payload.sessionDate);
  const lines = [` ${chalk.bold('SESSION')}${dimDot()}${date}`, ''];

  if (payload.programName) {
    lines.push(keyValue('Program', payload.programName));
  }

  if (payload.dayName) {
    const dayDetail = payload.programDayIndex != null
      ? `${payload.dayName} (Day ${payload.programDayIndex + 1})`
      : payload.dayName;
    lines.push(keyValue('Day', dayDetail));
  }

  if (payload.historicalContext?.programWeekNumber) {
    lines.push(keyValue('Week', String(payload.historicalContext.programWeekNumber)));
  }

  if (payload.totalVolume) {
    lines.push(keyValue('Volume', `${Number(payload.totalVolume).toLocaleString()} kg`));
  }

  if (payload.durationSeconds) {
    lines.push(keyValue('Duration', formatDuration(payload.durationSeconds)));
  }

  if (payload.effortScore != null) {
    lines.push(keyValue('Effort', String(payload.effortScore)));
  }

  if (payload.averageHeartRate != null || payload.maxHeartRate != null) {
    const parts = [];
    if (payload.averageHeartRate != null) {
      parts.push(`${payload.averageHeartRate} avg`);
    }

    if (payload.maxHeartRate != null) {
      parts.push(`${payload.maxHeartRate} max`);
    }

    lines.push(keyValue('HR', parts.join(chalk.dim(' \u00b7 '))));
  }

  if (payload.activeCalories != null) {
    lines.push(keyValue('Calories', `${payload.activeCalories} kcal`));
  }

  if (payload.aiCoachNotes) {
    lines.push('');
    lines.push(` ${chalk.bold('AI Summary')}`);
    for (const line of payload.aiCoachNotes.split('\n')) {
      lines.push(`   ${line}`);
    }
  }

  return lines.join('\n');
}

function formatExerciseHistory(payload) {
  if (!Array.isArray(payload) || payload.length === 0) {
    return 'No history found.';
  }

  const exerciseName = payload[0]?.exerciseName ?? 'Exercise';
  const lines = [` ${chalk.bold(exerciseName.toUpperCase())}${dimDot()}History`, ''];
  const maxDateLength = Math.max(...payload.map((entry) => formatShortDate(entry.sessionDate).length));

  for (const entry of payload) {
    const date = formatShortDate(entry.sessionDate).padEnd(maxDateLength);
    const weight = entry.weight > 0 ? `${formatWeight(entry.weight)} \u00d7 ${entry.reps}` : `${chalk.bold.cyan(`${entry.reps} reps`)}`;
    const rir = entry.rir != null ? `   ${chalk.dim(`RIR ${entry.rir}`)}` : '';
    lines.push(` ${chalk.dim(date)}   ${weight}${rir}`);
  }

  return lines.join('\n');
}

function formatProgramSummary(payload) {
  if (!payload) {
    return 'No active program.';
  }

  const lines = [header('CURRENT PROGRAM'), ''];

  lines.push(keyValue('Name', payload.programName));
  lines.push(keyValue('Week', String(payload.currentWeek)));

  if (payload.currentDayTitle) {
    const nextDay = payload.currentDayIndex != null
      ? `${payload.currentDayTitle} (Day ${payload.currentDayIndex + 1})`
      : payload.currentDayTitle;
    lines.push(keyValue('Next', nextDay));
  }

  if (payload.scheduleMode === 'rotation') {
    lines.push(keyValue('Schedule', 'Any day (in order)'));
  } else if (payload.trainingWeekdays?.length > 0) {
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const schedule = payload.trainingWeekdays.map((d) => dayNames[d] ?? d).join(', ');
    lines.push(keyValue('Schedule', schedule));
  }

  lines.push(keyValue('Cycles', `${payload.completedCyclesCount} completed`));

  if (payload.recoveryOutcome) {
    lines.push(keyValue('Recovery', payload.recoveryOutcome.compactScheduleLine));
    lines.push(keyValue('Targets', payload.recoveryOutcome.compactTargetLine));
    lines.push(keyValue('Resume', payload.recoveryOutcome.compactNextStepLine));
  }

  return lines.join('\n');
}

function formatProgramList(payload) {
  if (!Array.isArray(payload) || payload.length === 0) {
    return 'No programs found.';
  }

  const lines = [header('PROGRAMS'), ''];

  for (const program of payload) {
    const dot = program.isActive ? chalk.green('\u25cf') : chalk.dim('\u25cb');
    const name = program.isActive ? chalk.bold(program.programName) : program.programName;
    const week = `Week ${program.currentWeek}`;
    const day = program.currentDayTitle ? `Day ${program.currentDayIndex + 1} (${program.currentDayTitle})` : `Day ${program.currentDayIndex + 1}`;
    lines.push(` ${dot} ${name}    ${chalk.dim(`${week}${' \u00b7 '}${day}`)}`);
  }

  return lines.join('\n');
}

function formatGoalsShow(payload) {
  if (!payload) {
    return 'Goal plan not found.';
  }

  const lines = [` ${chalk.bold('GOAL PLAN')}${dimDot()}${payload.status ?? 'unknown'}`, ''];

  lines.push(keyValue('Plan', payload.planId));
  if (payload.programId) {
    lines.push(keyValue('Program', payload.programId));
  }
  lines.push(keyValue('Level', String(payload.strengthLevel ?? 'unknown')));
  lines.push(keyValue('Duration', `${payload.durationWeeks ?? '?'} weeks`));

  if (payload.startDate) {
    lines.push(keyValue('Start', formatShortDate(payload.startDate)));
  }

  if (payload.finishDate) {
    lines.push(keyValue('Finish', formatShortDate(payload.finishDate)));
  }

  lines.push('');
  lines.push(` ${chalk.bold('Lift goals')}`);

  for (const goal of payload.liftGoals ?? []) {
    const progress = goal.progressPercent != null ? ` ${chalk.dim(`(${goal.progressPercent}%)`)}` : '';
    const current = goal.currentBestE1RM != null ? `${goal.currentBestE1RM} kg` : 'n/a';
    const target = goal.targetE1RM != null ? `${goal.targetE1RM} kg` : 'n/a';
    const weight = goal.currentBestWeight != null ? `${goal.currentBestWeight} kg` : 'n/a';
    const reps = goal.currentBestReps != null ? `${goal.currentBestReps} reps` : 'n/a';
    const estimated = `best ${weight} x ${reps} → ${current}`;
    lines.push(`   ${chalk.bold(goal.exerciseName)}${progress}`);
    lines.push(`     ${chalk.dim(estimated)}${dimDot()}${chalk.dim(`target ${target}`)}`);
    if (goal.goalAdjustmentAction) {
      const action = goal.goalAdjustmentAction === 'skipMissedWorkouts' ? 'skip' : 'pause';
      const orig = goal.originalTargetE1RM != null ? `${goal.originalTargetE1RM} kg → ${goal.targetE1RM} kg` : '';
      lines.push(`     ${chalk.yellow(`adjusted (${action})`)}${orig ? dimDot() + chalk.dim(orig) : ''}`);
    }
  }

  if ((payload.liftGoals ?? []).length === 0) {
    lines.push(`   ${chalk.dim('No lift goals found.')}`);
  }

  return lines.join('\n');
}

function formatTrainingLoad(payload) {
  if (!payload?.available) {
    return 'No training load data found.';
  }

  const lines = [` ${chalk.bold('TRAINING LOAD')}${dimDot()}${payload.status}`, ''];

  lines.push(keyValue('History span', `${payload.coverageDays} days, including gaps`));
  lines.push(keyValue('Baseline', payload.baselineEstablished ? 'established' : 'building'));
  lines.push(keyValue('7-day avg', String(payload.last7Days?.avgPerDay ?? 0)));
  lines.push(keyValue('28-day avg', String(payload.last28Days?.avgPerDay ?? 0)));

  if (payload.readiness) {
    lines.push(keyValue('Readiness', `ATL ${payload.readiness.atl} / CTL ${payload.readiness.ctl} / TSB ${payload.readiness.tsb}`));
  }

  lines.push('');
  lines.push(` ${payload.statusDescription ?? ''}`.trimEnd());

  if (payload.byType && Object.keys(payload.byType).length > 0) {
    lines.push('');
    lines.push(` ${chalk.bold('By type')}`);
    for (const [type, stats] of Object.entries(payload.byType)) {
      lines.push(`   ${type.padEnd(12)} ${chalk.dim(`${stats.count} workouts, ${Math.round(stats.totalEffort)} load, ${stats.totalDurationMins} min`)}`);
    }
  }

  if (payload.recentWorkouts?.length > 0) {
    lines.push('');
    lines.push(` ${chalk.bold('Recent workouts')}`);
    for (const workout of payload.recentWorkouts.slice(0, 6)) {
      const duration = workout.durationMins != null ? ` ${workout.durationMins} min` : '';
      const hr = workout.avgHR != null ? ` ${workout.avgHR} bpm` : '';
      lines.push(`   ${formatShortDate(workout.date).padEnd(8)} ${chalk.bold(workout.type)}${dimDot()}${chalk.dim(`effort ${workout.estimatedEffort ?? '?'}`)}${duration}${hr}`);
    }
  }

  return lines.join('\n');
}

function formatHealthSummary(payload) {
  if (!payload?.available) {
    return 'No health data found.';
  }

  const lines = [` ${chalk.bold('HEALTH SUMMARY')}${dimDot()}last ${payload.days ?? 14} days`, ''];

  if (payload.restingHR?.avg != null) {
    lines.push(keyValue('Resting HR', `${payload.restingHR.avg} bpm`));
  }

  if (payload.hrv?.avg != null) {
    lines.push(keyValue('HRV', `${payload.hrv.avg} ms`));
  }

  if (payload.vo2Max?.latest?.value != null) {
    lines.push(keyValue('VO2 max', `${payload.vo2Max.latest.value}`));
  }

  if (payload.sleep?.avgHours != null) {
    lines.push(keyValue('Sleep', `${payload.sleep.avgHours} h`));
  }

  if (payload.bodyWeight?.latest?.value != null) {
    const source = payload.bodyWeight.latest.source === 'profile'
      ? 'profile'
      : payload.bodyWeight.latest.stale && payload.bodyWeight.latest.date
        ? `stale reading ${payload.bodyWeight.latest.date}`
        : null;
    const suffix = source ? ` (${source})` : '';
    lines.push(keyValue('Body weight', `${payload.bodyWeight.latest.value} kg${suffix}`));
  }

  if (payload.respiratoryRate?.avg != null) {
    lines.push(keyValue('Resp. rate', `${payload.respiratoryRate.avg}`));
  }

  if (payload.bodyTemperature?.avg != null) {
    lines.push(keyValue('Temp', `${payload.bodyTemperature.avg}`));
  }

  if (payload.trainingLoad?.available) {
    lines.push('');
    lines.push(` ${chalk.bold('Training load')}`);
    lines.push(`   ${chalk.dim(payload.trainingLoad.statusDescription ?? 'No status available.')}`);
  }

  return lines.join('\n');
}

function formatProgramDetail(payload) {
  if (!payload) {
    return 'Program not found.';
  }

  const dot = payload.isActive ? chalk.green('\u25cf') : chalk.dim('\u25cb');
  const lines = [` ${dot} ${chalk.bold(payload.programName)}${dimDot()}${chalk.dim(`Week ${payload.currentWeek}`)}`, ''];

  if (payload.scheduleMode === 'rotation') {
    lines.push(keyValue('Schedule', 'Any day (in order)'));
    lines.push('');
  } else if (payload.trainingWeekdays?.length > 0) {
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const schedule = payload.trainingWeekdays.map((d) => dayNames[d] ?? d).join(', ');
    lines.push(keyValue('Schedule', schedule));
    lines.push('');
  }

  for (const day of payload.days ?? []) {
    lines.push(` ${chalk.bold(`Day ${day.dayIndex + 1}`)}${dimDot()}${chalk.bold(day.title ?? 'Untitled')}`);

    if (day.exercises.length === 0) {
      lines.push(`   ${chalk.dim('No exercises')}`);
    }

    for (const exercise of day.exercises) {
      const setCount = exercise.sets.length;
      const weights = [...new Set(exercise.sets.map((s) => s.weight).filter((w) => w != null))];
      const reps = [...new Set(exercise.sets.map((s) => s.reps).filter((r) => r != null))];

      let setStr = `${setCount} sets`;
      if (reps.length === 1) {
        setStr = `${setCount}\u00d7${reps[0]}`;
      } else if (reps.length > 1) {
        setStr = `${setCount}\u00d7${reps.join('/')}`;
      }

      const weightStr = weights.length === 1
        ? `@ ${weights[0]} kg`
        : weights.length > 1
          ? `@ ${Math.min(...weights)}-${Math.max(...weights)} kg`
          : '';

      const muscle = exercise.muscleGroup ? chalk.dim(` (${exercise.muscleGroup})`) : '';
      lines.push(`   ${exercise.name}${muscle}${dimDot()}${chalk.dim([setStr, weightStr].filter(Boolean).join(' '))}`);
    }

    lines.push('');
  }

  if (lines.at(-1) === '') lines.pop();
  return lines.join('\n');
}

function formatProgramHistory(payload) {
  if (!payload) {
    return 'Program history not found.';
  }
  const changes = payload.changes ?? [];
  if (changes.length === 0) {
    return `No program history found for ${payload.programName ?? 'this program'}.`;
  }

  const lines = [` ${chalk.bold('PROGRAM HISTORY')}${dimDot()}${payload.programName ?? payload.programId}`, ''];
  for (const change of changes) {
    const date = formatShortDate(change.createdAt);
    const source = change.source ? chalk.dim(change.source) : '';
    const status = change.status && change.status !== 'applied' ? chalk.dim(change.status) : '';
    const suffix = [source, status, change.id ? chalk.dim(change.id) : ''].filter(Boolean).join(dimDot());
    lines.push(` ${chalk.bold(date)}  ${change.summary ?? change.kind ?? 'Program changed'}${suffix ? dimDot() + suffix : ''}`);

    const affected = [
      ...(change.affectedExercises ?? []).slice(0, 3),
      ...(change.affectedFields ?? []).slice(0, 3)
    ];
    if (affected.length > 0) {
      lines.push(`   ${chalk.dim(affected.join(', '))}`);
    }
    if (change.rationale) {
      lines.push(`   ${chalk.dim(change.rationale)}`);
    }
  }

  return lines.join('\n');
}

function formatPlannedVsActual(payload) {
  if (!payload) {
    return 'No comparison data found.';
  }

  const date = formatShortDate(payload.sessionDate);
  const dayTitle = payload.dayTitle ?? 'Workout';
  const lines = [` ${chalk.bold('PLANNED vs ACTUAL')}${dimDot()}${dayTitle} (${date})`, ''];

  for (const exercise of payload.exercises ?? []) {
    lines.push(` ${chalk.bold(exercise.exerciseName)}`);

    if (exercise.plannedSets.length > 0) {
      const weights = [...new Set(exercise.plannedSets.map((s) => s.weight))];
      const reps = [...new Set(exercise.plannedSets.map((s) => s.reps))];
      const setCount = exercise.plannedSets.length;
      const weightStr = weights.length === 1 ? `${weights[0]} kg` : `${Math.min(...weights)}-${Math.max(...weights)} kg`;
      const repStr = reps.length === 1 ? `${setCount}\u00d7${reps[0]}` : `${setCount}\u00d7${reps.join('/')}`;
      const rirStr = exercise.plannedRir != null ? `  ${chalk.dim(`RIR ${exercise.plannedRir}`)}` : '';
      lines.push(`   ${chalk.dim('Planned')}  ${repStr} @ ${weightStr}${rirStr}`);
    }

    if (exercise.actualSets.length > 0) {
      const repsList = exercise.actualSets.map((s) => s.reps).join(', ');
      const weights = [...new Set(exercise.actualSets.map((s) => s.weight))];
      const weightStr = weights.length === 1 ? `${weights[0]} kg` : `${Math.min(...weights)}-${Math.max(...weights)} kg`;
      const rirStr = exercise.actualRir != null ? `  ${chalk.dim(`RIR ${exercise.actualRir}`)}` : '';
      lines.push(`   ${chalk.dim('Actual')}   ${repsList} @ ${weightStr}${rirStr}`);
    }

    lines.push('');
  }

  if (payload.comparison) {
    const comparison = payload.comparison;
    const sourceLabel = comparison.planSource === 'programDay'
      ? 'program day'
      : comparison.planSource === 'prescriptionSnapshot'
        ? 'prescription'
        : comparison.planSource ?? 'unknown';
    const ratio = comparison.rollup?.setCompletionRatio;
    const percent = Number.isFinite(ratio) ? ` (${Math.round(ratio * 100)}%)` : '';
    lines.push(` ${chalk.bold('Plan summary')}${dimDot()}${chalk.dim(sourceLabel)}`);
    lines.push(`   ${chalk.dim('Working sets')} ${comparison.rollup.actualWorkingSets}/${comparison.rollup.plannedWorkingSets}${percent}`);

    const skipped = comparison.rollup?.skipped ?? [];
    const added = comparison.rollup?.added ?? [];
    const partial = (comparison.exercises ?? [])
      .filter((exercise) => exercise.status === 'partial')
      .map((exercise) => `${exercise.displayName} (${exercise.actual.workingSets}/${exercise.planned.workingSets})`);

    if (skipped.length > 0) {
      lines.push(`   ${chalk.dim('Skipped')} ${skipped.join(', ')}`);
    }
    if (added.length > 0) {
      lines.push(`   ${chalk.dim('Added')} ${added.join(', ')}`);
    }
    if (partial.length > 0) {
      lines.push(`   ${chalk.dim('Partial')} ${partial.join(', ')}`);
    }
    lines.push('');
  } else if (payload.planSource === 'none') {
    lines.push(` ${chalk.dim('No planned workout found for this session.')}`);
    lines.push('');
  }

  // Remove trailing blank line
  if (lines.at(-1) === '') {
    lines.pop();
  }

  return lines.join('\n');
}

function formatWhyDidThisChange(payload) {
  if (!payload) {
    return 'No session context found.';
  }

  const date = formatShortDate(payload.sessionDate);
  const lines = [` ${chalk.bold('SESSION CONTEXT')}${dimDot()}${date}`, ''];

  if (payload.programWeekNumber != null) {
    lines.push(keyValue('Week', String(payload.programWeekNumber)));
  }

  if (payload.sessionIntent) {
    lines.push(keyValue('Intent', payload.sessionIntent));
  }

  if (payload.programProgressionType) {
    lines.push(keyValue('Progression', payload.programProgressionType));
  }

  if (payload.effortScore != null) {
    lines.push(keyValue('Effort', String(payload.effortScore)));
  }

  if (payload.averageHeartRate != null || payload.maxHeartRate != null) {
    const parts = [];
    if (payload.averageHeartRate != null) {
      parts.push(`${payload.averageHeartRate} avg`);
    }

    if (payload.maxHeartRate != null) {
      parts.push(`${payload.maxHeartRate} max`);
    }

    lines.push(keyValue('HR', parts.join(chalk.dim(' \u00b7 '))));
  }

  if (payload.latestAdaptationSummary) {
    lines.push(keyValue('Adaptation', payload.latestAdaptationSummary));
  }

  const recommendations = payload.recommendations ?? {};
  const recEntries = Object.entries(recommendations);

  if (recEntries.length > 0) {
    lines.push('');
    lines.push(` ${chalk.bold('Recommendations')}`);

    for (const [exerciseName, rec] of recEntries) {
      const description = rec.kind === 'increaseWeight'
        ? `Increase weight by ${rec.amount} ${rec.unit ?? 'kg'}`
        : rec.kind === 'maintainWeight'
          ? 'Maintain current weight'
          : rec.kind ?? 'Adjust';
      lines.push(`   ${exerciseName.padEnd(20)} ${chalk.dim(description)}`);
    }
  }

  return lines.join('\n');
}

function formatProposalCreated(payload) {
  if (!payload) return 'No proposal data.';
  const lines = [
    header('PROPOSAL CREATED'),
    '',
    keyValue('ID', payload.id),
    keyValue('Status', payload.status),
    keyValue('Program', payload.proposal?.name ?? 'Untitled'),
    keyValue('Days', String(payload.proposal?.days?.length ?? 0))
  ];
  return lines.join('\n');
}

function formatProgramCreated(payload) {
  if (!payload) return 'No program data.';
  const lines = [
    header('PROGRAM QUEUED'),
    '',
    keyValue('ID', payload.id),
    keyValue('External change', payload.externalChangeId ?? payload.externalChange?.id ?? '?'),
    keyValue('Status', payload.status ?? 'pending'),
    keyValue('Program', payload.name ?? 'Untitled'),
    keyValue('Days/week', String(payload.daysPerWeek ?? '?')),
    keyValue('Days', String(payload.days ?? payload.dayCount ?? '?')),
    '',
    chalk.dim(' Queued for iOS import. Run `incremnt external changes` to check applied/skipped/failed status.')
  ];
  return lines.join('\n');
}

function formatProposalsList(payload) {
  if (!Array.isArray(payload) || payload.length === 0) {
    return 'No proposals found.';
  }

  const statusBadge = (status) => {
    if (status === 'pending') return chalk.yellow(status);
    if (status === 'accepted') return chalk.green(status);
    if (status === 'dismissed') return chalk.dim(status);
    return status;
  };

  const lines = [header('PROGRAM PROPOSALS'), ''];

  for (const p of payload) {
    const name = p.proposal?.name ?? 'Untitled';
    const days = p.proposal?.days?.length ?? 0;
    const date = formatShortDate(p.createdAt);
    lines.push(` ${statusBadge(p.status)}  ${chalk.bold(name)}${dimDot()}${chalk.dim(`${days} days`)}${dimDot()}${chalk.dim(date)}${dimDot()}${chalk.dim(p.id)}`);
  }

  return lines.join('\n');
}

function formatCycleSummaryList(payload) {
  if (!Array.isArray(payload) || payload.length === 0) {
    return 'No cycle summaries found.';
  }

  const lines = [header('CYCLE SUMMARIES'), ''];

  for (const summary of payload) {
    const date = formatShortDate(summary.completedDate);
    const sets = `${summary.totalSetsCompleted}/${summary.totalSetsPlanned} sets`;
    const progressions = summary.progressionCount > 0 ? `${summary.progressionCount} progressions` : '';
    const ai = summary.hasAISummary ? chalk.green('AI') : '';
    const parts = [chalk.dim(sets), progressions ? chalk.dim(progressions) : '', ai].filter(Boolean);

    lines.push(` ${chalk.bold(date)}  ${summary.programName}${dimDot()}${parts.join(dimDot())}`);
  }

  return lines.join('\n');
}

function formatCycleSummaryShow(payload) {
  if (!payload) {
    return 'Cycle summary not found.';
  }

  const date = formatDayAndDate(payload.completedDate);
  const lines = [` ${chalk.bold('CYCLE SUMMARY')}${dimDot()}${date}`, ''];

  lines.push(keyValue('Program', payload.programName));
  lines.push(keyValue('Sets', `${payload.totalSetsCompleted}/${payload.totalSetsPlanned}`));

  if (payload.progressionUpdates.length > 0) {
    lines.push('');
    lines.push(` ${chalk.bold('Progressions')}`);

    for (const update of payload.progressionUpdates) {
      const icon = update.kind === 'deload' ? chalk.yellow('\u2193') : chalk.green('\u2191');
      lines.push(`   ${icon} ${update.exerciseName.padEnd(24)} ${chalk.dim(update.change)}`);
    }
  }

  if (payload.aiSummary) {
    lines.push('');
    lines.push(` ${chalk.bold('AI Summary')}`);
    for (const line of payload.aiSummary.split('\n')) {
      lines.push(`   ${line}`);
    }
  }

  return lines.join('\n');
}

function formatAskHistory(payload) {
  const conversations = payload?.conversations;
  if (!Array.isArray(conversations) || conversations.length === 0) {
    return 'No conversations found.';
  }

  const lines = [header('COACH CONVERSATIONS'), ''];

  for (const c of conversations) {
    const date = formatShortDate(c.createdAt);
    const preview = c.preview || chalk.dim('(no preview)');
    const msgs = `${c.messageCount} msg${c.messageCount !== 1 ? 's' : ''}`;
    lines.push(` ${chalk.bold(date)}  ${preview}${dimDot()}${chalk.dim(msgs)}${dimDot()}${chalk.dim(c.id)}`);
  }

  return lines.join('\n');
}

function formatAskShow(payload) {
  if (!payload || !Array.isArray(payload.messages)) {
    return 'Conversation not found.';
  }

  const date = formatShortDate(payload.createdAt);
  const lines = [` ${chalk.bold('CONVERSATION')}${dimDot()}${date}`, ''];

  for (const msg of payload.messages) {
    const label = msg.role === 'user' ? chalk.cyan('You') : chalk.green('Coach');
    lines.push(` ${label}`);
    for (const line of (msg.content ?? '').split('\n')) {
      lines.push(`   ${line}`);
    }
    lines.push('');
  }

  if (lines.at(-1) === '') lines.pop();
  return lines.join('\n');
}

function formatProposalDismissed(payload) {
  if (!payload) return 'Proposal not found.';
  return ` Proposal ${chalk.bold(payload.id)} dismissed.`;
}

function formatIncrementScoreHistory(payload) {
  const snapshots = payload?.snapshots;
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    return 'No Increment Score snapshots found.';
  }

  const latest = snapshots[0];
  const latestScore = latest.dataTier === 'noTrainingSignal' || latest.score == null
    ? 'Paused'
    : String(latest.score);
  const lines = [
    ` ${chalk.bold('INCREMENT SCORE')}${dimDot()}${chalk.bold(latestScore)}${dimDot()}${chalk.dim(latest.dataTier ?? '')}`,
    ''
  ];

  if (payload.pagination?.truncated) {
    lines.push(` Showing ${payload.pagination.returned} of ${payload.pagination.total} snapshots. Increase --limit to read more.`, '');
  }

  if (latest.components && typeof latest.components === 'object') {
    lines.push(` ${chalk.bold('Components')}`);
    for (const [name, value] of Object.entries(latest.components)) {
      const num = typeof value === 'number' ? value : value?.score;
      if (num != null) lines.push(`   ${name.padEnd(12)} ${chalk.dim(String(num))}`);
    }
    lines.push('');
  }

  const drivers = (label, list) => {
    if (!Array.isArray(list) || list.length === 0) return;
    lines.push(` ${chalk.bold(label)}`);
    for (const d of list.slice(0, 3)) {
      const text = d?.label ?? d?.id ?? d?.driver ?? JSON.stringify(d);
      lines.push(`   ${text}`);
    }
    lines.push('');
  };
  drivers('Top positive drivers', latest.topPositiveDrivers);
  drivers('Top negative drivers', latest.topNegativeDrivers);

  if (snapshots.length > 1) {
    lines.push(` ${chalk.bold('Recent history')}`);
    // Snapshots are ordered newest-first. Step through pairs and flag the
    // point where the formulaVersion changed so callers don't compare scores
    // that mean different things (e.g. v1 → v2 makes Execution a real lever
    // for the first time).
    const trimmed = snapshots.slice(0, 14);
    for (let i = 0; i < trimmed.length; i += 1) {
      const s = trimmed[i];
      const date = formatShortDate(s.snapshotAt);
      const score = s.dataTier === 'noTrainingSignal' || s.score == null ? 'Paused' : String(s.score);
      lines.push(`   ${date.padEnd(10)} ${chalk.bold(score.padStart(6))} ${chalk.dim(s.dataTier ?? '')}`);
      const next = trimmed[i + 1];
      if (next && s.formulaVersion && next.formulaVersion && s.formulaVersion !== next.formulaVersion) {
        lines.push(`   ${chalk.dim(`-- formula changed: ${next.formulaVersion} → ${s.formulaVersion} (older scores are not directly comparable) --`)}`);
      }
    }
  }

  return lines.join('\n');
}

function formatIncrementScoreCurrent(payload) {
  if (!payload?.available) {
    return 'No Increment Score snapshots found.';
  }

  const lines = [
    ` ${chalk.bold('INCREMENT SCORE')}${dimDot()}${chalk.bold(payload.paused || payload.score == null ? 'Paused' : String(payload.score))}${dimDot()}${chalk.dim(payload.dataTier ?? '')}`,
    ''
  ];

  if (payload.snapshotAt) lines.push(` Snapshot ${chalk.dim(formatShortDate(payload.snapshotAt))}`);
  if (payload.formulaVersion) lines.push(` Formula  ${chalk.dim(payload.formulaVersion)}`);
  if (payload.dayOverDayDelta != null) {
    const sign = payload.dayOverDayDelta > 0 ? '+' : '';
    lines.push(` Delta    ${chalk.dim(`${sign}${payload.dayOverDayDelta}`)}`);
  }
  if (lines.at(-1) !== '') lines.push('');

  if (payload.components && typeof payload.components === 'object' && Object.keys(payload.components).length > 0) {
    lines.push(` ${chalk.bold('Components')}`);
    for (const [name, value] of Object.entries(payload.components)) {
      lines.push(`   ${name.padEnd(12)} ${chalk.dim(String(value))}`);
    }
    lines.push('');
  }

  const drivers = (label, list) => {
    if (!Array.isArray(list) || list.length === 0) return;
    lines.push(` ${chalk.bold(label)}`);
    for (const text of list.slice(0, 3)) lines.push(`   ${text}`);
    lines.push('');
  };
  drivers('Top positive drivers', payload.topPositiveDrivers);
  drivers('Top negative drivers', payload.topNegativeDrivers);

  if (Array.isArray(payload.dataQualityNotes) && payload.dataQualityNotes.length > 0) {
    lines.push(` ${chalk.bold('Data quality')}`);
    for (const note of payload.dataQualityNotes) lines.push(`   ${note}`);
  }

  while (lines.at(-1) === '') lines.pop();
  return lines.join('\n');
}

function formatIncrementScoreUpload(payload) {
  const inserted = payload?.inserted ?? payload?.count ?? 0;
  return ` Uploaded ${chalk.bold(String(inserted))} Increment Score snapshot${inserted === 1 ? '' : 's'}.`;
}

function formatCoachObservationsCurrent(payload) {
  const observations = payload?.observations;
  if (!Array.isArray(observations) || observations.length === 0) {
    return 'No current coach observations found.';
  }

  const lines = [header('COACH OBSERVATIONS'), ''];
  for (const observation of observations) {
    const status = observation.status ? `${dimDot()}${chalk.dim(observation.status)}` : '';
    const confidenceValue = Number(observation.confidence);
    const confidence = Number.isFinite(confidenceValue)
      ? `${dimDot()}${chalk.dim(`confidence ${confidenceValue.toFixed(2)}`)}`
      : '';
    lines.push(` ${chalk.bold(observation.title ?? observation.kind ?? 'Observation')}${status}${confidence}`);
    if (observation.summary) lines.push(`   ${observation.summary}`);
    if (observation.actionText) lines.push(`   ${chalk.dim('Action')} ${observation.actionText}`);
    if (observation.outcomeStatus) {
      const outcomeMeta = observation.outcomeObservedAt ? ` (${observation.outcomeObservedAt})` : '';
      const outcomeNotes = observation.outcomeNotes ? ` ${observation.outcomeNotes}` : '';
      lines.push(`   ${chalk.dim('Outcome')} ${observation.outcomeStatus}${outcomeMeta}${outcomeNotes}`);
    }
    if (observation.userFeedbackStatus) {
      const feedbackMeta = observation.userFeedbackAt ? ` (${observation.userFeedbackAt})` : '';
      lines.push(`   ${chalk.dim('Feedback')} ${observation.userFeedbackStatus}${feedbackMeta}`);
    }
    if (observation.id) lines.push(`   ${chalk.dim(observation.id)}`);
    lines.push('');
  }

  while (lines.at(-1) === '') lines.pop();
  return lines.join('\n');
}

function formatCoachObservationMutation(payload) {
  const observation = payload?.observation;
  if (!observation) return 'Coach observation not found.';
  return ` Coach observation ${chalk.bold(observation.id)} is ${chalk.bold(observation.status)}.`;
}

function formatCoachObservationOutcomeMutation(payload) {
  const observation = payload?.observation;
  if (!observation) return 'Coach observation not found.';
  return ` Coach observation ${chalk.bold(observation.id)} outcome is ${chalk.bold(observation.outcomeStatus ?? 'unknown')}.`;
}

function formatCoachObservationFeedbackMutation(payload) {
  const observation = payload?.observation;
  if (!observation) return 'Coach observation not found.';
  return ` Coach observation ${chalk.bold(observation.id)} feedback is ${chalk.bold(observation.userFeedbackStatus ?? 'unknown')}.`;
}

// --- Main export ---

export function formatHelp(opts = {}) {
  if (opts.commandEntry) {
    const entry = opts.commandEntry;
    const options = [...entry.options];
    if (entry.supportsFields) options.push({ name: 'fields', description: 'Comma-separated response fields' });
    if (entry.supportsPageAll) options.push({ name: 'page-all', description: 'Stream returned records as NDJSON' });
    options.push({ name: 'json', description: 'Print JSON' }, { name: 'input', description: 'Read a local snapshot file' });
    return [`Usage: incremnt ${entry.command} [options]`, '', entry.description, '', ...options.map(option =>
      `  --${option.name}${option.type && option.type !== 'boolean' ? ' <value>' : ''}  ${option.description ?? ''}`
    )].join('\n');
  }
  const cmd = (name, desc) => `   ${chalk.bold(name.padEnd(38))} ${chalk.dim(desc)}`;
  const authBadge = opts.isAuthenticated
    ? chalk.green('\u25cf Authenticated')
    : chalk.yellow("\u25cf Authentication required - run 'incremnt login'");

  const lines = [
    '',
    header('INCREMNT') + dimDot() + chalk.dim('strength tracking CLI'),
    ` ${authBadge}`,
    '',
    header('USAGE'),
    `   incremnt <command> [options]`,
    '',
    header('COMMANDS'),
    ...commandSchema.filter((c) => !c.hidden).map((c) => cmd(c.usage ?? c.command, c.description)),
    '',
    header('WRITE COMMANDS'),
    ...writeCommandSchema.map((c) => cmd(c.usage ?? c.command, c.description)),
    '',
    header('AUTH'),
    cmd('login', 'Sign in (opens browser)'),
    cmd('login --no-browser', 'Sign in over SSH/Termius/headless'),
    cmd('login --base-url <url>', 'Sign in to a specific server'),
    cmd('login --base-url <url> --token <t>', 'Sign in with token'),
    cmd('login --snapshot <file>', 'Use local snapshot'),
    cmd('login --session-file <file>', 'Import session file'),
    cmd('logout', 'Clear session'),
    '',
    header('AGENT TOKENS'),
    ...agentCommandSchema.map((c) => cmd(c.usage ?? c.command, c.description)),
    '',
    header('OTHER'),
    cmd('browse', 'Interactive Ink browser'),
    cmd('tui', 'Alias for browse'),
    cmd('status', 'Connection & auth info'),
    cmd('contract', 'API contract info'),
    cmd('--json', 'Force JSON output'),
    cmd('--help', 'Show this help'),
    '',
    header('ALIASES'),
    `   ${chalk.dim('insights')} ${chalk.dim('→')} sessions list${dimDot()}${chalk.dim('prs')} ${chalk.dim('→')} records`,
    `   ${chalk.dim('history')} ${chalk.dim('→')} exercises history${dimDot()}${chalk.dim('program')} ${chalk.dim('→')} programs current`,
    ''
  ];

  return lines.join('\n');
}

function formatHealthHistory(payload) {
  const lines = [header('HEALTH HISTORY'), `${payload.params.since} through ${payload.params.until}`, ''];
  for (const [metric, coverage] of Object.entries(payload.facts.coverage ?? {})) {
    lines.push(coverage.status === 'excluded'
      ? `${metric}: excluded`
      : `${metric}: ${coverage.observedDays}/${coverage.requestedDays} days; latest ${coverage.latestDate ?? 'none'}; fetched ${coverage.fetchedAt ?? 'unknown'}`);
  }
  lines.push('', payload.facts.coverageNote);
  for (const row of payload.rows ?? []) {
    lines.push(`${row.date}: ${Object.entries(row.metrics).map(([name, sample]) => `${name} ${sample.value} ${sample.unit}`).join(', ')}`);
  }
  return lines.join('\n');
}

function terminalSafePayload(value) {
  if (typeof value === 'string') {
    // Strip external terminal commands before adding our own display styling.
    // eslint-disable-next-line no-control-regex
    return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  }
  if (Array.isArray(value)) return value.map(terminalSafePayload);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [terminalSafePayload(key), terminalSafePayload(item)]));
  }
  return value;
}

export function formatPretty(command, payload) {
  const formatter = {
    records: formatRecords,
    'session-insights': formatSessionInsights,
    'session-show': formatSessionShow,
    'exercise-history': formatExerciseHistory,
    'program-summary': formatProgramSummary,
    'program-list': formatProgramList,
    'program-detail': formatProgramDetail,
    'program-history': formatProgramHistory,
    'goals-show': formatGoalsShow,
    'planned-vs-actual': formatPlannedVsActual,
    'why-did-this-change': formatWhyDidThisChange,
    'training-load': formatTrainingLoad,
    'health-summary': formatHealthSummary,
    'health-history': formatHealthHistory,
    'cycle-summary-list': formatCycleSummaryList,
    'cycle-summary-show': formatCycleSummaryShow,
    'ask-history': formatAskHistory,
    'ask-show': formatAskShow,
    'programs-create': formatProgramCreated,
    'programs-propose': formatProposalCreated,
    'programs-proposals': formatProposalsList,
    'proposal-dismiss': formatProposalDismissed,
    'increment-score-current': formatIncrementScoreCurrent,
    'increment-score-history': formatIncrementScoreHistory,
    'increment-score-upload': formatIncrementScoreUpload,
    'coach-observations-current': formatCoachObservationsCurrent,
    'coach-observations-seen': formatCoachObservationMutation,
    'coach-observations-dismiss': formatCoachObservationMutation,
    'coach-observations-outcome': formatCoachObservationOutcomeMutation,
    'coach-observations-feedback': formatCoachObservationFeedbackMutation
  }[command];

  return formatter ? formatter(terminalSafePayload(payload)) : null;
}
