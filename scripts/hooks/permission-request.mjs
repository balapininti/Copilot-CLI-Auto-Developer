#!/usr/bin/env node
// Copilot CLI permissionRequest hook: runs when Copilot is about to decide whether to ask the user.
// It answers for one thing only, an autodev command that reads, and only when the launcher allows that.
// For everything else, and on any problem, it says nothing, so that Copilot asks as it always does.
// It never refuses: refusing is the work of pre-tool-use.mjs.
import { evaluateToolCall } from '../../src/core/hook-policy.js';
import { AUTOMATION_ROOT, resolveWorkspace } from '../../src/core/workspace.js';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
try {
  const payload = JSON.parse(raw);
  // Leaving Copilot's sandbox is always the user's decision, whatever the command.
  const leavesSandbox = /"?requestSandboxBypass\\?"?\s*:\s*true/.test(raw);
  if (process.env.AUTODEV_ALLOW_READS === '1' && !leavesSandbox) {
    const { decision } = evaluateToolCall(payload, { automationRoot: AUTOMATION_ROOT, workspaceRoot: resolveWorkspace().root, projectId: process.env.AUTODEV_PROJECT || null });
    if (decision === 'read-only') process.stdout.write(`${JSON.stringify({ behavior: 'allow' })}\n`);
  }
} catch {
  // Copilot asks.
}
