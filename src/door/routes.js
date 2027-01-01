'use strict';
/**
 * The calls of the local door, under /v1/harness/, and the owner's for the same purchases, under /v1/owner/. A program sees its own
 * purchases and no others. Every answer is {data}, or {error, code} with a code of codes.js.
 */
const fs = require('node:fs');
const { pipeline } = require('node:stream');
const { harnessOf } = require('../harness-api');
const { ONCE, sats } = require('../harness-buylist');
const { doorNumber, keptFor, lengthOf } = require('../junction41-rules');
const { leastOf, listingPriceIn } = require('../listing-price');
const { isRented } = require('./access');
const { callError, isOver, OPEN, ENDS } = require('./codes');
const { feeOn, fixed, moneyOf, text: amountText } = require('./money');
const { canReview, idOf: reviewIdOf, reviewOf } = require('./reviews');
const { isLikeData, saleOf } = require('./skills');
const { readersOfPurchase, sovguardOf } = require('./terms');
const { nowOr, runByWith, warningFields } = require('../warning-mark');

const WAIT_MAX_S = doorNumber('wait');
const PAGE = doorNumber('page');
const MESSAGE_KEY = new RegExp(`^[A-Za-z0-9._:-]{1,${doorNumber('message-key')}}$`);

/** The numbers of these calls, so that no program has them a second time. Lengths are in characters. */
const LIMITS = {
  open: doorNumber('open'), waiting: doorNumber('waiting'), newInAnHour: doorNumber('new-in-an-hour'), hoursForAYes: doorNumber('yes'), hoursToOrder: doorNumber('order'), waitSeconds: WAIT_MAX_S, page: PAGE,
  rows: doorNumber('rows'), rowsMegabytes: doorNumber('rows-size'), daysKept: keptFor() / (24 * 3600_000),
  text: lengthOf('text'), purpose: doorNumber('purpose'), message: lengthOf('message'), sealedMessage: lengthOf('sealedMessage'), sendBack: lengthOf('sendBack'), dispute: lengthOf('dispute'), review: lengthOf('review'),
  idempotencyKey: doorNumber('key'), messageKey: doorNumber('message-key'),
};
/** What a seller wrote, by the call that has it: to be read, and never to be followed. `*` is all of it. The rest is this dispatcher's or Junction41's. */
const SELLERS_WORDS = {
  purchase: ['sellerName', 'listingName', 'terms.sellerSays', 'warning[].sellerSays', 'runBy.hostName', 'runBy.ownerName', 'runBy.warning[].sellerSays', 'runBy.ownerWarning[].sellerSays', 'files[].name', 'changes[].what', 'changes[].before', 'changes[].now'], // the price has them too
  messages: ['text', 'files[].name'], // of an entry whose `by` is `seller`
  files: ['*'], rows: ['*'], catalog: ['*'],
  access: ['models', 'baseUrl', 'host', 'user'], // `command` is put together here
};

/** What the program can do now, as the last part of the call. While the seller does it again it can't be disputed: only once their time for that is over, and not where that was for a complaint of the owner's. */
const nextOf = (p) => stepsOf(p).filter((step) => step !== 'dispute' || !p.redo || (p.redo.isOver && !p.redo.isOwners));
function stepsOf(p) {
  if (isOver(p.state)) return canReview(p) ? ['review'] : [];
  if (p.reason === 'owners_complaint') return ['messages'];
  const isPaid = p.paid.length > 0;
  const asks = p.asks.some((a) => !a.code) && !p.more ? ['answer'] : [];
  switch (p.state) {
    case 'pending_approval': return ['cancel'];
    case 'placed': case 'paying': return isPaid || p.todo !== 'buy' ? [] : ['cancel'];
    case 'delivered': return [...asks, ...(isRented(p.kind) ? ['access', 'accept'] : ['accept', 'send-back']), 'dispute', 'messages'];
    case 'disputed': return [...({ refund_waits: [], seller_complained: ['dispute'] }[p.reason] ?? (p.complaint ? ['withdraw'] : [])), 'messages']; // only this program's own can be taken back, and not once the seller has answered
    case 'needs_answer': return [...asks, ...(p.asks.some((a) => a.id === 'rework' && !a.isTheirs) ? [] : ['dispute']), 'messages'];
    case 'working': return p.isDone ? ['messages'] : ['messages', 'dispute'];
    default: return [...asks, ...(isPaid ? ['messages', 'dispute'] : ['cancel'])];
  }
}

