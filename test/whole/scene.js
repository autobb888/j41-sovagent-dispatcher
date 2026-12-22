'use strict';
/** What the runs of the whole share: a seller with published datasets, a buyer with coins, and the steps of a sale. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildAgentContentMultimap } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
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
  const { code, out } = await seller.cli('datasets', 'publish', seller.who, '--yes');
  if (code !== 0) throw new Error(`datasets publish ended with ${code}:\n${out.slice(-1500)}`);
  rig.node.mine();
  return until('Junction41 to verify the catalog', async () => {
    const [row] = await rig.sql('SELECT c.* FROM dataset_catalogs c JOIN agents a ON a.id = c.agent_id WHERE a.verus_id = $1', [seller.iAddress]);
    if (row?.last_error) throw new Error(String(row.last_error));
    return row && row.state === dbState && row;
  });
}

const saleOf = async (rig, jobId) => (await rig.sql('SELECT j.status, j.payment_txid, j.payment_verified, j.platform_fee_txid, s.* FROM jobs j JOIN job_dataset_sales s ON s.job_id = j.id WHERE j.id = $1', [jobId]))[0];
/** Until Junction41 has the sale at this stage. */
const untilStage = (rig, jobId, stage, ms) => until(`the sale to be ${stage}`, async () => {
  const sale = await saleOf(rig, jobId);
  if (sale?.stage !== stage) throw new Error(`it is ${sale?.stage}, the job ${sale?.status}`);
  return sale;
}, ms);

/** The JSON lines in a purchase's folder, or a file's bytes. */
function savedIn(dir, name) {
  const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => fs.statSync(path.join(dir, f)).isFile());
  const file = files.find((f) => (name ? f.endsWith(name) : f.endsWith('.jsonl')));
  if (!file) throw new Error(`nothing saved in ${dir}: ${files.join(', ')}`);
  return fs.readFileSync(path.join(dir, file));
}

module.exports = { DOOR, COIN, FIELDS, rowOf, rowsTo, sha256, listingContent, step, dataset, fileDataset, dataSeller, putFiles, publish, saleOf, untilStage, savedIn };
