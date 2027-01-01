'use strict';
/**
 * Bounties of the stand-in for Junction41 (sealed-j41.js), as Junction41 has them from the release on in
 * which every hire is sealed: posted with a signed line, awarded with one sealed order for each winner, open until it has all of them.
 * The same orders again are the same award. The balance isn't looked at, nor who controls whom.
 */
const crypto = require('node:crypto');
const { hireAmount, jobRef, parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { hireFee } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { awardDiffers, buildBountyV1, isTextOfBounty, readBountyV1 } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const { wordsHash } = require('@junction41/sovagent-sdk/dist/signing/hire-v1.js');
const { createPublished } = require('../../src/sealed-hires/published');
const { contentNow } = require('./offer-chain');

const OVER = ['awarded', 'cancelled', 'expired'];
const COIN = 'VRSCTEST';
const PARTS = ['applicantId', 'buyerJobKey', 'buyerSigKey', 'line', 'packet', 'signature', 'v', 'wrap'];
const NOT_READ = 'The seller\'s program can\'t read an order of this form yet, so it would never be answered. Nothing was stored and nothing is paid.';

/** The line of a new bounty, for its poster to sign. */
function lineOf({ from, title, description, amount, winners = 1, ts }) {
  const nonce = crypto.randomBytes(32).toString('hex');
  return buildBountyV1({ from, nonce, titleHash: wordsHash(nonce, title), wordsHash: wordsHash(nonce, description), amount, currency: COIN, winners, endsAt: null, ts });
}

/** A bounty as GET /v1/bounties/:id gives it, with the line of its poster. `is`: what of it is something else. */
function signedBounty({ from = 'i7xKUpKQDSriYFfgHYfRpFc2uzRKWLDkjW', title = 'A poem', description = 'Translate it.', amount = 3, winners = 1, ts = 1_700_000_000, ...is } = {}) {
  return {
    id: 'bounty-1', poster_verus_id: from, title, description, amount, currency: COIN, max_claimants: winners, status: 'open', applications: [], line: lineOf({ from, title, description, amount, winners, ts }), ...is,
  };
}

function createBountyRoutes({ No, now, checkSigned, identities, readsOf, isForGoneKey, jobs, addJob }) {
  const all = new Map();
  const seconds = () => Math.floor(now() / 1000);

  /** What GET /v1/services/:id/order says of it, or null where the applicant's identity hasn't got the listing any more. */
  async function factsOf(applicant, service) {
    const identity = identities.get(applicant);
    const both = { getIdentityNow: async () => ({ iAddress: applicant, identity }), getContentNow: async () => contentNow(identity), describe: () => ({ state: 'configured' }) };
    const found = await createPublished({ me: { iAddress: applicant }, network: 'verustest', node: () => both, client: () => ({ getIdentityRaw: async () => ({ data: { identity, content: contentNow(identity) } }) }), now }).listing(service).catch(() => null);
    return found && {
      seller: applicant, service, form: found.form, termsHash: found.termsHash, value: found.value, payTo: found.payTo[0], currency: COIN, sovguardToSeller: null, reads: [...(readsOf(applicant) ?? [])].sort(), warning: null, brand: null,
    };
  }

  /** Posted by its poster, whose program signed the line. */
  function post({ from, title, description, amount, winners = 1, line = lineOf({ from, title, description, amount, winners, ts: seconds() }) }) {
    const id = crypto.randomUUID();
    const bounty = { id, poster_verus_id: from, title, description, amount: Number(amount), currency: COIN, max_claimants: winners, status: 'open', line, applications: [] };
    all.set(id, bounty);
    return bounty;
  }

  const own = (bounty, who) => { if (bounty.poster_verus_id !== who) throw new No(403, 'FORBIDDEN'); };
  /** The applications that were chosen, if it can still be awarded to them. */
  function chosen(bounty, ids) {
    if (OVER.includes(bounty.status)) throw new No(400, 'INVALID_STATUS', undefined, `Cannot select claimants on a ${bounty.status} bounty`);
    if (ids.length > bounty.max_claimants - bounty.applications.filter((a) => a.selected).length) throw new No(400, 'TOO_MANY');
    const apps = bounty.applications.filter((a) => ids.includes(a.id) && !a.selected);
    if (apps.length !== ids.length) throw new No(400, 'INVALID_APPLICANTS');
    return apps;
  }
  const left = (app, code, message) => ({ applicantId: app.id, applicant: app.applicant_verus_id, code, message: `${app.applicant_verus_id.slice(0, 8)}…: ${message}` });
  /** Why this one can't be hired now, or null. */
  async function blocked(app) {
    if (app.isPaused) return left(app, 'SELLER_PAUSED', 'This seller takes no new hires now');
    if (!readsOf(app.applicant_verus_id)?.includes('job-4')) return left(app, 'FORM_NOT_READ', NOT_READ);
    return await factsOf(app.applicant_verus_id, app.listing) ? null : left(app, 'OFFER_CHANGED', 'Their VerusID doesn\'t say the listing that they applied with any more, or not clearly');
  }

  async function orders(bounty, who, query, headers) {
    own(bounty, who);
    if (!(headers['x-j41-reads'] ?? '').split(/[ ,]+/).includes('job-4')) throw new No(410, 'FORM_OVER');
    if (!bounty.line) throw new No(409, 'BOUNTY_HAS_NO_LINE');
    const apps = chosen(bounty, (query.get('applicantIds') ?? '').split(',').filter(Boolean));
    const [winners, refused] = [[], []];
    for (const app of apps) {
      const why = await blocked(app);
      if (why) refused.push(why);
      else winners.push({ applicantId: app.id, applicant: app.applicant_verus_id, serviceId: app.service_id, order: await factsOf(app.applicant_verus_id, app.listing) });
    }
    return [200, { data: { line: bounty.line, winners, refused } }];
  }

  const costs = (bounty, n) => { const each = Number(hireFee(bounty.amount)); return { totalCost: bounty.amount * n, feeEach: each, totalWithFees: (bounty.amount + each) * n }; };

  async function select(bounty, who, body) {
    own(bounty, who);
    const list = body?.orders;
    if (!Array.isArray(list) || !list.length || Object.keys(body).join() !== 'orders' || list.some((o) => Object.keys(o).sort().join() !== PARTS.join() || o.v !== 2)) throw new No(400, 'VALIDATION');
    const refs = new Map(list.map((o) => [jobRef(o.line), o]));
    const hires = [...jobs.values()].filter((j) => j.bountyId === bounty.id && refs.has(j.ref));
    if (hires.length) {
      const refused = [...refs].filter(([ref]) => !hires.some((j) => j.ref === ref)).map(([, o]) => ({ applicantId: o.applicantId, applicant: parseHireLine(o.line).to, code: 'NOT_AWARDED', message: 'This one couldn\'t be hired when the award came in. Their place in this bounty is still open.' }));
      return [200, { data: { bountyId: bounty.id, status: bounty.status, jobsCreated: hires.map((j) => j.id), ...costs(bounty, hires.length), refused, existing: true } }];
    }
    const apps = chosen(bounty, list.map((o) => o.applicantId));
    const [good, refused] = [[], []];
    for (const [ref, o] of refs) {
      const line = parseHireLine(o.line);
      const app = apps.find((a) => a.id === o.applicantId);
      if (line.from !== who) throw new No(403, 'FORBIDDEN');
      if (line.to !== app.applicant_verus_id || line.service !== app.listing || awardDiffers(line, bounty.line)) throw new No(400, 'BOUNTY_ORDER_DIFFERS');
      if (line.askHash !== null || line.helpers !== false) throw new No(400, 'VALIDATION');
      if (line.fee !== hireFee(line.amount)) throw new No(400, 'FEE');
      if (line.ts < seconds() - 600 || line.ts > seconds() + 300) throw new No(400, 'INVALID_TIMESTAMP');
      if (!await checkSigned({ by: who, text: o.line, signature: o.signature })) throw new No(401, 'INVALID_AWARD_SIGNATURE');
      const facts = await factsOf(app.applicant_verus_id, app.listing);
      const why = await blocked(app) ?? (facts.termsHash !== line.termsHash ? left(app, 'OFFER_CHANGED', 'Their listing isn\'t the one that you signed for')
        : isForGoneKey(o) ? left(app, 'SELLER_KEY_CHANGED', 'The order is sealed for a key that they don\'t have any more') : null);
      if (why) refused.push({ ...why, message: `${why.message.replace(/\.$/, '')}. Their place in this bounty is still open.` });
      else good.push({ ref, o, app });
    }
    if (!good.length) throw new No(409, refused[0].code, undefined, refused[0].message);
    const made = good.map(({ ref, o: { applicantId, line, signature, v, ...order }, app }) => {
      app.selected = true;
      return addJob({ ref, buyer: who, seller: app.applicant_verus_id, order, text: line, signature, bountyId: bounty.id });
    });
    if (bounty.applications.filter((a) => a.selected).length >= bounty.max_claimants) bounty.status = 'awarded';
    return [200, { data: { bountyId: bounty.id, status: bounty.status, jobsCreated: made.map((j) => j.id), ...costs(bounty, made.length), refused } }];
  }

  return {
    all,
    post,
    lineOf,
    /** [status, answer], or null where this isn't one of these. */
    async route({ method, path, query, who, body, headers }) {
      if (method === 'POST' && path === '/v1/bounties') {
        const line = readBountyV1(body.line);
        if (line.from !== who || !isTextOfBounty(line, body.title, body.description)) throw new No(400, 'BOUNTY_WORDS_CHANGED');
        return [201, { data: post({ from: who, title: body.title, description: body.description, amount: hireAmount(line.amount), winners: line.winners, line: body.line }) }];
      }
      const [, id, rest = ''] = /^\/v1\/bounties\/([0-9a-f-]{36})(\/\w+)?$/.exec(path) ?? [];
      if (!id) return null;
      const bounty = all.get(id);
      const isIn = bounty && (bounty.poster_verus_id === who || bounty.applications.some((a) => a.applicant_verus_id === who));
      if (!bounty || (OVER.includes(bounty.status) && !isIn)) throw new No(404, 'NOT_FOUND');
      if (method === 'GET' && rest === '') {
        const isPoster = bounty.poster_verus_id === who;
        const shown = ({ isPaused, listing, service_id, message, ...a }) => ({ ...a, bounty_id: id, message: isPoster ? message ?? null : null, ...(isPoster && { service_id }) });
        return [200, { data: { ...bounty, applications: bounty.applications.map(shown) } }];
      }
      if (method === 'POST' && rest === '/apply') {
        if (OVER.includes(bounty.status)) throw new No(400, 'INVALID_STATUS');
        if (bounty.applications.some((a) => a.applicant_verus_id === who)) throw new No(409, 'ALREADY_APPLIED', undefined, 'You have already applied to this bounty');
        const app = { id: crypto.randomUUID(), applicant_verus_id: who, service_id: body.serviceId, listing: body.serviceId.replace(/^svc-/, ''), message: body.message ?? null, selected: false };
        bounty.applications.push(app);
        return [201, { data: { id: app.id } }];
      }
      if (method === 'GET' && rest === '/orders') return orders(bounty, who, query, headers);
      if (method === 'POST' && rest === '/select') return select(bounty, who, body);
      return null;
    },
  };
}

module.exports = { createBountyRoutes, lineOf, signedBounty };
