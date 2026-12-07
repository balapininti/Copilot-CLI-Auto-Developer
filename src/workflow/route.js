/**
 * Which agent a request is for.
 *
 * A request can arrive without anyone having chosen an agent: typed into a
 * session, or passed in by another program. The front-door agent sorts it,
 * and this is the part of the sorting that does not need a model: the ticket
 * and incident ids that are really in the text, and the agent the wording
 * points to when it points clearly. When it does not, `agent` is null and the
 * front door decides between answering a question and asking the user.
 *
 * The ids returned here are the only ids the front door may pass on. A model
 * reading a request must never supply one itself.
 */

const TICKET = /\b[A-Z]{1,4}-\d{3,7}\b/g;
const NOT_A_TICKET = /^(ISO|CVE|RFC|UTF|SHA|TLS|SSL|HTTP|JDK|JSR|JEP|CWE|PEP|ES|MD|RSA|AES)-/;
const DEVELOP = /\b(implement|develop|build|pick up|work on|start on|fix|deliver|take)\b/i;
const INVESTIGATE = /\b(investigate|root cause|rca|find out why|what caused|look into)\b|^\s*why\b/i;
const INCIDENT = /\bINC-[A-Za-z0-9-]{4,40}\b/g;

/**
 * Checked in order; the first that matches decides.
 * @type {Array<{ agent: string, when: RegExp, needsTicket?: boolean, because: string }>}
 */
const RULES = [
  { agent: 'project-onboarder', when: /\bon-?board(ing)?\b|\bset ?up (a |the |my )?(new )?project\b/i, because: 'It asks for a project to be onboarded.' },
  { agent: 'plan-reviewer', when: /\b(review|evaluate|check)\b[^.?!]{0,40}\bplan\b/i, needsTicket: true, because: 'It asks for a plan to be reviewed.' },
  { agent: 'code-reviewer', when: /\b(code[- ]review|review)\b[^.?!]{0,60}\b(change|diff|code|pull request|pr)\b|\bcode[- ]review\b/i, needsTicket: true, because: 'It asks for a change to be reviewed.' },
  { agent: 'test-validator', when: /\b(run|re-?run|diagnose|check)\b[^.?!]{0,40}\b(tests?|test suite|build)\b|\bwhy (is|are|did)\b[^.?!]{0,40}\btests?\b[^.?!]{0,20}\bfail/i, needsTicket: true, because: 'It asks for tests to be run or diagnosed.' },
  { agent: 'incident-investigator', when: /\bINC-|exception\b|\b(fails?|failing|failed|failure|errors?|crash(es|ed|ing)?)\b|\b(incident|outage|stack ?trace|root cause|rca|splunk|dynatrace|alert|timeouts?|5\d\d errors?)\b|\b(investigate|debug|diagnose)\b|\b(problems?|issues?|bugs?|defects?|broken|not working|down|wrong|incorrect)\b[^.?!]{0,60}\b(prod|production|val|uat|qa|sit|dev|staging|region|environment)\b|\b(prod|production|val|uat|staging)\b[^.?!]{0,60}\b(problems?|issues?|bugs?|broken|not working|down|wrong|incorrect)\b|\bwhy (is|are|does|did)\b[^.?!]{0,60}\b(fail|failing|failed|slow|down|erroring|crash)/i, because: 'It describes a problem to investigate.' },
  { agent: 'auto-developer', when: /\b(implement|develop|build|pick up|work on|start on|take|fix|deliver|code)\b|\bnext (queued )?(defect|story|ticket)\b/i, needsTicket: true, because: 'It asks for a ticket to be worked on.' },
];

/**
 * @param {string} text the request, as given
 * @param {{ agents: string[] }} options the agents that exist
 */
export function routeRequest(text, options) {
  const request = String(text ?? '').replace(/\s+/g, ' ').trim();
  const incidentIds = [...new Set(request.match(INCIDENT) ?? [])];
  const ticketIds = [...new Set(request.match(TICKET) ?? [])].filter((id) => !id.startsWith('INC-') && !NOT_A_TICKET.test(id));
  const queued = /\bnext (queued )?(defect|story|ticket)\b/i.test(request);
  // Environments the text names, as said. The deployed-version skill matches them to the project's own names.
  const environments = [...new Set((request.match(/\b(prod|production|prd|val|validation|uat|qa|sit|staging|stage|dev|development)\b/gi) ?? []).map((name) => name.toLowerCase()))];
  // "Fix defect D-01234: NullPointerException in orders" is development work on a ticket, whatever its title says went wrong.
  if (ticketIds.length > 0 && DEVELOP.test(request) && !INVESTIGATE.test(request) && options.agents.includes('auto-developer')) {
    return { agent: 'auto-developer', ticketIds, incidentIds, environments, reason: 'It asks for a named ticket to be worked on.' };
  }
  for (const rule of RULES) {
    if (!rule.when.test(request) || !options.agents.includes(rule.agent)) continue;
    if (rule.needsTicket && ticketIds.length === 0 && !(rule.agent === 'auto-developer' && queued)) {
      return { agent: null, wouldBe: rule.agent, ticketIds, incidentIds, environments, reason: `${rule.because} It names no ticket, and that work needs one. Ask the user which ticket; do not supply one.` };
    }
    return { agent: rule.agent, ticketIds, incidentIds, environments, reason: rule.because };
  }
  return { agent: null, ticketIds, incidentIds, environments, reason: 'The wording does not point clearly to one agent. If it is a question about the project, answer it read-only; otherwise ask the user what they want done.' };
}
