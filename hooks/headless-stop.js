#!/usr/bin/env node
'use strict';
// H10: matches every tool. It decides nothing itself: hookio.run applies the headless rules
// (the .playbook/STOP kill switch, fail closed) to tools no other hook matches, such as Grep,
// WebFetch, Agent and every MCP tool. Outside a headless run it does nothing.
const path = require('node:path');
const hookio = require(path.join(__dirname, '..', 'lib', 'hookio.js'));

const handler = () => null;

module.exports = { handler };
if (require.main === module) hookio.run(handler);
