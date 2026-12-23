#!/usr/bin/env node
// Copilot CLI agentStop hook: when the agent ends its turn while the story still
// has a step for it, send it back once. Any problem here lets the turn end.
import { keepGoing, markNudged, readActivity } from '../../src/core/session-activity.js';
import { resolveWorkspace } from '../../src/core/workspace.js';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
try {
  const payload = JSON.parse(raw);
  const sessionId = process.env.AUTODEV_SESSION_ID;
  if (sessionId && process.env.AUTODEV_KEEP_GOING !== '0') {
    const workspace = resolveWorkspace();
    const activity = readActivity(workspace, sessionId);
    const reason = keepGoing(activity, payload.stop_hook_active === true);
    if (activity && reason) {
      markNudged(workspace, sessionId, activity);
      process.stdout.write(`${JSON.stringify({ decision: 'block', reason })}\n`);
    }
  }
} catch {
  // The turn ends as it would have.
}
