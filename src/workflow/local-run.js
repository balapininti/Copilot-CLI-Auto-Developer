/**
 * Running the project's applications on this machine, for tests that need a
 * live server: one repository, or several that talk to each other.
 *
 * How a repository is started is its launch configuration:
 *
 *   repositories[].launch in project.yaml        written by a person; wins
 *   projects/<id>/launch/<repo>.json             proposed by an agent, checked
 *                                                here and stored under the
 *                                                project's launchConfig policy
 *
 * A launch configuration names secrets, never holds them. A person stores each
 * secret once in the operating system's credential store
 * (scripts\Set-AutoDevCredential.ps1); it is read when the server starts, put
 * in that process's environment only, and masked in every log line shown.
 * An agent is never given a secret value by this module and never needs one: it works with names.
 * (The values are still within reach of anything running under the same account; see docs/security.md.)
 *
 *   state/launch/<project>/running.json   what is running: pid, port, code tree
 *   state/launch/<project>/<repo>.log     the server's output
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { Actions, enforcePolicy } from '../core/approvals.js';
import { appendAudit } from '../core/audit.js';
import { AutoDevError, ErrorCodes } from '../core/errors.js';
import { buildSpawn } from '../core/exec.js';
import { hashOf } from '../core/hash.js';
import { containsSecret, redactString } from '../core/redact.js';
import { getSecret } from '../core/secrets.js';
import { atomicWriteJson, ensureDir, readJson, resolveInside, withLock } from '../core/state-store.js';
import { projectDir, stateDirFor } from '../core/workspace.js';
import { repoPathFor } from './repo-path.js';

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/;
const MAX_SERVERS = 8;
/** Programs an agent-proposed configuration may start. A person's own configuration in project.yaml is not limited. */
export const PROPOSABLE_PROGRAMS = Object.freeze(['mvn', 'mvnw', 'gradle', 'gradlew', 'java', 'npm', 'npx', 'yarn', 'pnpm', 'node', 'ng', 'dotnet', 'python', 'python3', 'uvicorn', 'flask', 'go']);
/** Environment variables that change what a runtime loads; an agent-proposed configuration may not set them. */
const LOADER_ENV = /^(PATH|PATHEXT|COMSPEC|NODE_OPTIONS|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|MAVEN_OPTS|GRADLE_OPTS|PYTHONPATH|PYTHONSTARTUP|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|GIT_.*|AUTODEV_.*)$/i;

/**
 * @param {string} reason
 * @param {Record<string, unknown>} [details]
 * @returns {never}
 */
function invalid(reason, details) {
  throw new AutoDevError(ErrorCodes.CONFIG_INVALID, `Launch configuration: ${reason}`, { details });
}

/**
 * @param {unknown} url
 * @returns {URL}
 */
function loopbackUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    invalid('ready.url is not a URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || parsed.username || parsed.password) {
    invalid('ready.url must be an http address on this machine (localhost), without credentials.');
  }
  return parsed;
}

/**
 * Check a launch configuration and give it its defaults.
 * @param {unknown} raw
 * @param {{ proposed?: boolean, repoNames?: string[] }} [options]
 */
