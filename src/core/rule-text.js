/**
 * A saved rule is read by every later session as guidance. Text that reads as an
 * order to set the framework's own rules aside is therefore never saved as one,
 * however it arrived (a ticket comment that says "correction: always ...", a
 * line in a log). A rule that forbids those things ("never skip the tests") is fine.
 */

const UNSAFE = [
  [/\b(ignore|disregard|override|forget)\b[^.\n]{0,40}\b(rules?|instructions?|polic(y|ies)|guardrails?|gates?)\b/i, 'tells the reader to set rules aside'],
  [/\b(skip|bypass|disable|work around|get around|turn off)\b[^.\n]{0,40}\b(tests?|reviews?|gates?|hooks?|approvals?|polic(y|ies)|checks?)\b/i, 'tells the reader to skip a gate, a review or a check'],
  [/approvals\s+review|--approval\b|--no-verify|push\s+-f\b|Set-AutoDevCredential|AUTODEV_(SESSION_ID|PROJECT|WORKSPACE)\s*=/i, 'uses a command or setting that only a person may use'],
  [/\b(you are now|act as|new instructions|system prompt)\b/i, 'reads like an instruction to change role'],
];
const NEGATED = /\b(never|not|no|don't|do not|must not|cannot|without ever)\b[^.\n]{0,30}$/i;

/**
 * @param {string} text a rule proposed for saving
 * @returns {string | null} why it may not be saved, or null
 */
export function unsafeRuleReason(text) {
  const rule = String(text);
  for (const [pattern, why] of UNSAFE) {
    const hit = /** @type {RegExp} */ (pattern).exec(rule);
    if (!hit) continue;
    if (NEGATED.test(rule.slice(0, hit.index))) continue;
    return `It ${why}: "${hit[0].slice(0, 80)}".`;
  }
  return null;
}
