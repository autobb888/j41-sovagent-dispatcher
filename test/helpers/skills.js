'use strict';
/** Folders with a skill, and packages that nobody honest would make. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { VDXF_KEYS, makeSubDD, DATA_DESCRIPTOR_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const P = require('verus-typescript-primitives');
const { runSkillPublish } = require('../../src/skills/publish');
const { catalogPathFor } = require('../../src/data-setup');
const { validateCatalog } = require('../../src/dataset-catalog');
const { runDatasetsPublish } = require('../../src/datasets-cli');
const { readEdition } = require('../../src/dataset-editions');
const { readOnChainServices } = require('../../src/onchain-listing');
const { hexOf } = require('../../src/skills/package');
const { keyOf } = require('./key-of');
const { testKey, randomZAddress, realIdentityData, identityOfTx, utxosFor } = require('./real-identity');

/** A small honest skill: it starts python3 and calls api.example.com. */
const SKILL = {
  'SKILL.md': '---\nname: get-weather\ndescription: Says the weather of a place.\n---\n\nRun `python3 scripts/get.py <place>` and say what it prints.\n',
  'scripts/get.py': 'import sys\nfrom urllib.request import urlopen\nprint(urlopen("https://api.example.com/v1/" + sys.argv[1]).read())\n',
};

const newFolder = (t, name = 'skill-') => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** @param {Record<string, string|Buffer>} files - by their path */
function folderWith(t, files) {
  const dir = newFolder(t);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const needsOf = (over = {}) => ({ programs: [], websites: [], folders: [], keys: [], ...over });

/** A value of the content map as a node gives it. */
function shown(value) {
  const u = new P.VdxfUniValue();
  u.fromBuffer(Buffer.from(value, 'hex'));
  const o = u.toJson();
  return o && o[DATA_DESCRIPTOR_KEY] ? o : value;
}

/** Somebody who sells skills, with an identity of their own, and a chain that takes each update at once. Nothing reaches a network. */
function skillSeller(t, { kind = 'skill' } = {}) {
  const K = VDXF_KEYS.agent;
  const own = testKey();
  const iAddress = P.Identity.fromJson(realIdentityData({}, own).identity).getIdentityAddress();
  const key = { ...own, iAddress };
  const dir = newFolder(t, 'skill-seller-');
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ kind }, null, 2));
  const privateaddress = randomZAddress();
  const [sent, checked] = [[], []];
  let chain = realIdentityData({ [K.displayName]: [makeSubDD(K.displayName, 'Tester')] }, key, { privateaddress });
  const client = {
    getIdentityRaw: async () => ({ data: chain }),
    getUtxos: async () => utxosFor(key),
    getChainInfo: async () => ({ blockHeight: 10 }),
    broadcast: async (hex) => {
      sent.push(hex);
      const cmm = Object.entries(identityOfTx(hex).contentmultimap).map(([k, values]) => [k, values.map(shown)]);
      chain = realIdentityData(Object.fromEntries(cmm), key, { privateaddress });
      return { txid: String(sent.length).padStart(2, '0').repeat(32) };
    },
    refreshAgent: async () => ({ ok: true }),
    checkMyDatasetCatalog: async (bytes) => { checked.push(bytes); return { ok: true }; },
  };
  const options = {
    client, key: keyOf(key), verusId: 'iTesterAAAAAAAAAAAAAAAAAAAAAAAAAAA', agentDir: dir, sellerKind: kind, listingType: 'dataset', hasSkills: async () => true,
    expiryForIdentity: (height) => height + 200,
  };
  const catalog = () => fs.readFileSync(catalogPathFor(dir));
  return {
    dir, options, sent, checked, identity: () => chain.identity,
    publish: (folder, given, over = {}) => runSkillPublish({ ...options, folder, given, ...over }),
    onSale: (id) => ({ v: JSON.parse(catalog()).v, record: validateCatalog(catalog()).datasets.find((d) => d.datasetId === id) }),
    retire: (id) => {
      const file = path.join(dir, 'agent-config.json');
      const config = JSON.parse(fs.readFileSync(file));
      config.datasets.find((d) => d.id === id).status = 'retired';
      fs.writeFileSync(file, JSON.stringify(config));
      return runDatasetsPublish(options);
    },
    copy: (id, edition) => readEdition(dir, id, edition),
    entry: () => readOnChainServices(chain).all.find((e) => e.serviceType === 'dataset'),
    catalogHash: () => hexOf(catalog()),
  };
}

/** The public door of that seller over loopback, as `start` opens it. */
async function serveSeller(t, seller) {
  const { startWebhookServer, setOrchardDoor } = require('../../src/webhook-server');
  const { createOrchardDoor } = require('../../src/dataset-door');
  const iAddress = seller.options.key.iAddress;
  setOrchardDoor(createOrchardDoor({ getJob: async () => null, secret: 'x'.repeat(32), verifyMessage: () => false, sellers: [{ iAddress, agentId: 'seller', agentDir: seller.dir }] }));
  const server = startWebhookServer(0, new Map(), () => {}, { agentConfigs: new Map(), onAccessRequest: async () => ({ ok: true }) });
  t.after(() => { setOrchardDoor(null); server.close(); server.closeAllConnections(); });
  if (!server.listening) await new Promise((resolve) => { server.once('listening', resolve); });
  return { url: `http://127.0.0.1:${server.address().port}`, iAddress };
}

module.exports = { serveSeller, skillSeller, SKILL, newFolder, folderWith, needsOf };
