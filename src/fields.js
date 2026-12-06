// Top-level allowlist projection for read command payloads.
// Helps agents cap context window cost on wide responses.
//
// Behaviour:
//   - `fields` is a comma-separated list of top-level keys.
//   - When the payload is an object, only listed keys are retained.
//   - When the payload is an array of objects, each element is projected.
//   - Unknown keys are ignored (no error). Empty result is still returned.
//   - Whitespace around keys is trimmed.
//   - Non-objects (strings, numbers) pass through unchanged.

export function parseFieldsSpec(spec) {
  if (typeof spec !== 'string') return null;
  const keys = spec
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return keys.length > 0 ? keys : null;
}

function pickKeys(obj, keys) {
  if (obj === null || typeof obj !== 'object') return obj;
  const out = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      out[key] = obj[key];
    }
  }
  return out;
}

export function projectFields(payload, spec) {
  const keys = Array.isArray(spec) ? spec : parseFieldsSpec(spec);
  if (!keys) return payload;

  if (Array.isArray(payload)) {
    return payload.map((item) => pickKeys(item, keys));
  }

  return pickKeys(payload, keys);
}
