'use strict';
/**
 * Junction41 for accounts that get linked, over HTTP on this computer and asked by the SDK's own client. It does what src/brands/ there does: offers with
 * their limits, and who belongs to whom, out of what stands on each identity. Each account has a small chain of its own (offer-chain.js), and a block
 * comes for all of them at once (`mine`).
 */
const http = require('node:http');
const { Identity } = require('verus-typescript-primitives');
const { BRAND_LINK_DEEP, buildBrandLinkText, blockOfSignature, endedAt, endedIn, linksIn, writeBrandLink } = require('@junction41/sovagent-sdk/dist/brands/index.js');
const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { brandLinkSigned } = require('@junction41/sovagent-sdk/dist/signing/brand-link.js');
const { keysOfAnswer } = require('@junction41/sovagent-sdk/dist/signing/identity-signed.js');
const { keyOf } = require('./key-of');
const { movedChain } = require('./offer-chain');
const { REVIEW } = require('./offers');
const { realIdentityData, testKey } = require('./real-identity');
const { loginAnswer } = require('./signed-login');

const HEIGHT = 5000;
const at = (name) => keyAddress(name, 'verustest');
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/**
 * @param {string[]} names the accounts. The first is the main one
 * @returns the world: `accounts[name]` = { id, identity, iAddress, pair, chain, key, client }, `offers`, `asked` (each call, as "maple POST /v1/…"), and what a test
 *   sets: `aDay` (offers a day), `aPage` (members a page), `isFull` (whose inbox has no room), `revoked`, `effects[name]` (what a link costs it), `readsUpTo` (the last block that
 *   Junction41 has read), `onOffer()` (true: its answer gets lost), `onSend(name)` ('refuse', 'lose' the answer, or 'swallow' it all), `isSilent` (it doesn't say where a transaction is)
 */
