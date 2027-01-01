'use strict';
/**
 * A skill for sale in a sealed hire: the buyer and the seller of sealed-purchase-scene.js, and beside them what Junction41 says of skills (skillWorld of skill-buyer.js).
 * The seller's own program answers and delivers. `skills`, `page`, `sha256`, `zip`, `run` and `json` are as in skillShop, which stays for the skills that cost nothing.
 */
const { createPurchaseScene, SELLER } = require('./sealed-purchase-scene');
const { LISTING } = require('./sealed-sale-scene');
const { skillWorld, PLATFORM } = require('./skill-buyer');
const { needsOf } = require('./skills');
const { packFolder } = require('../../src/skills/package');

/** What Junction41 answers about skills. Undefined: it is about something else. */
async function skillsSay(skills, { at, url, raw }) {
  const [, kind, seller, id] = url.pathname.slice(1).split('/').map(decodeURIComponent);
  if (kind !== 'skills') return undefined;
  try {
    if (!seller) return { body: { data: [...skills.pages.values()].map((all) => { const { needs: _, filesSha256, files, freeAt, results, warning, says, ...card } = all.at(-1); return card; }), nextCursor: null } };
    if (seller === 'withdrawn') return { data: await skills.client.getWithdrawnSkills() };
    if (at === 'POST /v1/skills/results') return { data: await skills.client.postSkillResult(JSON.parse(raw)) };
    const edition = url.searchParams.get('edition');
    return { data: edition ? await skills.client.getSkillEdition(seller, id, Number(edition)) : await skills.client.getSkill(seller, id) };
  } catch (e) { return { status: e.statusCode ?? 500, code: e.code ?? 'BROKEN' }; }
}

/**
 * @param {string} folder - what is sold as `get-weather`
 * @param {{price?: string|null, needs?: object, make?: Function, scene?: object}} [o] - `price` null: it costs nothing; `make`: what makes the scene, createPurchaseScene; `scene`: its options; the rest
 *   stands on the page
 */
async function sealedSkillShop(t, folder, { price = '0.5', needs = {}, make = createPurchaseScene, scene = {}, ...over } = {}) {
  const pack = packFolder(folder, { needs: needsOf(needs) });
  if (!pack.ok) throw new Error(pack.message);
  const x = await make(t, { datasets: [{ id: 'get-weather', pack, needs: needsOf(needs), wholePrice: price ?? '0.5' }], listing: { ...LISTING, name: 'Skills', description: 'Skills for an AI.' }, ...scene });
  const skills = skillWorld(t);
  /** Its next edition on the page, with the list of them on the seller's VerusID. The seller's program goes on with the one of before. */
  const put = (id, from, more = {}) => {
    const is = skills.sell(id, from, { seller: SELLER, needs, ...(price && { free: false, freeAt: null, wholePrice: { amount: price, currency: 'VRSCTEST' } }), ...over, ...more });
    x.relist({ catalog: JSON.parse(Buffer.from(Object.values(skills.onChain.get(SELLER).contentmultimap)[0][0], 'hex'))[0].catalog });
    return is;
  };
  const { page, zip, sha256 } = put('get-weather', folder);
  x.chain[PLATFORM] = { identityaddress: PLATFORM, name: 'agentplatform', parent: x.s.identity.parent, primaryaddresses: [skills.platform.address], minimumsignatures: 1, flags: 0, contentmultimap: {} };
  x.j41.identities.set(PLATFORM, x.chain[PLATFORM]);
  x.beside = (req) => (req.at === `GET /v1/agents/${SELLER}` ? { data: { id: SELLER, name: 'shop', qualifiedName: 'shop.agentplatform@', kind: 'skill', status: 'active', ...x.readsNow() } } : skillsSay(skills, req));
  const shop = { x, skills, put, page, zip, sha256, seller: SELLER, dir: x.dir };
  shop.run = async (args, { stdin = '', env = {}, ...o } = {}) => {
    const { status, ...is } = await x.run(['skill', ...args], { typed: stdin, env, ...o });
    return { ...is, code: status };
  };
  shop.json = async (args, o) => {
    const is = await shop.run([...args, '--json'], o);
    try { return { ...is, said: JSON.parse(is.stdout) }; } catch { throw new Error(`no JSON: ${is.stdout}\n${is.stderr}`); }
  };
  return shop;
}

module.exports = { sealedSkillShop };
