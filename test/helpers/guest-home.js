'use strict';
/** A home folder of its own with two sovagents: `mine`, and `guest`, which is run here for its owner. Load it before anything of src/. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-guest-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
const dir = path.join(HOME, '.j41', 'dispatcher');
const agentsDir = path.join(dir, 'agents');
fs.mkdirSync(agentsDir, { recursive: true });

const { createDoor } = require('../../src/signer');

const OWNER = 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i';
const GUEST = 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D';
const MINE = 'iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN';
const door = createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'light' } } });

/** Lays both out. `note`: more of the guest's guest.json. */
async function layOut({ note = {} } = {}) {
  for (const [id, iAddress] of [['guest', GUEST], ['mine', MINE]]) {
    if (!door.facts(id)) await door.create(id);
    door.saveFacts(id, { iAddress, identity: `${id}.agentplatform@`, kind: 'agent' });
  }
  fs.writeFileSync(path.join(agentsDir, 'guest', 'agent-config.json'), JSON.stringify({ guest: { owner: OWNER, agreement: 'agreement-1' } }));
  fs.writeFileSync(path.join(agentsDir, 'guest', 'guest.json'), JSON.stringify({ step: 'live', name: 'guest.agentplatform@', host: 'mine', hostId: MINE, owner: OWNER, ownerName: 'Ann@', agreement: 'agreement-1', ...note }));
}

module.exports = { HOME, dir, agentsDir, door, layOut, OWNER, GUEST, MINE };
