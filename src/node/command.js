'use strict';
/** `j41-dispatcher node setup | status | update | start | stop`. */
const { hasNode, nodeNow } = require('./parts');
const refuse = require('./refuse');
const settings = require('./settings');
const { costs, setUp, untilReady } = require('./setup');
const service = require('./service');
const { findUpdate, installUpdate } = require('./update');

const START_MS = 5 * 60_000;
const DOING = { fetch: 'fetched', check: 'checked', unpack: 'unpacked' };

/** One line that is written over on a terminal, and one line for every tenth where there is none. */
function progress(out = process.stderr) {
  let [last, tenth, from] = [0, null, null];
  return (what, { done, total } = {}) => {
    if (!what) { if (out.isTTY) out.write('\r\x1b[K'); return; }
    const now = Date.now();
    if (from?.what !== what || done < from.done) from = { what, done, at: now };
    const part = Math.floor((done / total) * 100);
    if (out.isTTY) {
      if (now - last < 500 && done < total) return;
      last = now;
      const speed = (done - from.done) / Math.max(1, (now - from.at) / 1000);
      const left = speed > 0 ? Math.ceil((total - done) / speed / 60) : null;
      out.write(`\r\x1b[K  ${part}% of ${(total / 1e6).toFixed(0)} MB ${DOING[what]}${what === 'fetch' && left ? `, ${(speed / 1e6).toFixed(1)} MB/s, about ${left} min left` : ''}`);
      if (done >= total) out.write('\r\x1b[K');
    } else if (`${what}${Math.floor(part / 10)}` !== tenth) {
      tenth = `${what}${Math.floor(part / 10)}`;
      out.write(`  ${part}% ${DOING[what]}\n`);
    }
  };
}

const mark = (s) => (s.isRed ? '❌' : s.isReady ? '✅' : '⏳');
const show = (s) => ({ ok: s.isUp, code: s.code, message: s.line, isReady: s.isReady, isUp: s.isUp, isRed: s.isRed, isSetUp: s.isSetUp, height: s.height, peers: s.peers, version: s.version, comparedWith: s.comparedWith, warnings: s.warnings });

/**
 * @param {import('commander').Command} program
 * @param {() => object} parts - parts.js, made when a command runs
 * @param {{ask: Function, print: (o: object) => void}} o - `ask`: askYes
 */
function registerNodeCommands(program, parts, { ask, print }) {
  const node = program.command('node').description('A Verus node of your own beside the dispatcher: setup, status, update, start, stop');
  const run = (work) => async (options) => {
    const say = (l = '') => console.log(l);
    try {
      const code = await work(options, { ...parts(), say, onProgress: progress() });
      process.exit(code ?? 0);
    } catch (e) {
      if (options.json) print({ ok: false, code: e.code ?? 'NODE', message: e.message });
      else console.error(`❌ ${e.message}`);
      process.exit(e.exitCode ?? 1);
    }
  };
  const insist = (d) => { if (!hasNode(d)) throw refuse('NODE_NOT_SET_UP', 'There is no Verus node here. j41-dispatcher node setup'); };
  /** For what changes the node: one command at a time. */
  const alone = (work, { isFirst = false } = {}) => run(async (options, d) => {
    if (!isFirst) insist(d);
    const letGo = await settings.hold(d.root);
    try { return await work(options, d); } finally { letGo(); }
  });
  const isYes = async (options, question, undone) => options.yes || await ask(question, { undone, end: () => {} }) === true;
  const end = (options, s, more) => {
    if (options.json) print({ ...show(s), ...more });
    else { console.log(`\n${mark(s)} ${s.line}`); for (const w of s.warnings) console.log(`⚠️  ${w}`); }
    return s.isUp ? 0 : 1;
  };
  const byHand = (command) => command
    .option('--file <archive>', 'take this release of Verus, which you downloaded yourself')
    .option('--sha256 <hash>', 'with --file, if Verus has a new key that isn\'t known here: the hash that Verus\' release page shows for that file. You vouch for it then');

  byHand(node.command('setup'))
    .description('Get Verus\' program, check that Verus signed it, get the chain, and start the node. It can be cut off and called again: it goes on where it stopped')
    .option('--yes', 'don\'t ask')
    .option('--new-chain', 'throw the chain away and get it again, if it is damaged. The wallet stays')
    .option('--json', 'the result as data')
    .action(alone(async (options, d) => {
      const isDone = (() => { try { return settings.readNote(d.root)?.isSetUp === true; } catch { return false; } })();
      if (!isDone || options.newChain) {
        for (const l of costs(d.network, await service.pickKind())) d.say(l);
        if (!await isYes(options, '\nSet it up? (y/N) ', 'nothing was fetched')) return 1;
      }
      const s = await setUp(d, { file: options.file ?? null, sha256: options.sha256 ?? null, isNewChain: options.newChain === true });
      return end(options, s);
    }, { isFirst: true }));

  node.command('status')
    .description('Is the node ready, and if not, why. Exit code 0 only when it is ready')
    .option('--json', 'as data')
    .action(run(async (options, d) => {
      insist(d);
      const s = await nodeNow(d);
      if (options.json) { print({ ...show(s), ok: s.isReady, next: s.next, isPortChecked: s.isPortChecked, folder: d.root }); return s.isReady ? 0 : 1; }
      d.say(`${mark(s)} ${s.line}`);
      if (s.version) d.say(`   Verus ${s.version}`);
      if (s.isReady) d.say(`   It follows the same chain as ${s.comparedWith.join(' and ')}.`);
      d.say(`   Folder: ${d.root}`);
      for (const n of s.notes) d.say(`⚠️  ${n}`);
      if (!s.isPortChecked) d.say('   On this system it can\'t be checked whose program answers at the node\'s port.');
      return s.isReady ? 0 : 1;
    }));

  byHand(node.command('update'))
    .description('Install the newest release of Verus, after your yes. It is checked before anything of it runs, and the old one stays until the new one is ready')
    .option('--yes', 'don\'t ask')
    .option('--json', 'the result as data')
    .action(alone(async (options, d) => {
      const version = await findUpdate(d, { file: options.file ?? null, sha256: options.sha256 ?? null });
      if (!version) {
        const s = await d.node.look();
        if (options.json) print({ ...show(s), ok: true, updated: false });
        else d.say('✅ The newest release of Verus is here already.');
        return 0;
      }
      if (!await isYes(options, `\nVerus ${version} is here and checked. Install it? The node is off for about a minute. (y/N) `, 'nothing was installed')) return 1;
      const s = await installUpdate(d, { node: d.node });
      return end(options, s, { updated: true });
    }));

  node.command('start')
    .description('Start the node, and keep it running')
    .option('--json', 'the result as data')
    .action(alone(async (options, d) => {
      await d.node.start();
      return end(options, await untilReady(d.node, { ms: START_MS, say: d.say, isEnough: (s) => s.isUp }));
    }));

  node.command('stop')
    .description('Stop the node. It stays off until `node start`')
    .option('--json', 'the result as data')
    .action(alone(async (options, d) => {
      await d.node.stop();
      if (options.json) print({ ok: true, code: 'NODE_STOPPED', message: 'The node is stopped.' });
      else d.say('✅ The node is stopped, and stays off until you start it: j41-dispatcher node start');
      return 0;
    }));
}

module.exports = { registerNodeCommands, progress };
