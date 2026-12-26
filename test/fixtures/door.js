'use strict';
// The running dispatcher as far as the local door needs it, in a process of its own: cli.js with its own wiring of the front door, its sessions,
// its keys and its control server on a port that is free. HOME and the addresses come from outside. It says {port, token} once it answers.
process.env.NODE_ENV = 'test';
const cli = require('../../src/cli.js');
const { createCallGate } = require('../../src/contract-gate');
const { startControlApi } = require('../../src/control-api');

const state = { agents: [], agentSessions: new Map(), active: new Map(), seen: new Map(), queue: [], contractGate: createCallGate(), _sealedHiresOn: true };
(async () => {
  if (process.env.J41_KEYS_PASSPHRASE) require('../../src/keystore').unlock(process.env.J41_KEYS_PASSPHRASE, require('node:path').join(process.env.HOME, '.j41', 'dispatcher', 'master-key.json'));
  for (const id of (process.env.DOOR_AGENTS || 'one').split(',')) {
    const keys = cli.loadAgentKeys(id);
    state.agents.push({ id, ...keys, key: keys.key });
  }
  const front = cli.createHarnessFrontDoor(state, () => {});
  state._frontDoor = front;
  const api = startControlApi(state, {}, { port: 0, harnessByToken: front.registry.byToken, routes: front.routes, gate: state.contractGate });
  await new Promise((go) => { api.server.once('listening', go); });
  front.start();
  process.stdout.write(`${JSON.stringify({ port: api.server.address().port, token: api.token })}\n`);
  process.on('SIGTERM', async () => { // as a stop does it: nothing new, and what is running ends
    cli.refuseContractWork(state);
    await cli.finishContractCalls(state, { deadline: Date.now() + 20_000 });
    process.stdout.write('stopped\n');
    process.exit(0);
  });
  // What Junction41 would tell this dispatcher: one line on stdin for each, {event, jobId}.
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { event, jobId, agentId = state.agents[0].id } = JSON.parse(line);
    cli.handleWebhookEvent(state, agentId, { event, jobId, data: { jobId } }).catch((e) => console.error(e.message));
  });
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