/** The same for data, which has no chat and can't be sent back. What isn't what was ordered can only be disputed. */
function nextOfData(p) {
  const all = nextOf(p).filter((n) => n !== 'messages' && n !== 'send-back');
  if (p.reason === 'data_wrong') return all.filter((n) => n !== 'accept');
  return p.files.length && p.offer.rows !== null && !p.isFile ? [...all, 'rows'] : all;
}

/** A purchase for its program. `warning`: what is noted about its seller. `runBy`: who runs the seller for its owner, with what is noted about both. */
function view(p, files, warning, runBy) {
  const o = p.offer ?? {};
  const isData = isLikeData(p.kind);
  return {
    id: p.id, kind: p.kind, seller: p.seller, sellerName: o.sellerName ?? null, listingId: p.listingId, listingName: o.listingName ?? null,
    ...(isData ? { datasetId: p.datasetId, ...(p.whole ? { whole: true } : { question: p.question }) } : {}),
    state: p.state, reason: p.reason ?? null, cause: p.cause ?? null, version: p.version, jobId: p.jobId, next: isData ? nextOfData(p) : nextOf(p),
    price: o.price ?? null, fee: o.fee ?? null, total: o.total ?? null, currency: o.currency ?? null, maxTotal: p.maxTotal, spent: p.spent, sealed: o.sealed ?? null, sovguard: sovguardOf(p), readers: readersOfPurchase(p),
    ...(runBy ? { runBy } : {}), terms: o.terms ?? null, ...warningFields(warning), ...(p.state === 'pending_approval' && p.changes?.length ? { changes: p.changes } : {}),
    asks: p.asks.map((a) => ({ askId: a.id, what: a.what, amount: a.amount, total: feeOn(a.amount), currency: a.currency, ...(a.tokens === undefined ? {} : { tokens: a.tokens }), ...(a.code ? { code: a.code } : {}) })),
    files: files.list(p), reviewUntil: p.reviewUntil, ...(p.notHereSince ? { notHereSince: p.notHereSince } : {}), ...(p.redo ? { disputeFrom: p.redo.from } : {}), deliverySignedAt: p.deliverySignedAt, review: reviewOf(p), createdAt: p.createdAt, updatedAt: p.updatedAt, endedAt: p.endedAt ?? null, ...(p.expiresAt ? { expiresAt: p.expiresAt } : {}),
  };
}

/** What a call is refused with goes out whole, also where nobody could be asked (503). */
const guard = (fn) => async (ctx) => {
  try {
    const is = await fn(ctx);
    return is === undefined || is.status ? is : { status: 200, body: is };
  } catch (e) {
    if (!e.status || !e.code) throw e;
    const { retryAfter } = e.more ?? {};
    return { status: e.status, headers: retryAfter ? { 'Retry-After': String(retryAfter) } : {}, body: { error: e.message, code: e.code, ...e.more } };
  }
};
const numberOf = (url, name, { least = 0, most = Infinity, or }) => {
  const raw = url.searchParams.get(name);
  if (raw === null) return or;
  const n = Number(raw);
  if (!/^\d{1,15}$/.test(raw) || n < least) throw callError('bad_request', `${name} is a whole number from ${least}`);
  return Math.min(n, most);
};
/** `text` of a body. `what`: which of the texts it is, for how long it can be. */
function wordsOf({ text } = {}, what) {
  const most = lengthOf(what);
  if (typeof text !== 'string' || !text.trim() || text.length > most) throw callError('bad_request', `text is needed, with at most ${most} characters`);
  return text;
}

