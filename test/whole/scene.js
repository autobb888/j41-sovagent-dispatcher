'use strict';
/** What the runs of the whole share: a seller with published datasets, a buyer with coins, and the steps of a sale. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildAgentContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { buildMultiPayment } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { until } = require('./rig');

const DOOR = 8080;
const COIN = 'VRSCTEST';
const FIELDS = [{ name: 'n', type: 'number' }, { name: 'color', type: 'enum', values: ['red', 'green'] }, { name: 'text', type: 'string' }];
const rowOf = (n) => ({ n, color: n % 2 ? 'red' : 'green', text: `row ${n}` });
const rowsTo = (count) => Array.from({ length: count }, (_, i) => `${JSON.stringify(rowOf(i))}\n`).join('');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** What `register` and `finalize` leave on the chain for a sovagent of this kind. */
const listingContent = ({ name, kind, website, services = [] }) => buildAgentContentMultimap({
  name, type: 'autonomous', description: `${name}, for the whole run`, platformConfig: { kind }, ...(website && { profile: { website } }),
}, services);

/** A test's step: a failure says which one it was. */
async function step(name, fn) {
  if (process.env.J41_RIG_JUST && !new RegExp(process.env.J41_RIG_JUST).test(name)) return undefined;
  const from = performance.now();
  try {
    const got = await fn();
    if (process.env.J41_RIG_STEPS !== '0') console.log(`  ${((performance.now() - from) / 1000).toFixed(1).padStart(6)} s  ${name}`);
    return got;
  } catch (e) {
    e.message = `step "${name}": ${e.message}`;
    throw e;
  }
}

const dataset = (id, more = {}) => ({
  id, title: `The ${id}`, description: 'For the whole run', file: `${id}.jsonl`, edition: 1, fields: FIELDS,
  price: { currency: COIN, amount: '0.001' }, whole_price: { currency: COIN, amount: '0.5' }, ...more,
});
const fileDataset = (id, more = {}) => {
  const { fields, price, ...rest } = dataset(id);
  return { ...rest, kind: 'file', file: `${id}.txt`, file_name: `${id}.txt`, media_type: 'text/plain', ...more };
};

/** A seller of data with these datasets: [{id, …, content}], not published yet. */
function dataSeller(rig, who, datasets, { door = DOOR, ...more } = {}) {
  const seller = rig.createComputer(who, { kind: 'data', door, contentmultimap: listingContent({ name: who, kind: 'data', website: `http://${who}.rig.test:${door}` }), ...more });
  putFiles(seller, datasets);
  return seller;
}
function putFiles(seller, datasets) {
  for (const { file, content } of datasets) if (content !== undefined) fs.writeFileSync(path.join(seller.agentDir, file), content);
  seller.agentConfig({ website: seller.website, datasets: datasets.map(({ content, ...d }) => d) });
}

/** `datasets publish`, and until Junction41 has read the catalog from the seller's door and found it on the chain. */
async function publish(rig, seller, dbState = 'verified') {
  const { code, out, err } = await seller.cli('datasets', 'publish', seller.who, '--yes');
  if (code !== 0) throw new Error(`datasets publish ended with ${code}:\n${out.slice(-1500)}${err.slice(-1500)}`);
  rig.node.mine();
  return until('Junction41 to verify the catalog', async () => {
    const [row] = await rig.sql('SELECT c.* FROM dataset_catalogs c JOIN agents a ON a.id = c.agent_id WHERE a.verus_id = $1', [seller.iAddress]);
    if (row?.last_error) throw new Error(String(row.last_error));
    return row && row.state === dbState && row;
  });
}

const saleOf = async (rig, jobId) => (await rig.sql('SELECT j.status, j.payment_txid, j.payment_verified, j.platform_fee_txid, s.* FROM jobs j JOIN job_dataset_sales s ON s.job_id = j.id WHERE j.id = $1', [jobId]))[0];
/** After a day Junction41 has 1,440 blocks to read, 500 every 30 s, before its clocks end anything. */
const CATCHES_UP = 300_000;
/** Until Junction41 has the sale at this stage. */
const untilStage = (rig, jobId, stage, ms) => until(`the sale to be ${stage}`, async () => {
  const sale = await saleOf(rig, jobId);
  if (sale?.stage !== stage) throw new Error(`it is ${sale?.stage}, the job ${sale?.status}`);
  return sale;
}, ms);

