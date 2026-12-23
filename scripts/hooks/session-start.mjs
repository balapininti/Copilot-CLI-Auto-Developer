#!/usr/bin/env node
// Copilot CLI sessionStart hook: tells the agent which project it is bound to
// and which story was being worked on. Any problem here adds nothing.
import { readActivity } from '../../src/core/session-activity.js';
import { resolveWorkspace } from '../../src/core/workspace.js';

process.stdin.resume(); // the payload is not needed
try {
  const workspace = resolveWorkspace();
  const sessionId = process.env.AUTODEV_SESSION_ID;
  const projectId = process.env.AUTODEV_PROJECT || null;
  if (sessionId) {
    const last = readActivity(workspace, sessionId) ?? (projectId ? readActivity(workspace, `project-${projectId}`) : null);
    const lines = [projectId ? `This session is bound to project "${projectId}".` : 'No project is bound yet: resolve it from the board and story, then "autodev session select".'];
    if (last && last.step !== 'report') {
      lines.push(`The story last worked on in this project is ${last.storyId}; its last recorded step was "${last.title}" (${last.at.slice(0, 16).replace('T', ' ')} UTC). If the user wants to continue it, run "autodev next --story ${last.storyId}": everything done so far is recorded. If they ask for something else, do that.`);
    }
    process.stdout.write(`${JSON.stringify({ additionalContext: lines.join('\n') })}\n`);
  }
} catch {
  process.stdout.write('{}\n');
}
process.stdin.destroy();
