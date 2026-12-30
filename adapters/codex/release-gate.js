'use strict';
const { handler } = require('../../hooks/release-gate');
const hookio = require('../../lib/hookio');

function gate(input) {
  const result = handler(input);
  const decision = result?.hookSpecificOutput;
  if (decision?.permissionDecision === 'ask') {
    return hookio.deny('PreToolUse', 'Hand off for human confirmation in Claude or the approved release process. ' +
      decision.permissionDecisionReason);
  }
  return decision?.permissionDecision === 'deny' ? result : null;
}

gate.onError = handler.onError;
if (require.main === module) hookio.run(gate);
module.exports = { gate };
