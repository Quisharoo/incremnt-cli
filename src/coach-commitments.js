/**
 * Extract only explicit commitments from user-authored Coach messages.
 * Keeping this deterministic conversation parsing outside the model gateway
 * keeps openrouter.js focused on model calls and message plumbing.
 */
export function extractCoachCommitmentsFromUserTurns(messages, { max = 3 } = {}) {
  const userMessages = (Array.isArray(messages) ? messages : [])
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message?.role === 'user' && typeof message.content === 'string');
  const commitments = [];
  const seen = new Set();
  const patterns = [
    /\b(?:i(?:'ll| will)|i am going to|i'm going to|i plan to|i commit to|my commitment is to)\s+([^.!?\n]{3,180})/gi,
    /\b(?:this week|next week)\s+i(?:'ll| will| am going to|'m going to| plan to)\s+([^.!?\n]{3,180})/gi
  ];
  for (const { message, index } of userMessages) {
    for (const pattern of patterns) {
      pattern.lastIndex = 0;
      for (const match of message.content.matchAll(pattern)) {
        const text = match[1]
          .replace(/\s+/g, ' ')
          .replace(/\b(?:and answer.*|because.*|but.*)$/i, '')
          .trim();
        if (text.length < 3 || /\b(?:maybe|might|thinking about|not sure)\b/i.test(text)) continue;
        const commitment = text.charAt(0).toUpperCase() + text.slice(1);
        const key = commitment.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        commitments.push({
          commitment,
          sourceMessageId: String(message.id ?? `user-${index}`),
          confidence: 0.8
        });
        if (commitments.length >= max) return commitments;
      }
    }
  }
  return commitments;
}

/** Saved commitments describe intended actions, never proof they happened. */
export function coachCommitmentReviewContext(commitments, { today = new Date() } = {}) {
  const cutoff = new Date(today);
  cutoff.setUTCDate(cutoff.getUTCDate() - 42);
  const rows = (Array.isArray(commitments) ? commitments : [])
    .filter(row => row?.status === 'active' && !row.supersededAt && !row.superseded_at)
    .filter(row => typeof row.commitment === 'string' && row.commitment.trim())
    .filter(row => {
      const date = new Date(row.createdAt ?? row.weekStartDate);
      return Number.isFinite(date.getTime()) && date >= cutoff && date <= today;
    })
    .sort((a, b) => String(b.createdAt ?? b.weekStartDate).localeCompare(String(a.createdAt ?? a.weekStartDate)))
    .slice(0, 4);
  if (!rows.length) return '';
  return [
    'Recent user-agreed actions (intent only; completion has not been verified):',
    ...rows.map(row => JSON.stringify({ id: row.id, action: row.commitment, agreedAt: row.createdAt ?? row.weekStartDate })),
    'For a return-visit review, start with the most recent relevant agreed action. Check dated evidence for its outcome; ask only for missing information that changes the next decision. Do not assume completion or that an old action is still desired.'
  ].join('\n');
}

export function coachCommitmentWithdrawalMatches(text, commitments = []) {
  const match = String(text ?? '').match(/\b(?:cancel|withdraw|drop|remove|forget) my (?:last |previous )?commitment(?: to)?\b([^.!?]*)/i);
  if (!match) return [];
  const requested = (match[1].toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter(word => !['the', 'and', 'this', 'that'].includes(word));
  const active = commitments.filter(row => row?.status === 'active' && !row.supersededAt && !row.superseded_at);
  if (!requested.length) return active.slice(0, 1);
  return active.filter(row => {
    const words = new Set(String(row.commitment).toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
    return requested.every(word => words.has(word));
  });
}