async function brandWorld(names) {
  const w = { accounts: {}, offers: [], asked: [], aDay: 20, aPage: 100, isFull: new Set(), revoked: new Set(), effects: {}, readsUpTo: Infinity, onSend: () => null, onOffer: () => false, isSilent: false, more: {} };
  for (const name of names) {
    const pair = testKey();
    const iAddress = Identity.fromJson(realIdentityData({}, pair, { name }).identity).getIdentityAddress();
    w.accounts[name] = { id: name, identity: `${name}@`, iAddress, pair, chain: movedChain([REVIEW], pair, { name, height: HEIGHT }), key: keyOf({ ...pair, id: name, identity: `${name}@`, iAddress }) };
  }
  const all = Object.values(w.accounts);
  const [main] = all;
  const by = (iAddress) => all.find((a) => a.iAddress === iAddress || a.identity === iAddress);
  w.main = main;
  w.tip = () => main.chain.height;
  w.mine = (blocks = 1) => { const to = w.tip() + blocks; for (const { chain } of all) { chain.mine({ at: chain.height + 1 }); chain.mine({ at: to }); } };
  w.written = (name) => w.accounts[name].chain.held().contentmultimap[at('brand.link')] ?? [];

  const valuesOf = (a, name) => a.chain.updates.filter((u) => u.height <= w.readsUpTo).flatMap((u) => (u.identity.contentmultimap[at(name)] ?? []).map((value) => ({ value, height: u.height })));
  /** The link that this account carries, as Junction41 knows it. */
  function linkOf(a) {
    const time = linksIn(a.iAddress, valuesOf(a, 'brand.link')).times.find((x) => x.over === null && !x.dead);
    const brand = time && by(time.link.brand);
    if (!brand || endedAt(endedIn(valuesOf(brand, 'brand.ended')), a.iAddress, time.link.height) !== null) return null;
    const isDeep = w.tip() >= time.first + BRAND_LINK_DEEP;
    return { brand, member: a, is: { state: isDeep ? 'counting' : 'open', since: '2026-12-02T00:00:00Z', firstBlock: time.first, endsAtBlock: null, waitsFor: isDeep ? null : 'depth', countsFromBlock: isDeep ? null : time.first + BRAND_LINK_DEEP } };
  }
  const isOpen = (o) => o.status === 'pending';
  const shownOffer = (o, other) => ({ id: o.id, [other]: o[other].iAddress, name: o[other].identity, createdAt: '2026-12-29T10:00:00Z', expiresAt: '2026-12-30T10:00:00Z' });

  function offer(a, { member: who, signature, form }) {
    const member = by(who);
    if (!member || w.revoked.has(member.id)) throw fail(404, 'MEMBER_NOT_FOUND', 'There is no such VerusID, or it is revoked.');
    if (linkOf(a)) throw fail(409, 'BRAND_IN_BRAND', 'Your account belongs to a brand itself, so no account can belong to it. Leave that brand first.');
    if (linkOf(member)?.brand === a) throw fail(409, 'ALREADY_LINKED', `${member.identity} is linked to your brand already.`);
    const link = { v: 1, brand: a.iAddress, signature, form };
    const now = Math.floor(Date.now() / 1000);
    const keys = keysOfAnswer({ iaddress: a.iAddress, primaryAddresses: [a.pair.address], minimumSignatures: 1 }, a.iAddress, now);
    const isSigned = brandLinkSigned({ link: { ...link, height: blockOfSignature(signature, form) }, member: member.iAddress, keys, network: 'verustest', now }).ok;
    if (!isSigned) throw fail(401, 'INVALID_SIGNATURE', 'The signature doesn\'t fit this text and your VerusID.');
    let o = w.offers.find((x) => x.signature === signature && x.member === member);
    if (!o) {
      if (w.offers.filter((x) => x.brand === a && x.day === w.day).length >= w.aDay) throw Object.assign(fail(429, 'LINK_OFFERS_TODAY', `A brand can ask ${w.aDay} times a day. Go on tomorrow.`), { retryAfter: '3600' });
      if (w.isFull.has(member.id)) throw fail(409, 'LINK_OFFERS_WAITING', `${member.identity} has 20 open offers in its inbox already. It can say no to one there, or wait until one is over.`);
      for (const x of w.offers) if (isOpen(x) && x.brand === a && x.member === member) x.status = 'expired';
      o = { id: `offer-${w.offers.length + 1}`, brand: a, member, signature, status: 'pending', day: w.day, value: writeBrandLink(link) };
      w.offers.push(o);
    }
    return { id: o.id, brand: a.iAddress, member: member.iAddress, value: o.value, expiresAt: '2026-12-30T10:00:00.000Z' };
  }

  /** What Junction41 says to the one that a link is about, src/brands/offers.ts. */
  function effect(a, named, as) {
    const other = by(named);
    if (!other || w.revoked.has(other.id)) throw fail(404, 'MEMBER_NOT_FOUND', 'There is no such VerusID, or it is revoked.');
    const [brand, member] = as === 'main' ? [a, other] : [other, a];
    const { sold = 0, bought = 0, leaves = null, ends = 0, more } = w.effects[member.id] ?? {};
    return {
      main: { id: brand.iAddress, name: brand.identity }, member: { id: member.iAddress, name: member.identity }, hires: { sold, bought }, reviews: { got: 0, gave: 0 }, leaves, endsOwnBrand: ends,
      text: buildBrandLinkText({ network: 'verustest', brand: brand.iAddress, member: member.iAddress }),
      says: [
        `Your account belongs to the brand of ${brand.identity} from then on, and everybody can see it.`, 'Both of you say that these accounts belong to one owner.',
        `This many of your hires stop counting: ${sold + bought} (${sold} sold, ${bought} bought).`,
        ...(leaves ? [`You leave the brand of ${leaves.name} with this.`] : []), ...(ends ? [`Your own brand ends with this: ${ends} accounts no longer belong to one.`] : []),
      ], ...more,
    };
  }

  async function broadcast(a, { rawhex }) {
    const how = w.onSend(a.id);
    if (how === 'refuse') throw fail(400, 'TX_REJECTED', 'the network said no');
    if (how === 'swallow') return null;
    const { txid } = await a.chain.client.broadcast(rawhex).catch((e) => { throw fail(400, 'TX_REJECTED', e.message); });
    return how === 'lose' ? null : { txid };
  }
  function statusOf(txid) {
    if (w.isSilent) throw fail(502, 'RPC_ERROR', 'the node doesn\'t answer');
    const a = all.find(({ chain }) => chain.sent.includes(txid));
    if (!a) throw fail(404, 'TX_NOT_FOUND', 'No such transaction');
    return { txid, confirmations: a.chain.blocks.includes(txid) ? 1 : 0, confirmed: a.chain.blocks.includes(txid) };
  }

  const routes = [
    ['GET /v1/me/brand/links', (a, _, { q }) => {
      const mine = all.map(linkOf).filter((l) => l?.brand === a);
      const from = Number(q.get('cursor') ?? 0);
      return { data: {
        brand: ((l) => l && { id: l.brand.iAddress, name: l.brand.identity, ...l.is })(linkOf(a)), members: mine.slice(from, from + w.aPage).map((l) => ({ id: l.member.iAddress, name: l.member.identity, ...l.is })),
        offersToYou: w.offers.filter((o) => isOpen(o) && o.member === a).map((o) => shownOffer(o, 'brand')), offersByYou: w.offers.filter((o) => isOpen(o) && o.brand === a).map((o) => shownOffer(o, 'member')),
      }, nextCursor: from + w.aPage < mine.length ? String(from + w.aPage) : null };
    }],
    ['GET /v1/me/brand/links/([^/]+)/effect', (a, [who], { q }) => ({ data: effect(a, who, q.get('as')) })],
    ['POST /v1/me/brand/links', (a, _, { body }) => { const data = offer(a, body); return w.onOffer() ? null : { data }; }],
    ['GET /v1/me/inbox', (a, _, { q }) => ({ data: w.offers.filter((o) => o.member === a && o.status === q.get('status')).map((o) => ({ id: o.id, type: 'brand_link', senderVerusId: o.brand.iAddress, status: o.status, vdxfData: { [at('brand.link')]: o.value } })) })],
    ['POST /v1/me/inbox/([^/]+)/accept', (a, [id]) => { w.offers.find((o) => o.id === id && o.member === a).status = 'accepted'; return { data: { success: true } }; }],
    ['GET /v1/me/identity/raw', (a) => a.chain.client.getIdentityRaw()],
    ['GET /v1/me/identity/history', (a) => a.chain.client.getIdentityHistory()],
    ['GET /v1/tx/utxos', async (a) => ({ data: await a.chain.client.getUtxos() })],
    ['GET /v1/tx/info', () => ({ data: { blockHeight: w.tip(), chain: 'VRSCTEST' } })],
    ['GET /v1/tx/status/([^/]+)', (_, [txid]) => ({ data: statusOf(txid) })],
    ['POST /v1/tx/broadcast', async (a, _, { body }) => { const data = await broadcast(a, body); return data && { data }; }],
    ['POST /v1/agents/([^/]+)/refresh', () => ({ data: {} })],
    ['GET /v1/identity/([^/]+)/keys', (_, [who]) => {
      const a = by(who);
      if (w.revoked.has(a?.id)) throw fail(410, 'IDENTITY_REVOKED', 'Identity is revoked on chain');
      return { data: { iaddress: a.iAddress, name: a.identity, primaryAddresses: [a.pair.address], minimumSignatures: 1 } };
    }],
    ['GET /v1/version', () => ({ version: '1', commit: 'c', features: ['vdxf.key-names-v2'] })],
  ].map(([what, run]) => ({ is: new RegExp(`^${what}$`), run }));

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const { pathname, searchParams: q } = new URL(req.url, 'http://j41');
    const send = (status, answer, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(answer)); };
    const login = loginAnswer(req);
    if (login) return send(200, { data: login });
    const body = raw ? JSON.parse(raw) : {};
    if (pathname === '/auth/consent/verify') {
      const a = by(body.verusId);
      w.asked.push(`${a?.id} signs in`);
      return w.revoked.has(a?.id) ? send(401, { error: { code: 'IDENTITY_REVOKED', message: 'This VerusID is revoked on chain' } }) : send(200, { data: {} }, { 'set-cookie': `verus_session=${a.id}; Path=/` });
    }
    const a = w.accounts[/verus_session=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1]];
    const at = `${req.method} ${decodeURIComponent(pathname)}`;
    w.asked.push(`${a?.id} ${at}`);
    try {
      const more = w.more[at];
      const route = routes.find((r) => r.is.test(at));
      if (!route && !more) throw fail(404, 'NOT_FOUND', `the test has no ${at}`);
      const answer = more ? await more(a, body) : await route.run(a, route.is.exec(at).slice(1), { q, body });
      return answer === null ? req.socket.destroy() : send(200, answer);
    } catch (e) { return send(e.status ?? 500, { error: { code: e.code ?? 'INTERNAL_ERROR', message: e.message } }, e.retryAfter && { 'retry-after': e.retryAfter }); }
  });
  server.keepAliveTimeout = 600_000; // else a request of a busy machine meets a connection that is just being closed
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  w.url = `http://127.0.0.1:${server.address().port}`;
  w.close = () => { server.closeAllConnections(); server.close(); };
  /** The SDK's client, signed in as this account. */
  w.clientOf = (name) => { const client = new J41Client({ apiUrl: w.url, maxRetries: 1 }); client.setSessionToken(name); return client; };
  return w;
}

module.exports = { HEIGHT, brandWorld };
