// Per-option input validation. Defends against agent-hallucinated values
// (path traversals, embedded query params in IDs, control characters).
//
// Formats:
//   'id'   — ^[A-Za-z0-9_-]+$  (no ?, &, #, %, /, whitespace, control chars)
//   'path' — no .. segments, no NUL, no control chars, no URL schemes
//   'url'  — must parse as http(s) URL
//   'enum' — must be one of opt.enum
//   'text' — reject ASCII <0x20 except \t \n; length cap (default 4 KB)
//   undefined → 'text'

import fs from 'node:fs/promises';

const ID_RE = /^[A-Za-z0-9_-]+$/;
// Any RFC-3986-style scheme: letter followed by letters/digits/+/-/. then ://.
// Matches http://, https://, file://, ftp://, FILE://, custom://, etc.
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/;
// eslint-disable-next-line no-control-regex
const ANY_CONTROL_RE = /[\x00-\x1F]/;
const DEFAULT_TEXT_CAP = 4096;
const FIELDS_OPTION = {
  name: 'fields',
  type: 'string',
  format: 'text',
  maxLength: 1024
};

export class ValidationError extends Error {
  constructor(message, { option, format, code = 'INVALID_OPTION' } = {}) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
    this.option = option;
    this.format = format;
  }
}

const MAX_JSON_FILE_BYTES = 50 * 1024 * 1024;

// JSON input errors never quote the input. CLI output is often read by agents,
// and a mistyped path can point at a credential file.
export function parseJsonText(raw, label) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new ValidationError(`${label} is not valid JSON.`, { code: 'INVALID_JSON' });
  }
}

export async function readJsonFile(filePath, label) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new ValidationError(`${label} must be a regular file.`, { code: 'INVALID_PAYLOAD' });
  if (stat.size > MAX_JSON_FILE_BYTES) throw new ValidationError(`${label} is larger than 50 MB.`, { code: 'INVALID_PAYLOAD' });
  return parseJsonText(await fs.readFile(filePath, 'utf8'), label);
}

// Confirms a file holds the expected payload before anything is uploaded.
export function requireJsonObject(value, label, { required = [], arrays = [] } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError(`${label} must contain a JSON object.`, { code: 'INVALID_PAYLOAD' });
  }
  const missing = required.filter((key) => !Object.hasOwn(value, key));
  if (missing.length) {
    throw new ValidationError(`${label} is missing required field${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}.`, { code: 'INVALID_PAYLOAD' });
  }
  const notArrays = arrays.filter((key) => !Array.isArray(value[key]));
  if (notArrays.length) {
    throw new ValidationError(`${label} must contain ${notArrays.join(', ')} as ${notArrays.length > 1 ? 'arrays' : 'an array'}.`, { code: 'INVALID_PAYLOAD' });
  }
  return value;
}

export function validateOption(opt, rawValue) {
  if (rawValue === undefined) return rawValue;

  const format = opt.format ?? (opt.type === 'number' ? 'number' : 'text');

  if (opt.type === 'boolean') {
    if (rawValue === true || rawValue === false) return rawValue;
    if (typeof rawValue === 'string') {
      const normalized = rawValue.trim().toLowerCase();
      if (['true', '1', 'yes'].includes(normalized)) return true;
      if (['false', '0', 'no'].includes(normalized)) return false;
    }
    throw new ValidationError(`--${opt.name} must be a boolean flag`, { option: opt.name, format: 'boolean' });
  }

  if (rawValue === null) {
    throw new ValidationError(`--${opt.name} must not be null`, { option: opt.name, format, code: 'MISSING_OPTION' });
  }

  if (opt.type === 'number' || format === 'number') {
    if (typeof rawValue !== 'string' && typeof rawValue !== 'number') {
      throw new ValidationError(`--${opt.name} must be a number (got ${JSON.stringify(rawValue)})`, { option: opt.name, format });
    }
    if (typeof rawValue === 'string' && rawValue.trim() === '') {
      throw new ValidationError(`--${opt.name} must be a number (got ${JSON.stringify(rawValue)})`, { option: opt.name, format });
    }
    const num = typeof rawValue === 'number' ? rawValue : Number(rawValue);
    if (!Number.isFinite(num)) {
      throw new ValidationError(`--${opt.name} must be a number (got ${JSON.stringify(rawValue)})`, { option: opt.name, format });
    }
    return num;
  }

  if (typeof rawValue !== 'string') {
    throw new ValidationError(`--${opt.name} must be a string`, { option: opt.name, format });
  }

  if (format === 'id') {
    if (!ID_RE.test(rawValue)) {
      throw new ValidationError(
        `--${opt.name} contains disallowed characters (allowed: letters, digits, '-', '_')`,
        { option: opt.name, format }
      );
    }
    return rawValue;
  }

  if (format === 'path') {
    if (ANY_CONTROL_RE.test(rawValue)) {
      throw new ValidationError(`--${opt.name} contains control characters`, { option: opt.name, format });
    }
    if (URL_SCHEME_RE.test(rawValue)) {
      throw new ValidationError(`--${opt.name} must be a filesystem path, not a URL`, { option: opt.name, format });
    }
    const segments = rawValue.split(/[\\/]/);
    if (segments.some((seg) => seg === '..')) {
      throw new ValidationError(`--${opt.name} must not contain '..' path segments`, { option: opt.name, format });
    }
    return rawValue;
  }

  if (format === 'url') {
    if (ANY_CONTROL_RE.test(rawValue)) {
      throw new ValidationError(`--${opt.name} contains control characters`, { option: opt.name, format });
    }
    let parsed;
    try {
      parsed = new URL(rawValue);
    } catch {
      throw new ValidationError(`--${opt.name} is not a valid URL`, { option: opt.name, format });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ValidationError(`--${opt.name} must be http(s)`, { option: opt.name, format });
    }
    return rawValue;
  }

  if (format === 'enum') {
    const allowed = opt.enum ?? [];
    if (!allowed.includes(rawValue)) {
      throw new ValidationError(
        `--${opt.name} must be one of: ${allowed.join(', ')}`,
        { option: opt.name, format }
      );
    }
    return rawValue;
  }

  // 'text' (default)
  if (CONTROL_RE.test(rawValue)) {
    throw new ValidationError(`--${opt.name} contains control characters`, { option: opt.name, format });
  }
  const cap = opt.maxLength ?? DEFAULT_TEXT_CAP;
  if (rawValue.length > cap) {
    throw new ValidationError(`--${opt.name} exceeds max length (${cap})`, { option: opt.name, format });
  }
  return rawValue;
}

export function validateOptions(commandEntry, options) {
  if (!commandEntry?.options) return options;
  const out = { ...options };
  for (const opt of commandEntry.options) {
    if (out[opt.name] === undefined) continue;
    if (out[opt.name] === true && opt.type !== 'boolean') {
      const format = opt.format ?? (opt.type === 'number' ? 'number' : 'text');
      throw new ValidationError(`--${opt.name} requires a value`, { option: opt.name, format, code: 'MISSING_OPTION' });
    }
    out[opt.name] = validateOption(opt, out[opt.name]);
  }
  if (commandEntry.supportsFields && out.fields !== undefined) {
    if (out.fields === true) {
      throw new ValidationError('--fields requires a value', { option: 'fields', format: 'text', code: 'MISSING_OPTION' });
    }
    out.fields = validateOption(FIELDS_OPTION, out.fields);
    const keys = out.fields
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (keys.length === 0) {
      throw new ValidationError('--fields requires at least one field name', { option: 'fields', format: 'text' });
    }
  }
  return out;
}