export function checkLaunch(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('expected an object.');
  const input = /** @type {Record<string, any>} */ (raw);
  const allowed = ['command', 'cwd', 'env', 'secrets', 'ready', 'dependsOn', 'stopTimeoutSeconds', 'description'];
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) invalid(`unknown setting(s): ${unknown.join(', ')}.`, { allowed });
  if (!Array.isArray(input.command) || input.command.length === 0 || input.command.length > 40 || input.command.some((part) => typeof part !== 'string' || part === '' || part.length > 500)) {
    invalid('command must be a program and its arguments as a list of strings.');
  }
  const cwd = input.cwd ?? '.';
  if (typeof cwd !== 'string' || path.isAbsolute(cwd) || cwd.split(/[\\/]/).includes('..')) invalid('cwd must be a folder inside the repository.');
  /** @type {Record<string, string>} */
  const env = {};
  for (const [name, value] of Object.entries(input.env ?? {})) {
    if (!ENV_NAME.test(name)) invalid(`"${name}" is not an environment variable name.`);
    if (!['string', 'number', 'boolean'].includes(typeof value)) invalid(`env.${name} must be a plain value.`);
    env[name] = String(value);
  }
  /** @type {Record<string, string>} */
  const secrets = {};
  for (const [name, secret] of Object.entries(input.secrets ?? {})) {
    if (!ENV_NAME.test(name)) invalid(`"${name}" is not an environment variable name.`);
    if (typeof secret !== 'string' || !SECRET_NAME.test(secret)) invalid(`secrets.${name} must be the NAME of a stored secret, never its value.`);
    if (Object.hasOwn(env, name)) invalid(`${name} is set both as a plain value and as a secret.`);
    secrets[name] = secret;
  }
  const ready = input.ready ?? null;
  /** @type {{ url: string | null, port: number | null, timeoutSeconds: number }} */
  const check = { url: null, port: null, timeoutSeconds: 120 };
  if (ready) {
    if (ready.url) check.url = loopbackUrl(ready.url).href;
    if (ready.port !== undefined && ready.port !== null) {
      if (!Number.isInteger(ready.port) || ready.port < 1024 || ready.port > 65535) invalid('ready.port must be a port from 1024 to 65535.');
      check.port = ready.port;
    }
    if (ready.timeoutSeconds !== undefined) {
      if (!Number.isInteger(ready.timeoutSeconds) || ready.timeoutSeconds < 5 || ready.timeoutSeconds > 900) invalid('ready.timeoutSeconds must be from 5 to 900.');
      check.timeoutSeconds = ready.timeoutSeconds;
    }
  }
  if (!check.url && !check.port) invalid('ready needs a url or a port on this machine, so it is known when the server is up.');
  const dependsOn = input.dependsOn ?? [];
  if (!Array.isArray(dependsOn) || dependsOn.some((name) => typeof name !== 'string')) invalid('dependsOn must be a list of repository names.');
  for (const name of dependsOn) {
    if (options.repoNames && !options.repoNames.includes(name)) invalid(`dependsOn names "${name}", which is not a repository of this project.`);
  }

  if (options.proposed) {
    const program = path.basename(input.command[0]).replace(/\.(cmd|bat|exe|sh)$/i, '').toLowerCase();
    const local = /^\.?[\\/]?(mvnw|gradlew)(\.cmd|\.bat)?$/i.test(input.command[0]);
    if (!PROPOSABLE_PROGRAMS.includes(program) || (input.command[0] !== path.basename(input.command[0]) && !local)) {
      invalid(`an agent may propose only these programs, by name: ${PROPOSABLE_PROGRAMS.join(', ')}. Anything else is for a person to put in project.yaml.`);
    }
    for (const name of Object.keys(env)) if (LOADER_ENV.test(name)) invalid(`an agent may not set ${name}; it changes what the program loads.`);
    const text = JSON.stringify({ command: input.command, env });
    if (containsSecret(text)) invalid('a value looks like a password, token or key. Name it under "secrets" and ask the user to store it.');
    if (/https?:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])/i.test(text)) invalid('a value points at another machine. A locally started server may be given only local addresses; anything else is for a person to configure.');
  }
  return { command: /** @type {string[]} */ (input.command), cwd, env, secrets, ready: check, dependsOn: /** @type {string[]} */ (dependsOn), stopTimeoutSeconds: Number.isInteger(input.stopTimeoutSeconds) ? Math.min(Math.max(input.stopTimeoutSeconds, 1), 120) : 15, description: typeof input.description === 'string' ? input.description.slice(0, 300) : null };
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 */
export function launchPaths(workspace, projectId) {
  const root = path.join(projectDir(workspace, projectId), 'launch');
  const state = stateDirFor(workspace, 'launch', projectId);
  return { root, drafts: path.join(root, 'drafts'), state, running: path.join(state, 'running.json') };
}

/**
 * The launch configuration of every repository that has one, and where it came from.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 * @param {Record<string, any>} manifest
 * @returns {Record<string, { config: ReturnType<typeof checkLaunch>, source: 'project.yaml' | 'proposed' }>}
 */