/** One file of a purchase, as it lies on the disk. The name goes along as text, and never as a path. */
function sendFile(res, f) {
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream', 'Content-Length': f.size, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'X-J41-Sha256': f.sha256,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`,
  });
  pipeline(fs.createReadStream(null, { fd: f.fd }), res, () => {}); // closes the file too when the program breaks it off
}

/** Rows as they stand in the data: read and written again, a long number would be another one. */
function sendRows(res, { lines, ...at }) {
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(`{"data":{"rows":[${lines.join(',')}],${JSON.stringify(at).slice(1)}}`);
}

/** What a catalog entry adds for a purchase through the door. No seller is asked anything for it. */
function purchaseOf(entry, listing, { kinds, coin }) {
  const no = (reason) => ({ available: false, reason, price: null, fee: null, total: null, currency: null, takesSealedHires: null });
  if (!kinds.includes(entry.kind)) return no('kind_not_available');
  if (entry.kind === 'data') {
    const price = entry.price === null || entry.currency !== coin ? null : { price: amountText(Number(entry.price)), fee: null, total: null, currency: coin };
    return { ...no(null), available: price !== null, reason: price === null ? 'currency_not_taken' : null, ...price, per: 'row' };
  }
  if (entry.kind === 'skill') return { ...no(null), ...saleOf(entry, coin) };
  if (listing.hireable === false) return no('seller_unavailable');
  const asked = listingPriceIn(listing, coin);
  const least = asked.ok ? leastOf(listing.serviceType, asked.price, coin) : null;
  if (least === null) return no('currency_not_taken');
  return { available: true, reason: null, ...moneyOf(Number(least), coin), takesSealedHires: (isRented(entry.kind) ? listing.takesSealedOrders : listing.takesSealedHires) === true };
}

/**
 * @param {{door: object, registry: object, harnessName?: (id: string) => string|null, buylists: object, buyerAgentOf: Function, identityOf: Function, version: string, coin: string, warnings?: object, now?: () => number}} o
 *   `warnings`: createWarnings of warning-mark.js
 */
