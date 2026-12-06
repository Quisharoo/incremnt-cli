import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const contractPath = path.join(moduleDir, 'training-language-public-terms.json');

let cachedContract = null;

function loadContractFromDisk() {
  const raw = readFileSync(contractPath, 'utf8');
  return JSON.parse(raw);
}

export function loadPublicTrainingLanguageContract() {
  if (!cachedContract) {
    cachedContract = loadContractFromDisk();
  }
  return cachedContract;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function boundaryPattern(term) {
  const escaped = escapeRegExp(term).replace(/\s+/g, '\\s+');
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'giu');
}

function normalizeRule(rule, kind) {
  if (typeof rule === 'string') {
    return { kind, term: rule, replacement: null, rationale: null };
  }
  return {
    kind,
    term: rule.term,
    replacement: rule.replacement ?? null,
    rationale: rule.rationale ?? null
  };
}

export function publicTrainingLanguageViolations(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const contract = options.contract ?? loadPublicTrainingLanguageContract();
  const rules = [
    ...(contract.bannedPublicPhrases ?? []).map((rule) => normalizeRule(rule, 'phrase')),
    ...(contract.bannedPublicWords ?? []).map((rule) => normalizeRule(rule, 'word'))
  ];

  const violations = [];
  for (const rule of rules) {
    if (!rule.term) continue;
    const pattern = boundaryPattern(rule.term);
    const matches = text.matchAll(pattern);
    for (const match of matches) {
      violations.push({
        kind: rule.kind,
        term: rule.term,
        match: match[0],
        index: match.index,
        replacement: rule.replacement,
        rationale: rule.rationale
      });
    }
  }
  return violations;
}

export function assertPublicTrainingLanguage(text, options = {}) {
  const violations = publicTrainingLanguageViolations(text, options);
  if (violations.length > 0) {
    const terms = violations.map((violation) => violation.term).join(', ');
    throw new Error(`Public training language violation: ${terms}`);
  }
  return true;
}

export function replacePublicTrainingLanguageTerms(text, options = {}) {
  if (typeof text !== 'string' || text.length === 0) return text;
  const contract = options.contract ?? loadPublicTrainingLanguageContract();
  const rules = [
    ...(contract.bannedPublicPhrases ?? []).map((rule) => normalizeRule(rule, 'phrase')),
    ...(contract.bannedPublicWords ?? []).map((rule) => normalizeRule(rule, 'word'))
  ]
    .filter((rule) => rule.term && rule.replacement)
    .sort((a, b) => b.term.length - a.term.length);

  let output = text;
  for (const rule of rules) {
    output = output.replace(boundaryPattern(rule.term), rule.replacement);
  }
  return output;
}
