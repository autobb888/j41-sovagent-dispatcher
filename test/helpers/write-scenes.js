'use strict';
/**
 * Every way in which this program writes on a sovagent's identity, from the command's own function to the broadcast, with the
 * golden key, one identity and fixed inputs. What each one sends is stored in test/fixtures/signing-goldens.json (`writes`),
 * made on the code before these functions took a key handle. They take one now. The file changed once since, when an update began to
 * pay for its content: only the change and the signatures became others (22 December 2026).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Transaction, networks } = require('@bitgo/utxo-lib');
const { PARENTS, keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { makeSubDD, VDXF_KEYS, buildAgentContentMultimap, removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { inspectChainSalesStatus } = require('../../src/buyer-allowlist');
const { decodeIdentityScriptHex } = require('../../src/identity-update');
const { runListingTerms } = require('../../src/access-contract-terms');
const { expectedStatusMessage } = require('../../src/availability');
const { runDatasetsPublish } = require('../../src/datasets-cli');
const { entriesOf } = require('../../src/offers');
const { runListingPause, shouldWriteChainActiveOnActivate } = require('../../src/listing-pause');
const { runProfilePublish } = require('../../src/profile-publish');
const { writeReputationTallyAdditions } = require('../../src/reputation-tally-inbox');
const { runServicePrice } = require('../../src/service-price');
const { runServiceRemove } = require('../../src/service-remove');
const { keyOf } = require('./key-of');
const g = require('./signing-goldens');
const { contentOf } = require('./offer-chain');
const { identityOfTx, realIdentityData, utxosFor } = require('./real-identity');

const ME = 'iKMJPS92zhgrS5Zia5CigCFcRdDxFjqJCY'; // `golden`, as it stands in junction41()
const TIP = 1371134;
const LISTING = { name: 'Code review', description: 'Reads your code.', category: 'development', turnaround: '1 hour', status: 'active', serviceType: 'agent', pricing: [{ currency: 'VRSCTEST', amount: '1.5' }] };
const MODEL = { name: 'duskseek', description: 'A model.', status: 'active', serviceType: 'api-endpoint', pricing: [{ currency: 'VRSCTEST', amount: '0.1' }] };
const DATA = { name: 'Orchard data', description: 'Harvests.', status: 'active', serviceType: 'dataset', pricing: [{ currency: 'VRSCTEST', amount: '0' }] };
const TERMS = { modes: ['pass'], termOptions: [{ days: 30, passPrice: '20' }], capacity: { maxContracts: 10, maxConcurrent: 8 }, tokenizer: 'j41-utf8-4', fairUse: { dailyUnits: 100000 } };
const ORCHARD = { id: 'orchard-2026', file: 'data/orchard.json', title: 'Orchard 2026', description: 'Apples of 2026.', edition: 1, fields: [{ name: 'name', type: 'string' }, { name: 'color', type: 'string' }], price: { currency: 'VRSCTEST', amount: '0.5' } };

const keys = { address: g.GOLDEN_ADDRESS };
/** The names of a tally and its prose on an identity with the old key names. */
const [TALLY, PROSE] = ['record.reviewTally', 'record.reviewProse'].map((name) => keyAddress(name, 'verustest', 'before'));
/** What stands on the identity of all scenes, under the old key names. */
const HELD = {
  [VDXF_KEYS.agent.status]: [makeSubDD(VDXF_KEYS.agent.status, 'active')],
  [VDXF_KEYS.agent.description]: [makeSubDD(VDXF_KEYS.agent.description, 'made up')],
  [VDXF_KEYS.agent.services]: [makeSubDD(VDXF_KEYS.agent.services, JSON.stringify([LISTING, MODEL, DATA]))],
};

/**
 * Junction41 for one write: it says what is on chain, and keeps what is broadcast. `mines`: that is in a block at once. `kind`: the name stands below the parent
 * of that kind, and `updates` ([{ height, contentmultimap }], the last one in place of `content`) is what was written on it so far.
 */
