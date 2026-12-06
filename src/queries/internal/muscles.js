// Shared muscle labels for effective-set coverage and volume queries.
export function normalizeMuscleLabel(raw) {
  const text = String(raw ?? '').trim().toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ');
  if (text === '') return { key: 'unattributed', label: 'Unattributed' };
  const synonyms = {
    delts: 'shoulders', delt: 'shoulders', shoulder: 'shoulders',
    quad: 'quads', quadriceps: 'quads',
    ham: 'hamstrings', hams: 'hamstrings', hamstring: 'hamstrings',
    glute: 'glutes', calf: 'calves', tricep: 'triceps', bicep: 'biceps',
    lat: 'lats', ab: 'abs', abdominals: 'abs', core: 'abs'
  };
  const key = synonyms[text] ?? text;
  const label = key.charAt(0).toUpperCase() + key.slice(1);
  return { key, label };
}
