'use strict';
/** `j41-dispatcher signing [full | light]`: who signs here, and changing it (move.js). */
const fs = require('node:fs');
const path = require('node:path');
const { holdFile } = require('../file-lock');
const refuse = require('../node/refuse');
const { movingParts } = require('./commands');
const { signFull, signLight, whoCant } = require('./move');

const WAYS = { full: signFull, light: signLight };

/** One at a time: two of them would each undo what the other one does. */
async function alone(dir, work) {
  if (!fs.existsSync(dir)) return work(); // a new computer: nothing is here that could move
  const letGo = await holdFile(path.join(dir, 'signing.lock'), { timeoutMs: 3000, staleMs: 2000 });
  if (!letGo) throw refuse('SIGNING_BUSY', 'Another command changes who signs just now. Look at its window, or try again when it is done. Nothing was changed.');
  try { return await work(); } finally { letGo(); }
}

/**
 * @param {import('commander').Command} program
 * @param {() => object} parts - of cli.js, as movingParts takes them
 */
function registerSigningCommand(program, parts) {
  program.command('signing [who]')
    .description('Who signs for your sovagents: says it, or changes it with `full` (a Verus node of your own) or `light` (our own code)')
    .option('--yes', 'full, light: don\'t ask')
    .action(async (who, options) => {
      try {
        const d = movingParts(parts());
        if (who === undefined) {
          if (d.door.state().mode === 'full') await d.node.look();
          const { line, more } = d.door.state();
          for (const l of [line, ...more, ...whoCant(d), ...d.door.warnings()]) console.log(l);
          return process.exit(0);
        }
        if (!Object.hasOwn(WAYS, who)) throw refuse('SIGNING_WHO', '`signing` takes full (a Verus node of your own signs) or light (our own code signs). Without either it says who signs now.');
        return process.exit(await alone(d.dir, () => WAYS[who](d, { isYes: options.yes === true })));
      } catch (e) {
        console.error(`❌ ${e.message}`);
        return process.exit(1);
      }
    });
}

module.exports = { registerSigningCommand };
