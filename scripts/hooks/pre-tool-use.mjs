#!/usr/bin/env node
// Copilot CLI preToolUse hook. Reads the tool call as JSON on stdin and denies
// calls that would bypass the framework's gates (see src/core/hook-policy.js).
// It also asks the user for their decision when the agent runs
// "autodev approvals confirm" (see src/core/session-approval.js).
//
// Deny is signalled both ways the CLI documents: a JSON decision on stdout and
// exit code 2. Allow is exit code 0 with no output.
import { evaluateToolCall } from '../../src/core/hook-policy.js';
import { recordUsage, usageOf } from '../../src/core/session-activity.js';
import { askInSession, withdrawPrompt } from '../../src/core/session-approval.js';
import { AUTOMATION_ROOT, resolveWorkspace } from '../../src/core/workspace.js';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

const sessionId = process.env.AUTODEV_SESSION_ID || null;
/** @type {{ decision: string, reason: string | null, approvalId?: string }} */
let decision;
try {
  const payload = JSON.parse(raw);
  const workspace = resolveWorkspace();
  decision = evaluateToolCall(payload, {
    automationRoot: AUTOMATION_ROOT,
    workspaceRoot: workspace.root,
    projectId: process.env.AUTODEV_PROJECT || null,
  });
  // An earlier declined prompt no longer counts once something else could run. Reading a file or asking for
  // another approval, perhaps at the same moment, cannot use it and leaves it alone.
  const harmless = decision.decision === 'ask-user' || decision.decision === 'read-only' || decision.decision === 'deny'
    || /^(view|read|glob|grep|rg|ask_user|report_intent|list_agents|read_agent)$/i.test(String(payload.toolName ?? payload.tool_name ?? ''));
  if (!harmless) withdrawPrompt(workspace, sessionId);
  if (decision.decision === 'ask-user') {
    // Loaded only here: these need the npm packages, and every other tool call must work without them.
    const { getActiveProject } = await import('../../src/core/project-context.js');
    const { loadManifest } = await import('../../src/core/manifest.js');
    const { projectId } = getActiveProject(workspace, process.env);
    decision = askInSession(workspace, {
      approvalId: String(decision.approvalId), projectId, manifest: projectId ? loadManifest(workspace, projectId).manifest : null, env: process.env,
    });
  } else if (decision.decision === 'allow') {
    const used = usageOf(payload);
    try {
      if (used) recordUsage(workspace, used, { sessionId, projectId: process.env.AUTODEV_PROJECT || null });
    } catch {
      // Counting is a convenience; it never stops a tool call.
    }
  }
} catch {
  decision = { decision: 'deny', reason: 'The hook could not read the tool call, so it was refused.' };
}

if (decision.decision === 'deny') {
  process.stdout.write(`${JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: decision.reason })}\n`);
  process.stderr.write(`autodev hook: denied. ${decision.reason}\n`);
  process.exitCode = 2;
} else if (decision.decision === 'ask') {
  process.stdout.write(`${JSON.stringify({ permissionDecision: 'ask', permissionDecisionReason: decision.reason })}\n`);
} else if (decision.decision === 'read-only' && process.env.AUTODEV_ALLOW_READS === '1') {
  // Set by Start-AutoDev.ps1 unless -AskForReadCommands: autodev commands that only read are not prompted for.
  // permission-request.mjs says the same at the moment Copilot is about to ask.
  process.stdout.write(`${JSON.stringify({ permissionDecision: 'allow', permissionDecisionReason: 'An autodev command that only reads.' })}\n`);
}