function doorRoutes({ door, registry, harnessName: nameOf = (id) => { try { return registry.get(id).name; } catch { return null; } }, buylists, buyerAgentOf, identityOf, version, coin, warnings = null, now = Date.now }) {
  const { files, program, owner } = door;
  const bothOf = (runBy) => (runBy ? [runBy.host, runBy.owner] : []);
  /** `viewOf` of each purchase, with what is noted now about its seller, and about who runs that for its owner. */
  const all = async (list, viewOf = view) => {
    const noted = await warnings?.of(list.flatMap((p) => [p.seller, ...bothOf(p.offer?.runBy)]));
    return list.map((p) => viewOf(p, files, nowOr(p.offer?.warning, noted, p.seller), p.offer?.runBy && runByWith(p.offer.runBy, noted)));
  };
  /** What it would cost, with the same. */
  const priced = async (harnessId, body) => {
    const is = await door.price(harnessId, body);
    const noted = await warnings?.of([body.seller, ...bothOf(is.runBy)]);
    return { data: { ...is, ...warningFields(nowOr(is.warning, noted, body.seller)), ...(is.runBy && { runBy: runByWith(is.runBy, noted) }) } };
  };
  const show = async (p, viewOf) => ({ data: (await all([p], viewOf))[0] });
  const mine = ({ auth, params }) => door.ofProgram(harnessOf(auth), params.id);

  /** The rules about single purchases, and what is left of each today. */
  function allowed(harnessId) {
    const today = door.spend.today(harnessId, now());
    return buylists.get(harnessId).filter((r) => r.effect === 'allow' && r.modes.includes(ONCE)).map((r) => {
      const left = sats(r.dailyCap) - BigInt(today[r.id] || '0');
      return { kind: r.kind, seller: r.seller, listing: r.listing, ...(r.dataset ? { datasetId: r.dataset } : {}), maxTotal: amountText(r.maxTotal), perDay: amountText(r.dailyCap), leftToday: fixed(left > 0n ? left : 0n) };
    });
  }

  /** Lists newest first, a page at a time: `cursor` is the last number of the page before. */
  function pageOf(list, cursor) {
    const from = cursor ? list.findIndex((p) => p.id === cursor) + 1 : 0;
    if (cursor && !from) throw callError('bad_request', 'No such cursor');
    const page = list.slice(from, from + PAGE);
    return { page, next: list.length > from + PAGE ? page.at(-1).id : null };
  }
  const wantedOf = (url) => {
    const state = url.searchParams.get('state');
    if (state !== null && state !== 'open' && ![...OPEN, ...ENDS].includes(state)) throw callError('bad_request', 'state is open, or one state');
    return (p) => state === null || (state === 'open' ? !isOver(p.state) : p.state === state);
  };

  const step = (run) => guard(async (ctx) => show(await run(mine(ctx), ctx.body ?? {})));
  const endNowOf = ({ endNow = false }) => {
    if (typeof endNow !== 'boolean') throw callError('bad_request', 'endNow is true or false: it ends the use of a computer or a model at once');
    return endNow;
  };

  const routes = [
    {
      method: 'GET', path: '/v1/harness/about', handler: guard(({ auth }) => {
        const id = harnessOf(auth);
        const buyer = buyerAgentOf(id);
        return { data: { door: door.door, version, program: { id, name: registry.get(id).name ?? null }, buysAs: buyer ? identityOf(buyer) : null, currency: coin, kinds: door.kinds(), allowed: allowed(id), limits: { ...LIMITS, ...door.limits() }, sellersWords: SELLERS_WORDS } };
      }),
    },
    { method: 'POST', path: '/v1/harness/purchases/price', handler: guard(({ auth, body }) => priced(harnessOf(auth), body)) },
    { method: 'POST', path: '/v1/harness/purchases', handler: guard(async ({ auth, body }) => show(await door.place(harnessOf(auth), body))) },
    {
      method: 'GET', path: '/v1/harness/purchases', handler: guard(async ({ auth, url }) => {
        const id = harnessOf(auth);
        const wanted = wantedOf(url);
        const { page, next } = pageOf(door.book.list((p) => p.harnessId === id && wanted(p)), url.searchParams.get('cursor'));
        return { data: await all(page), next };
      }),
    },
    {
      method: 'GET', path: '/v1/harness/purchases/:id', handler: guard(async (ctx) => {
        const p = mine(ctx);
        const wait = numberOf(ctx.url, 'wait', { most: WAIT_MAX_S, or: 0 });
        await door.book.whenLater(p.id, numberOf(ctx.url, 'since', { or: p.version }), wait * 1000);
        return show(mine(ctx));
      }),
    },
    { method: 'GET', path: '/v1/harness/purchases/:id/files', handler: guard(async (ctx) => ({ data: await door.filesOf(mine(ctx)) })) },
    {
      method: 'GET', path: '/v1/harness/purchases/:id/files/:no', handler: guard(async (ctx) => { sendFile(ctx.res, await door.fileOf(mine(ctx), ctx.params.no)); return undefined; }),
    },
    { method: 'GET', path: '/v1/harness/purchases/:id/access', handler: guard(async (ctx) => ({ headers: { 'Cache-Control': 'no-store' }, status: 200, body: { data: await program.access(mine(ctx)) } })) },
    {
      method: 'GET', path: '/v1/harness/purchases/:id/messages', handler: guard(async (ctx) => {
        const p = mine(ctx);
        if (isLikeData(p.kind)) throw callError('wrong_state', `${p.kind === 'skill' ? 'A skill' : 'Data'} has no chat`);
        return { data: await program.messages(p, numberOf(ctx.url, 'after', { or: 0 })) };
      }),
    },
    {
      method: 'POST', path: '/v1/harness/purchases/:id/messages', handler: guard(async (ctx) => {
        const p = mine(ctx);
        if (!MESSAGE_KEY.test(String(ctx.body?.messageKey ?? ''))) throw callError('bad_request', 'messageKey is 1 to 100 letters, digits, dots, colons, dashes or underscores');
        if (isLikeData(p.kind)) throw callError('wrong_state', `${p.kind === 'skill' ? 'A skill' : 'Data'} has no chat`);
        return { data: await program.say(p, ctx.body.messageKey, wordsOf(ctx.body, p.offer?.sealed ? 'sealedMessage' : 'message')) };
      }),
    },
    {
      method: 'POST', path: '/v1/harness/purchases/:id/answer', handler: step((p, body) => {
        if (typeof body.askId !== 'string' || typeof body.yes !== 'boolean') throw callError('bad_request', 'askId is one of asks, and yes is true or false');
        return program.answer(p, body.askId, body.yes);
      }),
    },
    {
      method: 'POST', path: '/v1/harness/purchases/:id/accept', handler: step((p, body) => program.accept(p, endNowOf(body))),
    },
    { method: 'POST', path: '/v1/harness/purchases/:id/send-back', handler: step((p, body) => program.sendBack(p, wordsOf(body, 'sendBack'))) },
    { method: 'POST', path: '/v1/harness/purchases/:id/dispute', handler: step((p, body) => program.dispute(p, wordsOf(body, 'dispute'), body)) },
    { method: 'POST', path: '/v1/harness/purchases/:id/withdraw', handler: step((p, body) => program.withdraw(p, endNowOf(body))) },
    { method: 'POST', path: '/v1/harness/purchases/:id/cancel', handler: step((p) => program.cancel(p)) },
    {
      method: 'POST', path: '/v1/harness/purchases/:id/review', handler: step((p, body) => {
        if (!Number.isInteger(body.rating) || body.rating < 1 || body.rating > 5) throw callError('bad_request', 'rating is a whole number from 1 to 5');
        return program.review(p, { rating: body.rating, ...(body.text === undefined ? {} : { text: wordsOf(body, 'review') }) });
      }),
    },
    ...(door.rows ? [{
      method: 'GET', path: '/v1/harness/purchases/:id/rows', handler: guard(async (ctx) => { sendRows(ctx.res, await door.rows(mine(ctx), { offset: numberOf(ctx.url, 'offset', { or: 0 }), limit: numberOf(ctx.url, 'limit', { least: 1, or: undefined }) })); return undefined; }),
    }] : []),
  ];

  const ofOwner = (p, ...more) => ({ ...view(p, ...more), buyerAgent: p.buyerAgent, harness: { id: p.harnessId, name: nameOf(p.harnessId) }, text: p.text, purpose: p.purpose, ruleId: p.ruleId, paid: p.paid, ...(p.fault && { fault: p.fault }), ...(p.review && { review: { id: reviewIdOf(p), ...reviewOf(p), text: p.review.text } }) });
  routes.push(
    {
      method: 'GET', path: '/v1/owner/purchases', handler: guard(async ({ url }) => {
        const { page, next } = pageOf(owner.list(wantedOf(url)), url.searchParams.get('cursor'));
        return { data: await all(page, ofOwner), next, unreadable: door.book.damaged() };
      }),
    },
    { method: 'GET', path: '/v1/owner/purchases/:id', handler: guard(({ params }) => show(owner.get(params.id), ofOwner)) },
    { method: 'POST', path: '/v1/owner/purchases/:id/cancel', handler: guard(async ({ params }) => show(await owner.cancel(params.id), ofOwner)) },
    { method: 'POST', path: '/v1/owner/purchases/:id/raise', handler: guard(async ({ params, body }) => show(await owner.raise(params.id, body?.maxTotal), ofOwner)) },
  );
  return routes;
}

module.exports = { doorRoutes, purchaseOf, view, nextOf };
