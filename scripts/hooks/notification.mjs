#!/usr/bin/env node
// Copilot CLI notification hook: counts that a permission prompt was shown, for "autodev autonomy report".
// What the prompt was about is not kept.
import { recordPrompt } from '../../src/core/session-activity.js';
import { resolveWorkspace } from '../../src/core/workspace.js';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;
try {
  const payload = JSON.parse(raw);
  const sessionId = process.env.AUTODEV_SESSION_ID;
  if (sessionId && (payload.notification_type ?? payload.notificationType) === 'permission_prompt') recordPrompt(resolveWorkspace(), sessionId);
} catch {
  // Counting is a convenience.
}