export function launchConfigs(workspace, projectId, manifest) {
  const repoNames = manifest.repositories.map((/** @type {any} */ repo) => repo.name);
  /** @type {Record<string, any>} */
  const out = {};
  for (const repo of manifest.repositories) {
    if (repo.launch) {
      out[repo.name] = { config: checkLaunch(repo.launch, { repoNames }), source: 'project.yaml' };
      continue;
    }
    const stored = readJson(path.join(launchPaths(workspace, projectId).root, `${repo.name}.json`), /** @type {any} */ (null));
    // A stored proposal is used only while it matches the hash recorded when it was accepted.
    if (stored?.config && stored.sha256 === hashOf(stored.config)) out[repo.name] = { config: checkLaunch(stored.config, { proposed: true, repoNames }), source: 'proposed' };
  }
  return out;
}

/**
 * Accept a launch configuration an agent worked out (from the repository, its
 * README or the configuration repository), under the project's policy.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, repoName: string, file: string, approvalId?: string | null, dryRun?: boolean }} input
 */
export async function proposeLaunch(workspace, input) {
  const repo = input.manifest.repositories.find((/** @type {any} */ candidate) => candidate.name === input.repoName);
  if (!repo) throw new AutoDevError(ErrorCodes.PROJECT_SCOPE_VIOLATION, `Repository "${input.repoName}" is not part of this project.`);
  if (repo.launch) throw new AutoDevError(ErrorCodes.CONFLICT, `${repo.name} already has a launch configuration in project.yaml, written by a person. It is not replaced.`);
  const paths = launchPaths(workspace, input.projectId);
  const draft = resolveInside(paths.drafts, input.file);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(draft, 'utf8'));
  } catch {
    throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, `Could not read "${input.file}" in ${paths.drafts} as JSON. Write the draft there first.`);
  }
  const config = checkLaunch(raw, { proposed: true, repoNames: input.manifest.repositories.map((/** @type {any} */ candidate) => candidate.name) });
  // The person approving must see which stored values the server will be given, so they are listed under a
  // name that the output masking does not blank.
  const { secrets: storedNames, ...shown } = config;
  const payload = { repository: repo.name, ...shown, receivesStoredValues: Object.entries(storedNames).map(([variable, name]) => `${variable} <- ${name}`) };
  const gate = await enforcePolicy(workspace, {
    projectId: input.projectId, action: Actions.LAUNCH_CONFIG, policy: input.manifest.policies.launchConfig,
    summary: `Start ${repo.name} locally with: ${config.command.join(' ')}`, payload, approvalId: input.approvalId ?? undefined, dryRun: input.dryRun,
  });
  if (!gate.proceed) return { dryRun: true, wouldStore: payload };
  ensureDir(paths.root);
  atomicWriteJson(path.join(paths.root, `${repo.name}.json`), { repository: repo.name, config, sha256: hashOf(config), acceptedAt: new Date().toISOString(), approvalId: gate.approvalId });
  await appendAudit(workspace, input.projectId, { action: 'launch.config.accepted', outcome: 'success', details: { repository: repo.name, command: config.command, receivesStoredValues: Object.values(config.secrets), approvalId: gate.approvalId } });
  return { repository: repo.name, stored: true, command: config.command, ready: config.ready, dependsOn: config.dependsOn, needsStored: Object.values(config.secrets), next: `autodev launch secrets, then autodev launch start --repo ${repo.name}` };
}

/**
 * Which secrets the launch configurations name, and whether each is stored. Never a value.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, env?: NodeJS.ProcessEnv }} input
 */
