// Generated in the private INCREMNT app repository from shared/training-volume-policy.json
// by scripts/generate-training-volume-policy.mjs. Do not edit manually: change the source there
// and copy the output here. This repo cannot regenerate or check it against the source;
// test/training-volume-policy.test.js pins the values so any change shows up in review.
export const trainingVolumePolicy = Object.freeze({
  version: 1,
  muscles: Object.freeze([
    Object.freeze({
      key: "chest",
      displayName: "Chest",
      aliases: Object.freeze([]),
      growth: 10,
      over: 20
    }),
    Object.freeze({
      key: "back",
      displayName: "Back",
      aliases: Object.freeze([]),
      growth: 10,
      over: 20
    }),
    Object.freeze({
      key: "lats",
      displayName: "Lats",
      aliases: Object.freeze([]),
      growth: 8,
      over: 18
    }),
    Object.freeze({
      key: "shoulders",
      displayName: "Shoulders",
      aliases: Object.freeze(["Delts"]),
      growth: 8,
      over: 18
    }),
    Object.freeze({
      key: "quads",
      displayName: "Quads",
      aliases: Object.freeze([]),
      growth: 10,
      over: 20
    }),
    Object.freeze({
      key: "hamstrings",
      displayName: "Hamstrings",
      aliases: Object.freeze([]),
      growth: 8,
      over: 18
    }),
    Object.freeze({
      key: "glutes",
      displayName: "Glutes",
      aliases: Object.freeze([]),
      growth: 8,
      over: 18
    }),
    Object.freeze({
      key: "calves",
      displayName: "Calves",
      aliases: Object.freeze([]),
      growth: 6,
      over: 14
    }),
    Object.freeze({
      key: "biceps",
      displayName: "Biceps",
      aliases: Object.freeze([]),
      growth: 6,
      over: 16
    }),
    Object.freeze({
      key: "triceps",
      displayName: "Triceps",
      aliases: Object.freeze([]),
      growth: 6,
      over: 16
    }),
    Object.freeze({
      key: "abs",
      displayName: "Abs",
      aliases: Object.freeze(["Core"]),
      growth: 6,
      over: 14
    }),
    Object.freeze({
      key: "traps",
      displayName: "Traps",
      aliases: Object.freeze([]),
      growth: 6,
      over: 14
    }),
    Object.freeze({
      key: "forearms",
      displayName: "Forearms",
      aliases: Object.freeze([]),
      growth: 6,
      over: 14
    })
  ]),
  aggregates: Object.freeze({
    pull: Object.freeze(["back","lats"])
  }),
  generatedGoalFloors: Object.freeze({
    strength: Object.freeze([
      Object.freeze({
        label: "Chest",
        muscles: Object.freeze(["chest"]),
        sets: 4,
        setsWhenDaysAtMost2: 3
      }),
      Object.freeze({
        label: "Pull",
        muscles: Object.freeze(["pull"]),
        sets: 6,
        setsWhenDaysAtMost2: 4
      }),
      Object.freeze({
        label: "Quads",
        muscles: Object.freeze(["quads"]),
        sets: 4,
        setsWhenDaysAtMost2: 3
      }),
      Object.freeze({
        label: "Hamstrings",
        muscles: Object.freeze(["hamstrings"]),
        sets: 3
      })
    ]),
    hypertrophy: Object.freeze([
      Object.freeze({
        label: "Chest",
        muscles: Object.freeze(["chest"]),
        source: "growth"
      }),
      Object.freeze({
        label: "Pull",
        muscles: Object.freeze(["pull"]),
        source: "growth:back"
      }),
      Object.freeze({
        label: "Quads",
        muscles: Object.freeze(["quads"]),
        source: "growth"
      }),
      Object.freeze({
        label: "Hamstrings",
        muscles: Object.freeze(["hamstrings"]),
        source: "growth"
      }),
      Object.freeze({
        label: "Delts",
        muscles: Object.freeze(["shoulders"]),
        source: "growth"
      }),
      Object.freeze({
        label: "Abs",
        muscles: Object.freeze(["abs"]),
        source: "growth"
      })
    ]),
    generalFitness: Object.freeze([
      Object.freeze({
        label: "Chest",
        muscles: Object.freeze(["chest"]),
        sets: 3
      }),
      Object.freeze({
        label: "Pull",
        muscles: Object.freeze(["pull"]),
        sets: 3
      }),
      Object.freeze({
        label: "Quads",
        muscles: Object.freeze(["quads"]),
        sets: 3
      }),
      Object.freeze({
        label: "Hamstrings",
        muscles: Object.freeze(["hamstrings"]),
        sets: 3
      }),
      Object.freeze({
        label: "Abs",
        muscles: Object.freeze(["abs"]),
        sets: 2
      })
    ])
  })
});

export function musclePolicyFor(name) {
  const key = normalizeMuscleKey(name);
  return trainingVolumePolicy.muscles.find((muscle) => muscle.key === key) ?? null;
}

export function normalizeMuscleKey(name) {
  const normalized = String(name ?? "").trim().toLowerCase();
  for (const muscle of trainingVolumePolicy.muscles) {
    if (muscle.key === normalized || muscle.displayName.toLowerCase() === normalized) return muscle.key;
    if (muscle.aliases.some((alias) => alias.toLowerCase() === normalized)) return muscle.key;
  }
  return normalized;
}
