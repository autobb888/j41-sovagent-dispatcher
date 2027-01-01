'use strict';
/** Whoever gets skills: what Junction41 says of one, the signed list of the withdrawn ones, and the keys of whoever signed. Nothing reaches a network. */
const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { platformIAddressOf } = require('@junction41/sovagent-sdk/dist/identity/platform-identity.js');
const { SAYS, buildPackageResult, isScript, scriptsFirst, withdrawnList } = require('@junction41/sovagent-sdk/sovskills');
const { buildCatalog } = require('../../src/dataset-catalog');
const { hexOf, packFolder } = require('../../src/skills/package');
const { hashes } = require('../../src/sovdata-hashes');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { testKey } = require('./real-identity');
const { newFolder, needsOf } = require('./skills');

const NETWORK = 'verustest';
const PLATFORM = platformIAddressOf(NETWORK);
const SELLER = 'iTesterAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const DAY = '2026-12-20';
/** An hour ago: where a text is dated. */
const EARLIER = Math.floor(Date.now() / 1000) - 3600;

/** What stands on the VerusID of a seller whose catalog has this fingerprint, as a node shows it. */
const namesCatalog = (catalog, over = {}) => ({ [keyAddress('agent.services', NETWORK)]: [
  Buffer.from(JSON.stringify([{ name: 'Skills', serviceType: 'dataset', catalog, status: 'active', pricing: [{ currency: 'VRSCTEST', amount: '0' }], ...over }])).toString('hex'),
] });
/** The catalog that has these pages in it. Its titles are plain: only Junction41 can show one that a catalog wouldn't have. */
const catalogOf = (pages) => buildCatalog(pages.map(({ datasetId, description, kind, rows, bytes, fields, fileName, mediaType, edition: { number, sha256 }, free, wholePrice, format, licence, needs, filesSha256 }) => ({
  datasetId, title: datasetId, description, kind, rows, bytes, fields, fileName, mediaType, edition: { number, date: DAY, sha256 }, format, licence, needs, filesSha256, status: 'active', ...(free ? { free } : { wholePrice }),
}))).bytes;

const signed = (text, { wif }, who) => signDatahashOffline({ wif, signerIAddress: who, datahashHex: hexOf(Buffer.from(text)), blockHeight: 1000, network: NETWORK });

/**
 * A pretended Junction41 for one buyer: `client`, `checkIdentity`, and what a test may change. `sell(id, folder, over)` puts a skill
 * up as Junction41 shows it; `withdraw(...)` writes the next list; `asked` has the names of the calls that came. `publish(seller)` makes the seller's
 * own catalog out of the pages as they are now, and puts its fingerprint on their VerusID (`onChain`, which `chain` reads). `from(zip)` is the
 * seller's computer: it gives that catalog, and these bytes for everything else.
 */
function skillWorld(t) {
  const platform = testKey();
  const dir = newFolder(t, 'skill-buyer-');
  const pages = new Map();
  const world = { dir, platform, pages, asked: [], keys: new Map([[PLATFORM, platform]]), no: 0, list: [], signedAt: EARLIER, catalogs: new Map(), onChain: new Map() };
  world.publish = (seller = SELLER) => {
    const bytes = catalogOf([...pages.values()].map((all) => all.at(-1)).filter((p) => p.seller === seller));
    world.catalogs.set(seller, bytes);
    world.onChain.set(seller, { identityaddress: seller, flags: 0, contentmultimap: namesCatalog(hexOf(bytes)) });
  };
  world.chain = {
    describe: () => ({ reason: 'no node is named' }),
    getIdentityNow: async (who) => { const identity = world.onChain.get(who); return identity ? { iAddress: who, identity, state: { revoked: (identity.flags & 0x8000) !== 0 } } : null; },
    getContentNow: async () => null,
  };
  world.from = (zip) => async (address) => { const seller = /\/j41\/datasets\/([^/]+)\/catalog\.json$/.exec(address)?.[1]; return seller ? world.catalogs.get(seller) : zip; };
  world.sign = () => {
    const { text, no, list } = withdrawnList({ network: NETWORK, no: world.no, list: world.list, ts: world.signedAt + world.no }, hashes);
    world.answer = { no, list, text, signature: signed(text, platform, PLATFORM) };
  };
  world.sign();
  world.withdraw = (sha256, reason = 'harmful') => { world.no += 1; world.list.push({ sha256, reason, day: DAY }); world.sign(); };
  const notThere = (code) => { throw Object.assign(new Error(code), { statusCode: 404, code }); };
  const pageOf = (seller, id) => pages.get(`${seller}/${id}`) ?? notThere('SKILL_NOT_FOUND');
  const answers = {
    getWithdrawnSkills: async () => world.answer,
    getSkill: async (seller, id) => structuredClone(pageOf(seller, id).at(-1)),
    getSkillEdition: async (seller, id, edition) => {
      const page = pageOf(seller, id).find((p) => p.edition.number === edition) ?? notThere('EDITION_NOT_FOUND');
      return structuredClone({ ...page, sellerVerusId: seller, withdrawn: null });
    },
  };
  world.client = Object.fromEntries(Object.entries(answers).map(([name, f]) => [name, async (...args) => { world.asked.push(name); return f(...args); }]));
  world.checkIdentity = async (who) => {
    const key = world.keys.get(who);
    return key ? { ok: true, state: { primaryaddresses: [key.address], minimumsignatures: 1, revoked: false, atHeight: 1000, height: 900 } } : { ok: false, reason: 'chain_mismatch' };
  };
  world.sell = (id, folder, { needs = {}, format, seller = SELLER, ...over } = {}) => {
    const pack = packFolder(folder, { needs: needsOf(needs), ...(format && { format }) });
    if (!pack.ok) throw new Error(pack.message);
    const key = `${seller}/${id}`;
    const before = pages.get(key) ?? [];
    const page = {
      seller, sellerName: 'shop.agentplatform@', datasetId: id, title: 'Get weather', description: 'Says the weather of a place.', kind: 'package', format: format ?? 'skill-md', licence: 'MIT',
      serviceId: 'svc-skill', free: true, wholePrice: null, pricing: null, catalogState: 'verified', rows: 0, bytes: pack.bytes, fields: [], fileName: `${id}.zip`, mediaType: 'application/zip',
      edition: { number: before.length + 1, date: '2026-12-20T10:00:00.000Z', sha256: pack.sha256, rowsRoot: null }, needs: needsOf(needs), filesSha256: pack.list.sha256,
      files: scriptsFirst(pack.list.files).map((f) => ({ ...f, isScript: isScript(f.path) })), freeAt: `https://shop.example.com/j41/skills/${seller}/${id}/${before.length + 1}/package.zip`,
      found: { nothing: 0, warnings: 0 }, results: [], warning: null, says: { notLookedAt: SAYS.notLookedAt, laterEditions: 'You get this edition. A later one isn\'t included.' }, ...over,
    };
    pages.set(key, [...before, page]);
    world.publish(seller);
    return { page, zip: pack.zip, sha256: pack.sha256 };
  };
  return world;
}