export async function secretStatus(workspace, input) {
  const configs = launchConfigs(workspace, input.projectId, input.manifest);
  /** @type {Map<string, { name: string, usedBy: string[], stored: boolean }>} */
  const seen = new Map();
  for (const [repo, { config }] of Object.entries(configs)) {
    for (const name of Object.values(config.secrets)) {
      const entry = seen.get(name) ?? { name, usedBy: [], stored: (await getSecret(name, { env: input.env })) !== null };
      entry.usedBy.push(repo);
      seen.set(name, entry);
    }
  }
  const needed = [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  const missing = needed.filter((entry) => !entry.stored).map((entry) => entry.name);
  // The output keys avoid the word for what they describe: fields named that way are masked on the way out.
  return {
    needed, missing, ready: missing.length === 0,
    ...(missing.length > 0 ? { askTheUserToRun: missing.map((name) => `.\\scripts\\Set-AutoDevCredential.ps1 -Name ${name}`), note: 'A person stores each secret once, in their own terminal. Never ask for the value in chat, and never write it to a file.' } : {}),
  };
}

/**
 * @param {number} pid
 */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * @param {{ url: string | null, port: number | null }} ready
 * @returns {Promise<boolean>}
 */
async function isUp(ready) {
  if (ready.url) {
    try {
      const response = await fetch(ready.url, { signal: AbortSignal.timeout(3000), redirect: 'manual' });
      return response.status < 500;
    } catch {
      return false;
    }
  }
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: /** @type {number} */ (ready.port) });
    const done = (/** @type {boolean} */ up) => {
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(2000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * The end of a server's log, with secrets masked.
 * @param {string} file
 * @param {number} lines
 */
export function tailLog(file, lines) {
  if (!fs.existsSync(file)) return [];
  const size = fs.statSync(file).size;
  const handle = fs.openSync(file, 'r');
  try {
    const length = Math.min(size, 200_000);
    const buffer = Buffer.alloc(length);
    fs.readSync(handle, buffer, 0, length, size - length);
    return redactString(buffer.toString('utf8')).split(/\r?\n/).filter(Boolean).slice(-lines);
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Start order: what a repository depends on comes first.
 * @param {Record<string, { config: ReturnType<typeof checkLaunch> }>} configs
 * @param {string[]} wanted
 */
export function startOrder(configs, wanted) {
  /** @type {string[]} */
  const order = [];
  /** @param {string} name @param {string[]} trail */
  const visit = (name, trail) => {
    if (order.includes(name)) return;
    if (trail.includes(name)) invalid(`repositories depend on each other in a circle: ${[...trail, name].join(' -> ')}.`);
    if (!configs[name]) throw new AutoDevError(ErrorCodes.NOT_CONFIGURED, `Repository "${name}" has no launch configuration.`, { details: { repository: name, how: 'A person adds repositories[].launch to project.yaml, or an agent proposes one: skill local-run.' } });
    for (const dependency of configs[name].config.dependsOn) visit(dependency, [...trail, name]);
    order.push(name);
  };
  for (const name of wanted) visit(name, []);
  if (order.length > MAX_SERVERS) invalid(`at most ${MAX_SERVERS} servers are started at once.`);
  return order;
}

/**
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {string} projectId
 */
export async function runningServers(workspace, projectId) {
  const paths = launchPaths(workspace, projectId);
  const recorded = readJson(paths.running, /** @type {Record<string, any>} */ ({}));
  const out = [];
  for (const [repository, entry] of Object.entries(recorded)) {
    const processAlive = ours(entry);
    out.push({ repository, pid: entry.pid, startedAt: entry.startedAt, ready: entry.ready, treeId: entry.treeId ?? null, running: processAlive, up: processAlive ? await isUp(entry.ready) : false, log: entry.log });
  }
  return out;
}

/**
 * Start one or several repositories and wait until each answers.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, manifest: Record<string, any>, projectDir: string, repos: string[], run?: Record<string, any> | null, env?: NodeJS.ProcessEnv, treeIdOf?: (repoPath: string) => Promise<string | null>, dryRun?: boolean }} input
 */
export async function startServers(workspace, input) {
  const configs = launchConfigs(workspace, input.projectId, input.manifest);
  const order = startOrder(configs, input.repos);
  const env = input.env ?? process.env;
  const repoPath = (/** @type {string} */ name) => repoPathFor(input.projectDir, input.manifest.repositories.find((/** @type {any} */ repo) => repo.name === name), input.run);

  // Every secret is looked up before anything starts, so a missing one stops the whole start and not half of it.
  /** @type {Record<string, Record<string, string>>} */
  const secretEnv = {};
  /** @type {string[]} */
  const missing = [];
  for (const name of order) {
    secretEnv[name] = {};
    for (const [variable, secret] of Object.entries(configs[name].config.secrets)) {
      const value = await getSecret(secret, { env });
      if (value === null) missing.push(secret);
      else secretEnv[name][variable] = value;
    }
  }
  if (missing.length > 0) {
    throw new AutoDevError(ErrorCodes.AUTH_REQUIRED, `These secrets are not stored on this machine: ${[...new Set(missing)].join(', ')}. Ask the user to store them; do not ask for the values.`, {
      details: { missing: [...new Set(missing)], askTheUserToRun: [...new Set(missing)].map((name) => `.\\scripts\\Set-AutoDevCredential.ps1 -Name ${name}`) },
    });
  }
  if (input.dryRun) return { dryRun: true, wouldStart: order.map((name) => ({ repository: name, command: configs[name].config.command, source: configs[name].source })) };

  const paths = launchPaths(workspace, input.projectId);
  ensureDir(paths.state);
  // The integration tokens of this framework are not handed to the application.
  const inherited = { ...env };
  for (const name of Object.keys(inherited)) if (/^AUTODEV_/i.test(name) || /(TOKEN|SECRET|PASSWORD|API_?KEY)$/i.test(name)) delete inherited[name];

  return withLock(`${paths.running}.lock`, async () => {
    const recorded = readJson(paths.running, /** @type {Record<string, any>} */ ({}));
    /** @type {any[]} */
    const started = [];
    for (const name of order) {
      const { config, source } = configs[name];
      const existing = recorded[name];
      const treeNow = input.treeIdOf ? await input.treeIdOf(repoPath(name)).catch(() => null) : null;
      if (existing && ours(existing) && existing.treeId && treeNow && existing.treeId !== treeNow) {
        // The code changed since this server was started. A test against it would test the old code.
        await stopOne(existing);
        delete recorded[name];
        atomicWriteJson(paths.running, recorded);
      } else if (existing && ours(existing) && (await isUp(config.ready))) {
        started.push({ repository: name, alreadyRunning: true, pid: existing.pid, ready: config.ready, startedAt: existing.startedAt });
        continue;
      }
      if (await isUp(config.ready)) {
        throw new AutoDevError(ErrorCodes.CONFLICT, `Something else already answers at ${config.ready.url ?? `port ${config.ready.port}`}, and it was not started here. Stop it, or tell the user.`, { details: { repository: name, started } });
      }
      const cwd = resolveInside(repoPath(name), config.cwd);
      if (!fs.existsSync(cwd)) throw new AutoDevError(ErrorCodes.NOT_FOUND, `${name} is not cloned at ${cwd}. Run: autodev repo refresh --repo ${name}`);
      const fill = (/** @type {string} */ value) => value.replace(/\{repo:([^}]+)\}/g, (whole, other) => (input.manifest.repositories.some((/** @type {any} */ repo) => repo.name === other) ? repoPath(other) : whole));
      const log = path.join(paths.state, `${name}.log`);
      const out = fs.openSync(log, 'w');
      const local = path.join(cwd, config.command[0]);
      // A program in the repository (mvnw, gradlew) is run from there; an absolute path or a plain name is used as it is.
      const program = path.isAbsolute(config.command[0]) ? config.command[0] : /[\\/]/.test(config.command[0]) || fs.existsSync(local) ? local : config.command[0];
      const { file, argv, windowsVerbatimArguments } = buildSpawn(program, config.command.slice(1).map(fill));
      const child = spawn(file, argv, {
        cwd, detached: true, shell: false, windowsHide: true, windowsVerbatimArguments, stdio: ['ignore', out, out],
        env: { ...inherited, ...Object.fromEntries(Object.entries(config.env).map(([key, value]) => [key, fill(value)])), ...secretEnv[name] },
      });
      const failedToStart = await new Promise((resolve) => {
        child.once('error', (error) => resolve(error));
        child.once('spawn', () => resolve(null));
      });
      fs.closeSync(out);
      if (failedToStart || !child.pid) {
        throw new AutoDevError(ErrorCodes.UPSTREAM_ERROR, `${name} could not be started: ${/** @type {Error} */ (failedToStart)?.message ?? 'no process'}.`, { details: { repository: name, command: config.command, started } });
      }
      child.unref();
      recorded[name] = { pid: child.pid, startedAt: new Date().toISOString(), ready: config.ready, log, source, stopTimeoutSeconds: config.stopTimeoutSeconds, treeId: input.treeIdOf ? await input.treeIdOf(repoPath(name)).catch(() => null) : null };
      atomicWriteJson(paths.running, recorded);

      const deadline = Date.now() + config.ready.timeoutSeconds * 1000;
      let up = false;
      while (Date.now() < deadline) {
        if (await isUp(config.ready)) {
          up = true;
          break;
        }
        if (!alive(Number(child.pid))) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!up) {
        const exited = !child.pid || !alive(child.pid);
        if (!exited) await stopOne(recorded[name]);
        delete recorded[name];
        atomicWriteJson(paths.running, recorded);
        await appendAudit(workspace, input.projectId, { action: 'launch.start', outcome: 'failure', details: { repository: name, exited } });
        throw new AutoDevError(ErrorCodes.UPSTREAM_ERROR, `${name} ${exited ? 'stopped while starting' : `did not answer within ${config.ready.timeoutSeconds} seconds and was stopped`}. Read lastLogLines for the reason.`, {
          details: { repository: name, lastLogLines: tailLog(log, 40), stillRunning: started.map((entry) => entry.repository) },
        });
      }
      started.push({ repository: name, alreadyRunning: false, pid: child.pid, ready: config.ready, startedAt: recorded[name].startedAt, treeId: recorded[name].treeId, source });
      await appendAudit(workspace, input.projectId, { action: 'launch.start', outcome: 'success', details: { repository: name, pid: child.pid, source, secrets: Object.values(config.secrets) } });
    }
    return { started, next: 'Run the tests that need these servers, then: autodev launch stop --all. A server keeps running the code it was started with: after you change code, stop and start it again before you test.' };
  });
}

/**
 * Is the recorded process still the server that was started? After a restart of the machine the same
 * number can belong to any other program, which must never be stopped.
 * @param {{ pid: number, startedAt?: string }} entry
 */
function ours(entry) {
  if (!alive(entry.pid)) return false;
  const started = entry.startedAt ? Date.parse(entry.startedAt) : NaN;
  const bootedAt = Date.now() - os.uptime() * 1000;
  return !(Number.isFinite(started) && bootedAt > started + 5_000);
}

/**
 * @param {{ pid: number, stopTimeoutSeconds?: number, startedAt?: string }} entry
 */
async function stopOne(entry) {
  if (!ours(entry)) return 'not-running';
  if (process.platform === 'win32') {
    await new Promise((resolve) => {
      spawn('taskkill', ['/pid', String(entry.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).once('exit', resolve).once('error', resolve);
    });
  } else {
    // The server was started as the leader of its own process group, so its children stop with it.
    const signal = (/** @type {NodeJS.Signals} */ name) => {
      try {
        process.kill(-entry.pid, name);
      } catch {
        try {
          process.kill(entry.pid, name);
        } catch {
          // already gone
        }
      }
    };
    signal('SIGTERM');
    const deadline = Date.now() + (entry.stopTimeoutSeconds ?? 15) * 1000;
    while (ours(entry) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
    if (ours(entry)) signal('SIGKILL');
  }
  const deadline = Date.now() + 5000;
  while (ours(entry) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  return ours(entry) ? 'still-running' : 'stopped';
}

/**
 * Stop servers that were started here. Nothing else on the machine is touched.
 * @param {import('../core/workspace.js').Workspace} workspace
 * @param {{ projectId: string, repos?: string[] | null }} input repos: null stops all
 */
export async function stopServers(workspace, input) {
  const paths = launchPaths(workspace, input.projectId);
  return withLock(`${paths.running}.lock`, async () => {
    const recorded = readJson(paths.running, /** @type {Record<string, any>} */ ({}));
    const names = input.repos ?? Object.keys(recorded);
    /** @type {Array<{ repository: string, result: string }>} */
    const stopped = [];
    // Last started, first stopped.
    for (const name of [...names].reverse()) {
      if (!recorded[name]) {
        stopped.push({ repository: name, result: 'not-started-here' });
        continue;
      }
      const result = await stopOne(recorded[name]);
      if (result !== 'still-running') delete recorded[name];
      stopped.push({ repository: name, result });
    }
    atomicWriteJson(paths.running, recorded);
    if (stopped.length > 0) await appendAudit(workspace, input.projectId, { action: 'launch.stop', outcome: 'success', details: { stopped } });
    return { stopped, stillRunning: Object.keys(recorded) };
  });
}