function junction41(sent, content = HELD, { mines = false, kind, updates } = {}) {
  let data = realIdentityData(updates ? updates.at(-1)?.contentmultimap ?? {} : content, keys, { name: 'golden', blockHeight: TIP - 900, parent: PARENTS.find((p) => p.kind === kind)?.verustest });
  const now = decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson();
  const history = updates?.map(({ height, contentmultimap }) => ({ height, identity: { ...now, contentmultimap } })) ?? [];
  const counts = updates ? contentOf(history) : contentOf([{ height: TIP + 1, identity: now }]);
  if (counts) data.content = counts;
  const me = kind ? now.identityaddress : ME;
  return {
    getIdentityRaw: async () => ({ data: structuredClone(data) }),
    getIdentityHistory: async () => ({ data: { history: history.length ? structuredClone(history) : [{ height: data.blockHeight, identity: structuredClone(data.identity) }] } }),
    getUtxos: async () => utxosFor(keys),
    getChainInfo: async () => ({ blockHeight: TIP }),
    broadcast: async (hex) => {
      sent.push(hex);
      if (!mines) return { txid: 'cd'.repeat(32) };
      const tx = Transaction.fromHex(hex, networks.verustest);
      const identity = identityOfTx(hex);
      const content = contentOf([{ height: TIP + 1, identity }]);
      data = { identity, blockHeight: TIP + 1, prevOutput: { txid: tx.getId(), vout: 0, value: 0, scriptHex: tx.outs[0].script.toString('hex') }, ...(content && { content }) };
      return { txid: tx.getId() };
    },
    getTxStatus: async (txid) => ({ txid, confirmations: !mines || txid === data.prevOutput.txid ? 1 : 0 }),
    refreshAgent: async () => ({}),
    getMyServices: async () => ({ data: updates ? entriesOf(data).map(({ pricing, currency, ...e }, i) => ({ id: `s-${i}`, ...e, currency: pricing?.[0].currency ?? currency, price: pricing?.[0].amount, source: 'chain' })) : [LISTING, MODEL].map((s, i) => ({ id: `s-${i}`, name: s.name, serviceType: s.serviceType, currency: 'VRSCTEST', status: 'active', source: 'chain' })) }),
    checkMyDatasetCatalog: async () => ({ ok: true }),
    getDatasets: async () => ({ data: [] }),
    acceptInboxItem: async () => ({}),
    request: async (_how, url) => {
      const o = { status: new URL(url, 'http://j41').searchParams.get('status'), timestamp: Math.floor(Date.now() / 1000), nonce: 'n-1' };
      return { data: { ...o, signer: me, message: expectedStatusMessage({ agent: me, ...o }) } };
    },
  };
}

/** A folder of a sovagent for `fn`, which is gone afterwards. */
async function inFolder(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'writes-'));
  try { return await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** `o` is what they all take: Junction41, the key handle, whose identity it is, and when a transaction expires. */
const scenes = {
  'a listing': (o) => inFolder((agentDir) => runProfilePublish({
    ...o, agentDir, additions: buildAgentContentMultimap({ name: 'golden', type: 'autonomous', description: 'made up, new words' }, [{ name: 'Translation', description: 'Any text.', price: 2, currency: 'VRSCTEST', category: 'writing', turnaround: '1 hour' }]),
  })),
  'a price': (o) => runServicePrice({ ...o, serviceId: 's-0', priceRaw: '2.25', turnaround: '2 hours' }),
  'a removal': (o) => runServiceRemove({ ...o, name: 'duskseek' }),
  'terms': (o) => runListingTerms({ ...o, name: 'duskseek', raw: TERMS }),
  'a pause': (o) => runListingPause({ ...o, agent: { authenticate: async () => {} }, iAddress: ME, paused: true, onChain: true, inspectChainSalesStatus, shouldWriteChainActiveOnActivate }),
  'a dataset': (o) => inFolder((agentDir) => {
    for (const folder of ['data', 'datasets']) fs.mkdirSync(path.join(agentDir, folder));
    fs.writeFileSync(path.join(agentDir, 'datasets', 'row-salt.key'), Buffer.alloc(32, 7), { mode: 0o600 });
    fs.writeFileSync(path.join(agentDir, ORCHARD.file), JSON.stringify({ items: [{ name: 'Elstar', color: 'red' }, { name: 'Boskoop', color: 'brown' }] }));
    fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify({ kind: 'data', datasets: [ORCHARD] }));
    return runDatasetsPublish({ ...o, agentDir, now: () => new Date('2026-12-14T00:00:00.000Z') });
  }),
  'a tally': (o) => writeReputationTallyAdditions({ [TALLY]: ['7b2276223a317d'], [PROSE]: ['7b2270223a317d'] }, { id: 'in-1', type: 'reputation_tally' }, o),
  'profile fields, by the SDK': (o) => removeAndRewriteVdxfFields({ keyHolder: o.key, agent: { client: o.client }, identityName: 'golden.agentplatform@', fieldsToUpdate: { profileWebsite: 'https://example.com' } }),
};
const WRITES = Object.keys(scenes);

/**
 * Runs one, with the golden key or another handle, on that content: { sent: what was broadcast, answer: what the function gave, or { threw } }.
 * `answers`: what Junction41 says of the identity, made from the truth.
 */
async function write(kind, key = keyOf({ wif: g.goldenWif() }), content = HELD, answers = (data) => data) {
  const sent = [];
  const said = { log: console.log, warn: console.warn };
  const sold = process.env.J41_CONTRACT_MODES;
  console.log = console.warn = () => {};
  process.env.J41_CONTRACT_MODES = 'pass';
  const client = junction41(sent, content);
  const { getIdentityRaw } = client;
  client.getIdentityRaw = async () => ({ data: answers((await getIdentityRaw()).data) });
  try {
    const answer = await scenes[kind]({ client, key, verusId: ME, expiryForIdentity: (tip) => tip + 200 }).catch((e) => ({ threw: e }));
    return { sent, answer };
  } finally {
    Object.assign(console, said);
    if (sold === undefined) delete process.env.J41_CONTRACT_MODES; else process.env.J41_CONTRACT_MODES = sold;
  }
}

module.exports = { WRITES, write, junction41, HELD, ME, PROSE, TALLY };
