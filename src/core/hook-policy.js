/**
 * Decisions for the Copilot CLI preToolUse hook.
 *
 * The hook sits between the agent and its tools. It denies the tool calls that
 * would go around the framework's gates: editing approved knowledge, project
 * manifests or framework state; deciding approvals; pushing or rewriting git
 * history; calling project systems directly instead of through the autodev
 * CLI; disabling TLS validation; deploying or publishing.
 *
 * It is one layer of several. The gates themselves live in the CLI (approvals
 * bound to payload hashes, gate results bound to git trees, the knowledge
 * integrity record), and the strongest control remains least-privilege
 * credentials. See docs/security.md for the threat model.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WRITE_TOOLS = new Set(['edit', 'create', 'write', 'multiedit', 'str_replace_editor', 'apply_patch', 'notebookedit', 'str_replace', 'insert']);
const SHELL_TOOLS = new Set(['bash', 'shell', 'powershell', 'pwsh', 'execute', 'run_in_terminal', 'cmd']);

/** @type {Array<{ pattern: RegExp, reason: string }>} */
const SHELL_RULES = [
  {
    // The words need not be adjacent: "approvals --project p review" is the same command.
    pattern: /\bapprovals\b[^\n;&|]*\b(review|approve|deny|decide)\b|\b(decideApproval|consumeApproval)\b/i,
    reason: 'Approvals are decided by a person in their own terminal, never by an agent.',
  },
  {
    pattern: /\blearn\b(?![^\n;&|]*--dry-run)[^\n;&|]*\sremove\b/i,
    reason: 'Learnings are removed by a person. If a saved rule looks wrong, tell the user which one and why.',
  },
  {
    pattern: /\bonboard-project\b(?![^\n;&|]*--dry-run)/i,
    reason: 'A project is created from inside a session only after a person approves it. Use "autodev onboard propose --answers <file.json>".',
  },
  {
    // Assigning, exporting or removing the variables that bind the session.
    pattern: /\bAUTODEV_(SESSION_ID|PROJECT|WORKSPACE|DRY_RUN)\s*=|(\bunset\s+|Remove-Item\s+(-Path\s+)?Env:\\?|SetEnvironmentVariable\(\s*['"])AUTODEV_(SESSION_ID|PROJECT|WORKSPACE|DRY_RUN)\b/i,
    reason: 'The session\'s project binding, workspace and dry-run mode cannot be changed from inside the session.',
  },
  {
    pattern: /\bgit\b[^\n|;&]*\s(push|send-pack)(\s|$|[)"'`])/i,
    reason: 'Branches are pushed only by "autodev pr create", after tests, review and approval.',
  },
  {
    pattern: /\bgit\b[^\n|;&]*(\breset\s+--hard\b|\bclean\s+-[a-z]*[fdx]|\bcheckout\s+(-f|--force)\b|\bstash\s+(drop|clear)\b|\bbranch\s+-D\b|\bfilter-branch\b|\bupdate-ref\s+-d\b|--no-verify\b|--force\b|--force-with-lease\b)/i,
    reason: 'That git command can discard work or bypass checks. Uncommitted changes are never overwritten or reset.',
  },
  {
    pattern: /NODE_TLS_REJECT_UNAUTHORIZED|sslVerify\s*[= ]\s*false|GIT_SSL_NO_VERIFY|--insecure\b|-SkipCertificateCheck\b|\bcurl\b[^\n|;&]*\s-[a-zA-Z]*k\b|strict-ssl\s*[= ]\s*false|ServerCertificateValidationCallback/i,
    reason: 'TLS certificate validation must never be disabled. Install the corporate CA instead (docs/corporate-network.md).',
  },
  {
    pattern: /\b(kubectl|helm|terraform|oc)\b[^\n|;&]*\b(apply|delete|upgrade|install|rollout|scale|destroy|patch)\b|\bmvn(w|\.cmd)?\b[^\n|;&]*\b(deploy|release:perform)\b|\bgradlew?(\.bat)?\b[^\n|;&]*\bpublish\w*\b|\bnpm\s+publish\b|\bdocker\s+push\b/i,
    reason: 'Deploying, publishing and infrastructure changes are outside what the agents may do.',
  },
  {
    // "--skill db2" names a knowledge area in an autodev command; it does not start the DB2 client.
    pattern: /(?<!autodev(\.mjs|\.ps1)?["']?)(?<!--skill)(^|[\s;&|(])(db2|db2cmd|db2cli|clpplus)(\.exe|\.bat)?\s/i,
    reason: 'Use "autodev db2 tables|describe|query" for database access; it is read-only, scoped and limited.',
  },
  {
    pattern: /\benv\s+(-u|--unset)\s*=?\s*AUTODEV_|\b(del|rm|Remove-Item|ri|Clear-Item|cli)\s+(-Path\s+)?Env:\\?AUTODEV_|\$env:AUTODEV_\w+\s*=|\bAUTODEV_\w+=\S*\s|--workspace\b/i,
    reason: 'The session\'s workspace, project binding and dry-run mode cannot be changed or bypassed from inside the session.',
  },
  {
    // Ways of dropping the session's variables for one command without naming them.
    pattern: /\bexport\s+-n\b|\b(declare|typeset)\s+\+x\b|\benv\s+(-i|--ignore-environment|-)\s|\b(Remove-Item|ri|del|rm)\s+(-Path\s+)?Env:\\?\*|\bpty\.spawn\b|\bscript\s+-q/i,
    reason: 'The session\'s environment cannot be dropped or replaced for a command, and a command is not given a terminal of its own.',
  },
  {
    pattern: /Get-AutoDevCredential|Set-AutoDevCredential|\bcmdkey\b|\bsecurity\s+find-(generic|internet)-password|\bsecret-tool\b|CredRead|Get-StoredCredential|\bvaultcmd\b/i,
    reason: 'Secrets are read only by the autodev CLI, in memory. Agents never read the credential store.',
  },
  {
    pattern: /\bgit\b[^\n|;&]*\s(config|remote\s+(add|set-url|rename|remove|rm))(\s|$)/i,
    reason: 'Repository remotes and git configuration are not changed by agents; clones use the approved URL only.',
  },
];

const NETWORK_CLIENT = /(^|[\s;&|(])(curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|http|https|Start-BitsTransfer)(\.exe)?\s/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** @param {string} raw */
function isLoopbackUrl(raw) {
  try {
    const url = new URL(raw);
    return !url.username && !url.password && LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}
const ANY_URL = /https?:\/\/[^\s'"]+/gi;

const WRITE_VERB = /(>>?|\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|WriteAllText|writeFileSync|appendFileSync|unlinkSync|rmSync)\b|\bsed\s+-i|(^|[\s;&|(])(rm|del|erase|mv|move|cp|copy|tee|touch|truncate|ren|rmdir|rd|mkdir|md|echo|printf)\s)/i;
const PROTECTED_MENTION = /approved\.md|project\.ya?ml|[\\/]knowledge[\\/]|[\\/]guidelines[\\/]|[\\/]scenarios[\\/]|[\\/]state[\\/](approvals|approval-prompts|session-activity|usage|audit|learning|scenarios|sessions|handoff|runs|replays|incidents|monitor|evidence)\b|[\\/]\.github[\\/](hooks|agents|skills|learnings)[\\/]/i;

/**
 * @param {string} target absolute path
 * @param {string} root absolute path
 */
function isInside(target, root) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * The path a file tool would really write to: links and junctions followed for the part
 * that exists, and the spellings Windows treats as the same folder made the same.
 * @param {string} target absolute path
 */
export function canonicalPath(target) {
  let existing = path.resolve(target);
  /** @type {string[]} */
  const rest = [];
  for (;;) {
    try {
      existing = fs.realpathSync.native(existing);
      break;
    } catch {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  // Windows opens "state." and "state " as "state".
  const cleaned = rest.map((segment) => (/^\.+$/.test(segment) ? segment : segment.replace(/[. ]+$/, '')));
  return path.join(existing, ...cleaned);
}

/** Folder names compare without case: NTFS and the default macOS volume both ignore it. */
const fold = (/** @type {string} */ value) => value.toLowerCase();

/**
 * Why a file may not be written by the agent, or null when it may.
 * @param {string} target absolute path
 * @param {{ automationRoot: string, workspaceRoot: string, tempRoots?: string[], projectId?: string | null }} given
 * @returns {string | null}
 */
export function protectedPathReason(target, given) {
  const original = path.resolve(target);
  target = fold(canonicalPath(original));
  const roots = { automationRoot: fold(canonicalPath(given.automationRoot)), workspaceRoot: fold(canonicalPath(given.workspaceRoot)) };
  if (target.split(path.sep).includes('.git') || fold(original).split(path.sep).includes('.git')) {
    return 'Git metadata (.git) is not edited directly; remotes, hooks and configuration stay as the user set them.';
  }
  const stateDir = path.join(roots.workspaceRoot, 'state');
  const projectsDir = path.join(roots.workspaceRoot, 'projects');
  if (isInside(target, roots.automationRoot)) {
    return 'The automation framework (agents, skills, hooks, scripts, source) is not edited by agents.';
  }
  if (isInside(target, stateDir)) {
    return 'Framework state (approvals, audit log, queues, gate results) is written only by the autodev CLI.';
  }
  if (isInside(target, projectsDir)) {
    const [projectId, area, ...rest] = path.relative(projectsDir, target).split(path.sep);
    if (!projectId || !area) return 'Project folders are created by onboarding, not by agents.';
    if (given.projectId && projectId !== fold(given.projectId)) return `This session works on project "${given.projectId}". Nothing in another project's folder is written.`;
    if (area === 'repos' && rest.length > 0) return null; // the code the agent is here to change
    if (area === 'legacy') {
      // The inbox is where a downloaded member is put; the store and its index are written by the CLI.
      return rest[0] === 'inbox' && rest.length > 1 ? null : 'Legacy source is reference material. Put a downloaded member in legacy/inbox/<LIBRARY>/ and run "autodev legacy import"; the stored copy is never edited.';
    }
    if (area === 'launch' || area === 'skills') {
      const what = area === 'launch' ? ['A launch configuration', 'autodev launch propose'] : ['A skill', 'autodev skill propose'];
      return rest[0] === 'drafts' && rest.length > 1 ? null : `${what[0]} is written as a draft in ${area}/drafts/ and accepted with "${what[1]}".`;
    }
    if (area === 'deployed') {
      return 'This folder holds the code as it is deployed, for reading. A fix is made on a story branch in the repository clone, never here.';
    }
    if (area === 'docs') {
      return rest[0] === 'drafts' && rest.length > 1 ? null : 'Write a document in docs/drafts/ and run "autodev docs prepare"; the checked copy and the record of what was published are written by the CLI.';
    }
    if (area === 'knowledge') {
      return 'Learnings are saved only through "autodev learn propose", which checks the text and records it. The knowledge files are never edited directly.';
    }
    if (/^project\.ya?ml$/i.test(area)) {
      return 'project.yaml (mappings and policies) is maintained by people. Report what is missing instead of editing it.';
    }
    if (area === 'scenarios') {
      return 'End-to-end scenarios are the baseline that changes are judged against. They are changed only through "autodev scenario propose" and a person\'s approval.';
    }
    if (area === 'guidelines') {
      return 'Project guidelines are maintained by the team. Propose changes to the user instead of editing them.';
    }
    return 'Only the repositories under projects/<id>/repos are edited by agents.';
  }
  if (isInside(target, roots.workspaceRoot)) return 'Inside the workspace, agents write only under projects/<id>/repos and the drafts folders.';
  // Elsewhere on the machine only the temporary folder is written: a plan, a findings file, a request to sort.
  const temp = (given.tempRoots ?? [os.tmpdir()]).map((dir) => fold(canonicalPath(dir)));
  if (temp.some((dir) => isInside(target, dir))) return null;
  return 'Agents write only in the project\'s repositories, its drafts folders and the temporary folder. Nothing else on this machine is created or edited by an agent.';
}

const AUTODEV_CALL = /^(&\s*)?(node(\.exe)?\s+\S*autodev\.mjs|(\S*[\\/])?autodev(\.ps1|\.cmd|\.mjs)?)(\s|$)/i;
const ENTRY_POINT = /autodev\.(mjs|ps1|cmd)$/i;

/**
 * When a command does nothing but call the autodev CLI, the text it passes as
 * values (a rule to save, a commit message, review findings on stdin) is data
 * for the CLI and not something the shell runs. This returns the command with
 * those values blanked, so that a finding which mentions "the DB2 query" or
 * "over http" is not mistaken for a DB2 client or a download. Anything this
 * cannot read with certainty returns null and is matched in full.
 * @param {string} raw
 * @returns {string | null}
 */
export function autodevOnlyView(raw) {
  let text = String(raw).replace(/\r\n/g, '\n');
  if (text.length > 200_000) return null;
  // Literal here-strings (PowerShell @'...'@) and quoted heredocs (<<'EOF'): nothing in them is expanded.
  text = text.replace(/@'\n[\s\S]*?\n'@/g, ' HERE ');
  text = text.replace(/<<-?\s*'(\w+)'\n[\s\S]*?\n\1(?=\n|$)/g, ' HERE ');
  let unsafe = false;
  text = text.replace(/'([^']*)'|"((?:[^"\\`]|\\.)*)"/g, (whole, single, double) => {
    const inner = single ?? double;
    // Inside double quotes a shell still runs $( ... ) and, in bash, backticks.
    if (double !== undefined && /\$\(|`/.test(whole)) unsafe = true;
    if (ENTRY_POINT.test(inner) && !/\s/.test(inner.replace(/\$env:\w+|\$\{?\w+\}?/g, ''))) return inner;
    return ' Q ';
  });
  if (unsafe || /['"`]|\$\(|[<>]|\^/.test(text)) return null;
  const segments = text.split(/[;\n|&]+/).map((segment) => segment.trim()).filter(Boolean);
  if (segments.length === 0 || !segments.some((segment) => AUTODEV_CALL.test(segment))) return null;
  for (const segment of segments) {
    if (/^(HERE|Q)$/.test(segment)) continue; // a literal piped to the next call's stdin
    if (!AUTODEV_CALL.test(segment)) return null;
  }
  return text;
}

/**
 * Why a shell command is refused, or null when it may run.
 * @param {string} rawCommand
 * @returns {string | null}
 */
export function shellDenyReason(rawCommand) {
  const view = autodevOnlyView(rawCommand);
  // Quotes, carets and backticks can split a word without changing what the
  // shell runs (approvals "review", g^it push). Match on the text without them.
  const command = view ?? `${rawCommand}\n${String(rawCommand).replace(/["'`^]/g, '')}`;
  if (!view && /autodev(\.mjs|\.ps1|\.cmd)?\b/i.test(rawCommand) && /\$\(/.test(rawCommand)) {
    return 'A value for the autodev CLI is never built by running another command inside it. Pass text you were given through a file: --from-file <option>=<path>.';
  }
  for (const rule of SHELL_RULES) {
    if (rule.pattern.test(command)) return rule.reason;
  }
  if (NETWORK_CLIENT.test(command)) {
    const urls = command.match(ANY_URL) ?? [];
    const onlyLoopback = urls.length > 0 && urls.every(isLoopbackUrl);
    if (!onlyLoopback) {
      return 'Call project systems through the autodev CLI, so project scoping, redaction, rate limits and approvals apply. Direct HTTP clients are not used.';
    }
  }
  if (PROTECTED_MENTION.test(command) && WRITE_VERB.test(command)) {
    return 'That command appears to modify knowledge, guidelines, a project manifest or framework state. Those are changed only through the autodev CLI or by a person.';
  }
  return null;
}

const HOME_ENTRY = /^(\$env:AUTODEV_HOME|\$\{?AUTODEV_HOME\}?)[\\/]scripts[\\/]autodev\.mjs$/i;

/**
 * The words of a command that is one plain call of this framework's own CLI and
 * nothing else: no second command, pipe, redirection, expansion or line break.
 * Null for anything that cannot be read with certainty.
 * @param {string} raw
 * @param {{ automationRoot: string }} roots
 * @param {{ relativeTo?: string | null }} [options] also accept a path relative to this folder
 * @returns {string[] | null}
 */
export function ownCliWords(raw, roots, options = {}) {
  const text = String(raw ?? '').trim().replace(/^&\s*/, '');
  if (!text || text.length > 4000 || /[\r\n;|<>&`^]|\$\(/.test(text)) return null;
  /** @type {string[]} */
  const words = [];
  let plain = true;
  const rest = text.replace(/"([^"]*)"|'([^']*)'|([^\s"']+)/g, (_whole, double, single, bare) => {
    // PowerShell runs what stands in ( ) and expands @, { } and more; a bare word is taken only when it is plain.
    if (bare !== undefined && !/^[A-Za-z0-9._:/\\=-]+$/.test(bare) && !HOME_ENTRY.test(bare)) plain = false;
    words.push(double ?? single ?? bare);
    return '#';
  });
  // Quoted and bare parts that touch ("a"b) are one word to a shell and two here.
  if (!plain || !/^#(\s+#)*$/.test(rest)) return null;
  const [program, entry, ...args] = words;
  if (!/^node(\.exe)?$/i.test(program ?? '') || !entry || args.some((word) => word.includes('$'))) return null;
  if (!HOME_ENTRY.test(entry)) {
    if (entry.includes('$') || (!path.isAbsolute(entry) && !options.relativeTo)) return null;
    const target = canonicalPath(path.resolve(options.relativeTo ?? path.sep, entry));
    if (fold(target) !== fold(canonicalPath(path.join(roots.automationRoot, 'scripts', 'autodev.mjs')))) return null;
  }
  return args;
}

/** Commands that only read, and so skip Copilot's permission prompt unless the user wants to be asked for these too. */
const READ_COMMANDS = new Set([
  'next', 'context', 'route', 'plan check', 'plan show', 'code refs', 'run show', 'repo status', 'repo diff', 'project list', 'project show',
  'project repos', 'project schemas', 'project guidelines', 'session status', 'approvals list', 'approvals show', 'java detect',
  'scenario list', 'scenario show', 'scenario affected', 'launch status', 'launch logs', 'legacy status', 'legacy list', 'skill list',
  'docs list', 'learn list', 'learn review', 'legacy related', 'project resolve', 'autonomy report', 'replay report', 'incident list', 'incident show', 'handoff list', 'usage report', 'service hosts',
]);

/**
 * @param {string} command
 * @param {{ automationRoot: string }} roots
 */
export function isReadCommand(command, roots) {
  const args = ownCliWords(command, roots);
  if (!args || args.some((word) => /^--(from-file|from-stdin|workspace)\b/.test(word))) return false;
  return READ_COMMANDS.has(args.slice(0, 2).join(' ')) || READ_COMMANDS.has(args[0] ?? '');
}

/**
 * @typedef {{ decision: 'allow' | 'deny' | 'ask-user' | 'read-only', reason: string | null, approvalId?: string }} HookDecision
 *   ask-user: the agent asks for the person's decision on an approval. read-only: an autodev command that changes nothing.
 */

/**
 * True when "approvals … confirm" occurs only inside text handed to another autodev command, such as a commit message.
 * @param {string} command
 */
function autodevOnlyTextMention(command) {
  // A single quoted word is still an argument, not text.
  const view = autodevOnlyView(command.replace(/(["'])([^\s"']*)\1/g, '$2'));
  return view !== null && !/\bapprovals\b[^\n;&|]*\bconfirm\b/i.test(view);
}

/**
 * Decide on one tool call.
 * @param {unknown} input the hook payload from Copilot CLI
 * @param {{ automationRoot: string, workspaceRoot: string, projectId?: string | null }} roots
 * @returns {HookDecision}
 */
export function evaluateToolCall(input, roots) {
  if (input === null || typeof input !== 'object') {
    return { decision: 'deny', reason: 'The hook could not read the tool call, so it was refused.' };
  }
  const payload = /** @type {Record<string, any>} */ (input);
  const toolName = String(payload.toolName ?? payload.tool_name ?? payload.tool ?? '').toLowerCase();
  let args = payload.toolArgs ?? payload.tool_input ?? payload.toolInput ?? payload.arguments ?? payload.args ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = SHELL_TOOLS.has(toolName) || /bash|powershell|pwsh|shell|terminal/.test(toolName) ? { command: args } : {};
    }
  }
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();

  // Includes the tools that send further input to a running shell (write_bash, write_powershell).
  const isShell = SHELL_TOOLS.has(toolName) || /bash|powershell|pwsh|shell|terminal/.test(toolName);
  if (isShell) {
    const command = [args?.command, args?.script, args?.cmd, args?.input, args?.text, args?.keys].filter((value) => typeof value === 'string').join('\n');
    if (/autodev|confirmInSession/i.test(command) && /\bapprovals\b[^\n;&|]*\bconfirm\b|\bconfirmInSession\b/i.test(command.replace(/["'`^]/g, '')) && !autodevOnlyTextMention(command)) {
      const words = /^(write|stop|read)_/.test(toolName) ? null : ownCliWords(command, roots, { relativeTo: cwd });
      const [group, verb, id, option, project, ...more] = words ?? [];
      if (group === 'approvals' && verb === 'confirm' && /^apr-[0-9a-f]{12}$/.test(id ?? '') && more.length === 0 && (option === undefined || (option === '--project' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(project ?? '')))) {
        return { decision: 'ask-user', reason: null, approvalId: id };
      }
      return { decision: 'deny', reason: 'Run exactly this, on its own, with nothing before, after or around it, so that the user can be asked: node "$env:AUTODEV_HOME\\scripts\\autodev.mjs" approvals confirm <approval-id>' };
    }
    const reason = shellDenyReason(command);
    if (!reason && isReadCommand(command, roots)) return { decision: 'read-only', reason: null };
    return reason ? { decision: 'deny', reason } : { decision: 'allow', reason: null };
  }

  if (WRITE_TOOLS.has(toolName)) {
    const candidates = [args?.path, args?.file_path, args?.filePath, args?.target_file, args?.notebook_path].filter(
      (value) => typeof value === 'string' && value.length > 0,
    );
    // Patch-style tools carry their targets inside the patch text.
    const patch = typeof args?.patch === 'string' ? args.patch : typeof args?.input === 'string' ? args.input : '';
    for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) candidates.push(match[1].trim());
    if (candidates.length === 0) {
      return { decision: 'deny', reason: 'The hook could not tell which file this edit targets, so it was refused.' };
    }
    for (const candidate of candidates) {
      const reason = protectedPathReason(path.resolve(cwd, candidate), roots);
      if (reason) return { decision: 'deny', reason };
    }
    return { decision: 'allow', reason: null };
  }
  // A tool this hook does not know by name, which is not plainly a reader, and names a file: treat it as a write.
  if (!/read|view|search|grep|glob|list|^ls$|fetch|get|find|open|cat|agent|task|todo|think/.test(toolName)) {
    for (const key of ['path', 'file_path', 'filePath', 'target_file', 'notebook_path', 'destination']) {
      const value = args?.[key];
      if (typeof value !== 'string' || !value) continue;
      const reason = protectedPathReason(path.resolve(cwd, value), roots);
      if (reason) return { decision: 'deny', reason };
    }
  }
  return { decision: 'allow', reason: null };
}