/** What somebody signed about a package, as Junction41 hands it out. */
function resultOf(sha256, who, key, { result = 'warning', reason = result === 'warning' ? 'takes' : null } = {}) {
  const text = buildPackageResult({ network: NETWORK, package: sha256, result, reason, report: null, ts: EARLIER });
  return { signer: who, result, reason, report: null, signedAt: EARLIER, text, signature: signed(text, key, who) };
}

/**
 * The same over HTTP, for the program itself: the pretended Junction41 of sale-buyer.js has a skill for sale at `price`, or for nothing.
 * `skills` is a skillWorld, `run(args, o)` starts the program, and `sold` has what the seller sends for an order. `serveFree()` opens the seller's computer
 * for a free one, and names it on the page.
 */
async function skillShop(t, folder, { price = '0.5', needs = {}, ...over } = {}) {
  const { setUp, run, READY_BY } = require('./sale-buyer');
  const { deliverBytes, release } = require('./sale-world');
  const world = await setUp(t);
  const skills = skillWorld(t);
  const seller = world.agent.iAddress;
  const shop = { world, skills, seller, sold: null };
  const put = (id, from, more = {}) => {
    const is = skills.sell(id, from, { seller, needs, ...(price && { free: false, freeAt: null, wholePrice: { amount: price, currency: 'VRSCTEST' } }), ...over, ...more });
    world.j41.shelf.set(`${seller}/${id}`, { view: is.page, listedAs: 'Skills', size: async () => ({ rows: is.page.rows, bytes: is.page.bytes }) });
    shop.sold = is.zip;
    world.identities.add({ iAddress: seller, address: world.agent.address }, { contentmultimap: skills.onChain.get(seller).contentmultimap });
    return is;
  };
  shop.put = put;
  Object.assign(shop, put('get-weather', folder));
  world.identities.add({ iAddress: PLATFORM, address: skills.platform.address });
  world.j41.ordered = (job) => { void deliverBytes(world, job, shop.sold, { payBy: Date.parse(READY_BY) }).then(() => { if (shop.isPaid) release(job); }); };
  world.j41.before = async (what, id, _, body, req) => {
    if (what === 'agent') return { data: { id, verusId: id, name: 'shop', qualifiedName: 'shop.agentplatform@', kind: 'skill', status: 'active' } };
    const { pathname, searchParams } = new URL(req.url, 'http://loopback');
    const parts = pathname.split('/').slice(1).map(decodeURIComponent);
    if (parts[1] === 'datasets' && parts.length === 4 && skills.pages.has(`${parts[2]}/${parts[3]}`)) return { status: 404, code: 'DATASET_NOT_FOUND' }; // it gives skills apart
    if (parts[0] !== 'v1' || parts[1] !== 'skills') return undefined;
    try {
      if (parts.length === 2) return { data: [...skills.pages.values()].map((all) => { const { needs: _, filesSha256, files, freeAt, results, warning, says, ...card } = all.at(-1); return card; }), nextCursor: null };
      if (parts[2] === 'withdrawn') return { data: await skills.client.getWithdrawnSkills() };
      if (parts[2] === 'results') return { data: await skills.client.postSkillResult(JSON.parse(body.toString())) };
      const edition = searchParams.get('edition');
      return { data: edition ? await skills.client.getSkillEdition(parts[2], parts[3], Number(edition)) : await skills.client.getSkill(parts[2], parts[3]) };
    } catch (e) { return { status: e.statusCode ?? 500, code: e.code ?? 'BROKEN' }; }
  };
  shop.serveFree = async () => {
    const server = require('node:http').createServer((req, res) => { void skills.from(shop.zip)(req.url).then((bytes) => res.end(bytes)); }).listen(0, '127.0.0.1');
    await require('node:events').once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    shop.page.freeAt = `http://127.0.0.1:${server.address().port}/package.zip`;
  };
  shop.dir = `${world.home}/.j41/dispatcher`;
  shop.run = (args, o) => run(world, ['skill', ...args], o);
  shop.json = async (args, o) => { const is = await shop.run([...args, '--json'], o); try { return { ...is, said: JSON.parse(is.stdout) }; } catch { throw new Error(`no JSON: ${is.stdout}\n${is.stderr}`); } };
  return shop;
}

module.exports = { skillShop, namesCatalog, NETWORK, PLATFORM, SELLER, skillWorld, resultOf };