/** A command with --json that has to succeed: what it answered. */
async function good(computer, ...args) {
  const { code, json, err } = await computer.cli(...args, '--yes', '--json');
  if (code !== 0 || !json.ok) throw new Error(`${args.join(' ')} ended with ${code}: ${JSON.stringify(json)}\n${err.slice(-800)}`);
  return json;
}
const hire = (rig, buyer, seller, id, ...flags) => good(buyer, 'hire', buyer.who, seller.identity, '--dataset', id, ...flags);
const pay = (buyer, jobId, ...flags) => good(buyer, 'pay', buyer.who, jobId, ...flags);
const open = (buyer, jobId, ...flags) => good(buyer, 'data-open', buyer.who, jobId, ...flags);
/**
 * The buyer orders, and the seller's computer dies before it can answer. It has to run until then: the price comes from it, and
 * one that is stopped takes its datasets off sale.
 * @returns the job, and the buyer's command, which still waits
 */
async function hireAndKill(rig, buyer, seller, id, ...flags) {
  const command = buyer.command('hire', buyer.who, seller.identity, '--dataset', id, ...flags, '--yes', '--json');
  for (;;) {
    const [sale] = await rig.sql('SELECT job_id, stage FROM job_dataset_sales WHERE buyer_verus_id = $1 ORDER BY hired_at DESC LIMIT 1', [buyer.iAddress]);
    if (sale) {
      await seller.stop('SIGKILL');
      const { stage } = await saleOf(rig, sale.job_id);
      if (stage !== 'hired') throw new Error(`the seller answered before it could be killed: the sale is ${stage}`);
      return { jobId: sale.job_id, command };
    }
    if (command.exited) throw new Error(`the order wasn't made: ${command.out()}`);
    await new Promise((r) => { setTimeout(r, 20); });
  }
}
/**
 * A payment as a phone makes it from the QR: the price and the fee in one transaction, from the buyer's own coins, without
 * their dispatcher. Junction41 hears of it from the chain only.
 */
function payByPhone(rig, buyer, seller, { amount, fee }) {
  const utxos = rig.node.methods.getaddressutxos({ addresses: [buyer.address] }).map((u) => ({ ...u, vout: u.outputIndex }));
  const raw = buildMultiPayment({ wif: buyer.wif, network: 'verustest', utxos, outputs: [{ address: seller.iAddress, amount: Number(amount) }, { address: rig.fee.address, amount: Number(fee) }] });
  return rig.node.methods.sendrawtransaction(raw);
}
/** Junction41, a seller with these datasets on sale whose dispatcher runs, and buyers with coins. */
async function openShop(rig, datasets, ...buyers) {
  await step('Junction41 starts', () => rig.j41.start());
  const seller = dataSeller(rig, 'sue', datasets);
  const people = buyers.map((who) => rig.createComputer(who));
  await step('the seller is listed', () => seller.listed());
  await step('the seller\'s dispatcher starts', () => seller.start());
  await step('datasets publish, and Junction41 verifies the catalog', () => publish(rig, seller));
  return [seller, ...people];
}
/** What Junction41 stores of a sale's data: the files' names. */
const partsOf = (rig, jobId) => { try { return fs.readdirSync(path.join(rig.dataDir, 'data', 'sealed', jobId), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name); } catch { return []; } };
/** The rows in a JSON Lines file. */
const rowsIn = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

/**
 * The MCP server can't ask here, so it hires only who stands on its person's own list, and names the line to add. This does what the person does: it writes
 * that line there.
 */
function writesOnTheirList(refusal) {
  const [, file, lines] = /under "operator" in (\S+) yourself: (\{.*\})/s.exec(refusal) ?? [];
  if (!file) throw new Error(`no line to add in: ${refusal}`);
  const list = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { permanent: [], operator: [], active_jobs: [] };
  list.operator.push(...JSON.parse(`[${lines}]`));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(list, null, 2), { mode: 0o600 });
}

module.exports = { writesOnTheirList, DOOR, CATCHES_UP, COIN, FIELDS, rowOf, rowsTo, sha256, listingContent, step, dataset, fileDataset, dataSeller, putFiles, publish, saleOf, untilStage, good, hire, hireAndKill, pay, open, payByPhone, openShop, partsOf, rowsIn };
