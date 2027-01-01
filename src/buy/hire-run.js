'use strict';
/**
 * Hires a sovagent or buys data, once: the command `hire`, and the local door. What it does and answers is the same for both; who is
 * asked, and what is printed, comes from outside.
 */
const path = require('node:path');
const { orderKindOf } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { planHirePayment, jobAlreadyPaid, whyNotPayable } = require('../hire-pay');
const { sellerPicks, takenByNow } = require('../seller-picks');
const { payJobOnce, resumeJobPayment } = require('../hire-payment');
const { whyBlocked: whyOlderBlocks } = require('../older-payments');
const { isSameRunner, whoIsIt } = require('../hosting/who-runs');
const { HireError } = require('../sealed-hires/errors');
const { payeeOf, keepSeller, shownIdentity } = require('../seller-address');
const { createRequests, orderedBefore } = require('../hire-requests');
const { spellAnswers } = require('../job-id');
const { changeLines, changesOf, nameOnChain, offerChanged } = require('../order-facts');
const { isFormOver, saidOf } = require('../own-fault');
const { permitFor } = require('../signer/permits');
const { gateExternalSend, mayOrder } = require('../spend-policy');
const { readBefore, whyOtherTerms } = require('../terms-shown');
const { textOption } = require('../text-option');
const { untrusted } = require('../untrusted');
const { runByWith, runnerLines } = require('../warning-mark');
const { readersLine } = require('../who-can-read');
const { LATER_CODES, end, isEnd, ending, isUnwatched } = require('./ending');
const { coins, sats, withFee, sumOf, whyOver, withItsFee } = require('./max-total');
const { payDataOrder } = require('./pay-run');

/** So long it waits for the seller of a sealed hire before it pays. */
const ACCEPT_WAIT_MS = 120_000;
const LOOK_AGAIN_MS = 5000;
/** The least that can be paid, for what is asked before a price is known. */
const LEAST = '0.00000001';

/**
 * @param {object} o
 * @param {object} o.tools - this computer: its folders, keys and sessions (buyTools of cli.js)
 * @param {string} o.buyerAgentId - which sovagent of this computer buys
 * @param {string} o.seller - as it was typed: a name or an i-address
 * @param {object} o.options - as the command's. `pay` pays at once, `requestId` makes the same call again the same hire, `maxTotal` is the most
 *   that it may cost with the fee, `yes` means that nobody is asked and the spend gate decides. `listing`: { termsHash, value } of the listing
 *   that somebody said yes to before: on other terms nothing is ordered. `isForHelper`: see plan() in buyer-order.js. No command sets it
 * @param {(line: string) => void} o.say - what a person reads meanwhile
 * @param {(question: object) => Promise<boolean>} o.ask - asks a person for their yes; not called with `yes`
 * @param {(line: string) => void} [o.warn]
 * @param {boolean} [o.hasTerminal]
 * @param {boolean} [o.isOldReadable] - somebody said yes to this work while hires that Junction41 can read were made still. One that was ordered then is
 *   found and goes on. If it wasn't, nothing is ordered: it would be another hire now (OFFER_CHANGED)
 * @param {number} [o.acceptWaitMs] - so long it waits before it pays, for the seller of a sealed hire and for one who picks who can order
 * @returns {Promise<object>} never throws: {ok, code, message | what was hired}. `ordered` and `jobId` say in every failure what became of the order
 */
function runHire(o) {
  const at = {};
  return ending('HIRE_NOT_MADE', at, () => hire({ ...o, at, options: { where: [], currency: o.tools.coin, ...o.options } }));
}

async function hire({ at, tools, buyerAgentId, seller, options, say, ask, warn = () => {}, hasTerminal = false, isOldReadable = false, acceptWaitMs = Number(process.env.J41_ACCEPT_WAIT_MS) || ACCEPT_WAIT_MS, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  const { dir, agentsDir, isMainnet, unlock } = tools;
  const agentDir = path.join(agentsDir, buyerAgentId);
  at.ordered = false; // and `jobId`: what became of the order (order-outcome.js), in every failure
  // Every end carries a stable `code`, so a caller branches on that and not on prose, and the whole txid.
  const fail = (code, message, extra = {}) => end({ ok: false, code, message, ...at, ...extra });
  const confirmed = (what) => ask({ ...what, undone: 'nothing was ordered' });

  // Under --json nobody is there to answer a question, so without --yes this would wait forever rather than fail.
  if (options.json && !options.yes) {
    fail('JSON_REQUIRES_YES', '--json is non-interactive and requires --yes');
  }

  await unlock();
  tools.ensureDirs();

  if (options.amount != null && options.amount !== '') {
    const amountEarly = Number(options.amount);
    if (!Number.isFinite(amountEarly) || amountEarly <= 0) {
      fail('BAD_AMOUNT', '--amount must be a positive number');
    }
  }
  const badMost = whyOver(0n, options.maxTotal);
  if (badMost) fail(badMost.code, badMost.message);

  const keys = tools.loadAgentKeys(buyerAgentId);
  if (!keys) {
    fail('BUYER_NOT_FOUND', `Agent ${buyerAgentId} not found.`);
  }
  if (!keys.identity || !keys.key || !keys.address) {
    fail('BUYER_NOT_REGISTERED', `Agent ${buyerAgentId} is not registered — hire is a buyer identity, not a local folder.`);
  }

  const { assertHireAllowed, paymentOutputs, assertPaysJobAddress, loadSellerRecipientSet } = require('../hire.js');
  try { options.description = textOption(options, 'description'); } catch (e) { fail(e.code, e.message.replace(/^TEXT_OPTION: /, '')); }
  const agent = tools.sessionOf(keys);

  spellAnswers(agent.client);

  // What only a dataset of a catalog has: its buyer is told what a failure means for their money.
  const isSale = (options.dataset && options.dataset !== 'default') || options.where.length > 0 || options.newSince != null || options.sort != null || options.limit != null || options.whole === true;
  const { noteOrder, knownOrder, earlierRun, otherOrder, brokeOff } = require('../order-outcome');
  if (isSale) delete at.ordered; // its `step` says it
  const { I_ADDRESS_RE, planDatasetHire } = require('../dataset-hire');
  // An i-address that was typed is the seller, whatever the listing says.
  const flags = { ...options, client: agent.client, seller: I_ADDRESS_RE.test(seller) ? seller : null };
  const inWords = (e) => require('../dataset-sale-buyer').inWordsBefore(e, buyerAgentId, agentDir, flags);

  // `at` holds the job, once there is one: a failure after that names it.
  const requests = createRequests(agentDir);
  try {
    if (options.requestId !== undefined && !isSale) earlierRun(at, requests, options.requestId);
    await agent.authenticate();
    const listing = await agent.client.getAgent(seller);
    // Who the seller is, is settled here, before there is a job: every payment for it is held against this.
    const typed = await whoIsIt(seller, options, tools.chainHeightBy(agent.client));
    const { runBy } = typed;
    const notSettled = () => fail(typed.code, `${typed.message} No job was made.`, { retryable: typed.retryable });
    if (!typed.ok && (options.pay || typed.code !== 'PAY_NOT_CHECKED')) notSettled();
    const listed = listing.id || listing.verusId;
    if (typed.ok && listed !== typed.who) {
      fail('SELLER_DIFFERS', `Junction41 names another identity for ${untrusted(seller, 80)} than the Verus node, where it is ${shownIdentity(typed)}. No job was made, and nothing was paid. Type the seller's full name, like shop.agentplatform@, or the i-address.`);
    }
    let service = null;
    if (options.service) {
      service = await agent.client.getService(options.service);
    }
    const sellerKind = listing.kind || listing.listingKind || null;
    if (sellerKind === 'skill' && !options.skill) fail('DATA_NOT_HIREABLE', require('../hire.js').skillInstead(untrusted(seller, 80), options.dataset ? untrusted(options.dataset, 60) : undefined));
    let serviceType = service && (service.serviceType || service.service_type);
    const { normalizeDatasetTerms, hasDatasetFilter } = require('../dataset-terms');
    const legacyTerms = normalizeDatasetTerms({
      color: options.color, kind: options.kind, taste: options.taste, q: options.q,
    });
    const datasetHire = sellerKind === 'data' || serviceType === 'dataset' || hasDatasetFilter(legacyTerms)
      || (options.dataset != null && options.dataset !== '') || options.where.length > 0
      || options.newSince != null || options.sort != null || options.limit != null || options.whole === true;
    if (runBy && (datasetHire || (sellerKind || 'agent') !== 'agent' || (serviceType || 'agent') !== 'agent')) {
      fail('HOSTED_NOT_HERE', 'Somebody runs this sovagent for its owner. This program only orders work from such a one, no data, computer or model. Nothing was ordered.');
    }
    const isThisKind = async (name) => {
      const other = await tools.whyNotThisKind({ seller: typed.who ?? listed, name, serviceType });
      if (other) fail(other.code, other.message, { retryable: Boolean(other.retryable) });
    };
    // Data names its dataset (nothing is picked when the seller sells several), and what is asked of it in that dataset's own fields. Its listing is the service that the order names.
    let datasetPlan = null;
    if (datasetHire && options.sovguard) fail('SOVGUARD_NOT_HERE', 'Junction41\'s SovGuard can\'t look into data, so --sovguard isn\'t for it. Nothing was ordered.');
    if (datasetHire) {
      if (!typed.ok) notSettled(); // it is ordered for this seller's key, whether it is paid now or not
      flags.seller = typed.who;
      datasetPlan = await planDatasetHire(flags).catch(async (e) => ({ ok: false, code: e.code || 'HIRE_FAILED', message: e.message, ...await inWords(e) }));
      if (!datasetPlan.ok) fail(datasetPlan.code, datasetPlan.message, datasetPlan.more);
      const sold = datasetPlan.record.serviceId || null;
      if (options.service && sold && options.service !== sold) {
        fail('DATASET_SERVICE_MISMATCH', `--service ${options.service} is not the listing dataset ${datasetPlan.datasetId} is sold under (${sold}).`);
      }
      const its = service ?? (sold && await agent.client.getService(sold)); // its name on the chain is asked for
      if (!options.service && sold) {
        const pricing = datasetPlan.record.pricing || {};
        options.service = sold;
        service = { id: sold, serviceType: 'dataset', price: pricing.amount, currency: pricing.currency };
      }
      serviceType = 'dataset';
      await isThisKind(its ? nameOnChain(its) ?? null : null);
    }
    // What the listing asks in the currency of this hire. Its `price` is only the first of its prices. (Data has its own way.)
    const { leastOf, listingPriceIn, noPriceText, sameCurrency } = require('../listing-price');
    const kind = orderKindOf(serviceType || 'agent');
    const isRented = kind === 'computer' || kind === 'model';
    const asked = service && !datasetHire ? listingPriceIn(service, options.currency) : null;
    const price = asked && asked.ok ? (isRented ? leastOf(serviceType, asked.price, options.currency) : null) ?? asked.price : (service ? service.price : null);
    const gate = assertHireAllowed({
      sellerKind,
      serviceType,
      serviceId: options.service || null,
      price,
    });
    if (!gate.ok) {
      fail(gate.code, gate.message);
    }
    // An order that may be out has the price of then. Junction41 and the seller hold it against theirs.
    const wasOrdered = !datasetHire && options.requestId !== undefined && requests.read(options.requestId) !== null;
    if (asked && !asked.ok && !wasOrdered) {
      fail('CURRENCY_NOT_ACCEPTED', `Nothing was ordered: ${noPriceText(asked.why, options.currency)}. Its first price is ${untrusted(service.price, 40)} ${untrusted(service.currency, 60)}.`);
    }
    if (options.requestId !== undefined && !requests.isId(options.requestId)) fail('REQUEST_ID', '--request-id has 1 to 200 characters, without spaces. Nothing was ordered.');
    if (options.requestId !== undefined && datasetHire) fail('REQUEST_ID_NOT_USED', '--request-id isn\'t for data: the same question again finds the order that is there. Nothing was ordered.');
    // Headless mainnet payment is opt-in through its own env var, deliberately NOT --yes:
    // --yes is a general "skip the prompt" flag a script sets once and forgets, and it must
    // never be the thing that authorises real money with nobody watching. Setting this also
    // routes the send through the spend gate below.
    const headlessMainnetPay = process.env.J41_HEADLESS_MAINNET_PAY === '1';
    if (options.pay && isMainnet && options.yes && !hasTerminal && !headlessMainnetPay) {
      fail('MAINNET_TTY_REQUIRED',
        '--yes cannot skip hire payment confirmation on mainnet without a TTY. ' +
        'Set J41_HEADLESS_MAINNET_PAY=1 to authorise headless mainnet payment.');
    }

    // Whether this wallet can pay now is known before anything is ordered. Else there would be an order that stays unpaid.
    const needFreeWallet = async (more) => {
      let pending = options.force ? null : await tools.resolveWalletPending(agent.client, buyerAgentId, tools.loadWalletPending(buyerAgentId));
      if (options.wait && !options.force) {
        const deadline = now() + 180000;
        while (now() < deadline) {
          const p = planHirePayment({ pending, now: now(), force: false });
          if (p.ok) break;
          await sleep(process.env.NODE_ENV === 'test' ? 0 : LOOK_AGAIN_MS);
          pending = await tools.resolveWalletPending(agent.client, buyerAgentId, tools.loadWalletPending(buyerAgentId));
        }
      }
      const pendingPlan = planHirePayment({
        pending: tools.loadWalletPending(buyerAgentId),
        now: now(),
        force: !!options.force,
      });
      if (!pendingPlan.ok) fail(pendingPlan.code, pendingPlan.reason, more);
      // What an older version left there stops every payment while it can't be read. Better known before a job is made than after.
      const blocked = whyOlderBlocks([agentDir, path.join(dir, 'pay-jobs')]);
      if (blocked) fail(blocked.code, `${blocked.message} No job was made.`, more);
    };
    /** The same of everything that can be known of this payment: the wallet, the limits, and whether there is enough in it. Without `amount` the price isn't known yet, and what refuses even the least is found. */
    const canPay = async ({ amount: price = null, currency = tools.coin, who }) => {
      if (!sameCurrency(currency, tools.coin)) fail('PAY_CURRENCY', `This is priced in ${untrusted(currency, 40)}, and this program only pays in ${tools.coin}. Nothing was ordered.`);
      await needFreeWallet();
      if (isUnwatched(options)) { // what the limits refuse, too: a program that hears "again later" would order again each time
        const g = mayOrder({ who, amount: price ?? LEAST });
        if (!g.allowed) fail('SPEND_DENIED', `${g.reason.replace(/\.?$/, '.')} No job was made.`, { retryable: !!g.retryable });
      }
      const few = price === null ? null : await tools.walletStamps(buyerAgentId, agent.client).tooLittle?.(Number(withFee(price)));
      if (few) fail(few.code, `${few.message} Nothing was ordered.`, few.retryable ? { retryable: true } : {});
    };

    const opensHere = options.pay && datasetPlan;
    if (options.out != null && !opensHere) fail('OUT_NOT_USED', '--out is for data that is bought and paid for with one command: pass --pay too. This run ordered nothing.');
    if (options.out != null) {
      const trouble = require('../dataset-sale-open').whyNotSaved(agentDir, options.out);
      if (trouble) fail(trouble.code, trouble.message);
    }
    if (datasetPlan) {
      delete at.ordered;
      let agreed = false;
      const { buyData } = require('../dataset-sale-buyer');
      const { record, question, notes } = datasetPlan;
      if (options.description) notes.push('An order for data has no words of its own, so --description isn\'t sent. Write to the seller with: j41-dispatcher job-chat');
      const { ok, code, message, ...more } = await buyData({
        client: agent.client, sealed: tools.sealedBuyerOf(buyerAgentId, agent).buyer, keys, key: keys.key, buyerId: buyerAgentId, agentDir, record, question, notes,
        amount: options.amount, currency: options.currency, maxTotal: options.maxTotal, terms: options.terms, say, canPay: options.pay ? (price) => canPay({ ...price, who: typed.who }) : null,
        confirm: options.yes ? null : async (amountText) => { agreed = await confirmed({ amountText, pay: !!options.pay }); return agreed; },
      });
      if (!ok) fail(code, message, more);
      // It is paid once it is ready, or finds that it is paid already. Who agreed to this price just now isn't asked again.
      if (options.pay && code !== 'NOT_ORDERED') {
        return payDataOrder({ tools, agent, keys, buyerAgentId, jobId: more.jobId, options, agreed, isTold: Boolean(more.terms), opens: true, say, ask, warn, fail });
      }
      say(`${['NOT_ORDERED', 'PAYMENT_MISSING'].includes(code) ? '' : '✅ '}${message}`);
      return { ok, code, message, ...more };
    }
    // A computer costs the price of its time, and the calls of a model at least what the listing asks, so nobody has to type that.
    if (isRented && (options.amount == null || options.amount === '') && Number(price) > 0) options.amount = coins(sats(price));
    const amount = Number(options.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      fail('BAD_AMOUNT', '--amount must be a positive number');
    }

    if (service && !wasOrdered) {
      const { assertPaysListing } = require('../listing-price');
      const listed = assertPaysListing({
        serviceType: serviceType || service.serviceType || service.service_type,
        amount: options.amount,
        listedPrice: price,
      });
      if (!listed.ok) fail(listed.code, listed.message);
    }
    if (!sameCurrency(options.currency, tools.coin)) fail('CURRENCY_NOT_ACCEPTED', `A hire is paid in ${tools.coin}, and nothing else. Nothing was ordered.`);
    const over = whyOver(withFee(amount), options.maxTotal, options.currency);
    if (over) fail(over.code, `${over.message} This run ordered nothing.`, { total: over.total });
    const description = options.description || (isRented ? '' : (service && service.description) || `Hire via dispatcher (${buyerAgentId})`);
    say(`\n  Buyer:  ${keys.identity} (${buyerAgentId})`);
    say(`  Seller: ${typed.ok ? shownIdentity(typed) : `${untrusted(listing.qualifiedName || listing.name || seller, 80)} (${untrusted(listed, 60)})`}  kind=${sellerKind || 'agent'}`);
    if (!typed.ok) say('  Who that is couldn\'t be checked with a Verus node now. That is done before the job is paid.');
    if (service) say(`  Service: ${untrusted(service.id, 60)}  type=${untrusted(serviceType || 'agent', 40)}  listed=${untrusted(asked?.ok ? asked.price : price, 40)} ${untrusted(asked ? options.currency : service.currency, 60)}`);
    const sellerVerusId = typed.ok ? typed.who : listed || seller;
    // Everything is hired sealed, or not at all. Only what was ordered readable with this --request-id before goes on to its end. Who is paid for one that somebody runs, the
    // buyer's own node said, and that order names them.
    const begun = options.requestId === undefined ? null : requests.read(options.requestId);
    const ordered = begun?.order ? await orderedBefore(requests, {
      id: options.requestId, getJob: (id) => agent.client.getJob(id), onKnown: (id) => knownOrder(at, id), mine: async () => (await agent.client.request('GET', '/v1/me/jobs?role=buyer&limit=100'))?.data ?? [],
      wish: { sellerVerusId, description: description || (service && service.description) || `Hire via dispatcher (${buyerAgentId})`, amount, currency: options.currency, serviceId: options.service, ...(options.sovguard ? { sovguardEnabled: true } : {}), ...(runBy ? { paymentAddress: runBy.owner } : {}) },
    }) : null;
    if (begun?.order && !ordered) otherOrder(at); // it never got there, so nothing is ordered now
    const isReadableAgain = Boolean(ordered);
    let sealedBuyer = null;
    let sealedPlan = null;
    const planSealed = (id) => sealedBuyer.buyer.plan({
      ...(id === undefined ? {} : { requestId: id }), ...(options.isForHelper && { isForHelper: true }), kind, seller: typed.who, service: nameOnChain(service), amount: String(options.amount), currency: options.currency, text: description,
    });
    if (!isReadableAgain) {
      if (isOldReadable) throw offerChanged([]);
      if (options.sovguard) {
        fail('SOVGUARD_NOT_HERE', 'Every hire is sealed, and there --sovguard does nothing. Say who checks what comes in to you with '
          + '`j41-dispatcher sovguard <address> --key <key> --buying`, and leave --sovguard out. Nothing was ordered.');
      }
      if (!tools.sealedAreOn()) fail('NOT_SEALED', 'Every hire is sealed, and sealed hires aren\'t there on this network yet. Nothing was ordered.');
      if (!typed.ok) notSettled();
      sealedBuyer = tools.sealedBuyerOf(buyerAgentId, agent);
      sealedPlan = await planSealed(options.requestId);
      if (!sealedPlan.isSealed) throw new HireError('NOT_SEALED');
    }
    const isSealed = Boolean(sealedPlan);
    const waits = sealedPlan?.isListedOnly ? { sovguardWaiting: true } : {}; // their listing says yes for what they sell, and nobody checks what they buy: a person reads it below
    if (isSealed) tools.note({ sealed: true, sovguard: sealedPlan.sovguard, ...waits });
    if (sealedPlan) for (const line of sealedBuyer.commands.orderLines(sealedPlan, { kind: serviceType, runBy })) say(line);
    else say(`  ${readersLine({ kind: serviceType || sellerKind, runBy })}`);
    // That line names whoever runs it and its owner, so what is noted about them comes next.
    const by = runBy && runByWith(runBy, await tools.warnings.of([runBy.host, runBy.owner]));
    for (const line of runnerLines(by)) say(`  ${line}`);
    let named = sealedPlan?.listing ?? null; // the listing as it is ordered now. Null: it was ordered before
    if (named && options.listing && named.termsHash !== options.listing.termsHash) throw offerChanged(changesOf(options.listing.value, named.value));
    const wasNamed = isReadableAgain || sealedPlan?.isAgain; // it was ordered already, on the terms of then
    // A program agreed to an offer that said who runs it, or that nobody does.
    if (options.runBy !== undefined && runBy && !wasNamed && !isSameRunner(runBy, options.runBy)) throw offerChanged([]);
    if (!runBy && (named?.runBy || service?.runBy || listing.runBy)) {
      fail('PAY_NOT_CHECKED', 'Junction41 says that somebody runs this sovagent for its owner. The Verus node doesn\'t say so, or didn\'t answer, so whom to pay isn\'t sure. Nothing was ordered. Try again in a few minutes.', { retryable: true });
    }
    // What is noted about the seller: the listing brings it, and where it doesn't, Junction41 is asked.
    const noted = async () => {
      const its = service?.warning ?? listing.warning ?? service?.warning;
      return its === undefined ? (await tools.warnings.of([sellerVerusId])).get(sellerVerusId) : its;
    };
    const about = tools.warnings.aboutSeller(wasNamed ? say : () => {}); // the terms have it in their first lines
    const other = wasNamed ? null : whyOtherTerms(options.terms, named);
    if (other) fail(other.code, other.message, named ? { terms: readBefore({ service, seller: listing, facts: named, warning: await noted() }).terms } : {});
    let shown = null;
    const sayTerms = async () => {
      const warning = await noted();
      await about.tell(sellerVerusId, warning);
      shown = readBefore({ service, seller: listing, facts: named, warning });
      for (const line of shown.lines) say(line);
    };
    if (wasNamed) await about.tell(sellerVerusId, await noted());
    else await sayTerms();
    say(`  Amount: ${amount} ${options.currency}`);
    // With this --request-id there is a hire already: it isn't ordered again, and what is left is its payment. That is asked about once it is looked at.
    const jobBefore = (isReadableAgain ? ordered.job.id : sealedPlan?.isAgain && sealedPlan.jobId) || null;
    if (jobBefore) say(`  Order:  ${jobBefore}, made with this --request-id before. Nothing is ordered again.`);
    else say(`  Pay:    ${options.pay ? 'yes, as soon as the seller has taken the order' : 'no, only the order: the seller waits for the payment'}`);
    say('');

    // One that was ordered with this --request-id before may be paid by now, with the very payment that the wallet waits for. That is looked at first.
    if (options.pay && !sealedPlan?.isAgain && !isReadableAgain) {
      await canPay({ amount: options.amount, currency: options.currency, who: runBy?.owner || typed.who || listed });
    }

    let isAgreed = !!options.yes; // to the order, and with --pay to its payment
    const to = !typed.ok ? null : options.pay && runBy ? `${runBy.ownerName} (${runBy.owner}), who owns ${shownIdentity(typed)}` : shownIdentity(typed);
    const agree = async () => {
      if (options.yes) return;
      isAgreed = await confirmed({ amountText: String(options.amount), pay: !!options.pay, to });
      if (!isAgreed) end({ ok: false, code: 'CANCELLED', message: 'Cancelled.' });
    };
    if (!jobBefore) await agree();
    if (options.pay && !sealedPlan?.isAgain && !isReadableAgain) { // the first money of a VerusID that only buys comes over before anything is ordered
      const least = Number(withFee(options.amount));
      const later = await tools.walletStamps(buyerAgentId, agent.client, { say }).bring?.(least)
        .catch((e) => fail('PAY_FAILED', `${e.message} Nothing was ordered.`, e.code === 'MONEY_TOO_LITTLE' ? {} : { retryable: true }));
      if (later) fail(later.code, `${later.message} Nothing was ordered.`, { retryable: true });
    }

    noteOrder(agent.client, at);
    if (sealedPlan?.isAgain) knownOrder(at, sealedPlan.jobId);
    let job;
    let isAgain = false;
    let sealedHire = null;
    const order = async () => {
      if (isSealed) ({ hire: sealedHire, job, isAgain = false } = await sealedPlan.order());
      else ({ job, isAgain } = ordered);
    };
    try { await order(); } catch (e) {
      if (e.code !== 'OFFER_CHANGED' || !named) throw e;
      // It was changed while it was read here: what is different is shown, and it is asked again, once. Where the listing is the same, `e` says what it was: who reads the hire.
      const before = named;
      const anew = await planSealed(sealedPlan.requestId); // it is held against the price of the chain by itself
      if (!anew.isSealed) throw e;
      sealedPlan = anew;
      named = anew.listing ?? null;
      const changes = changesOf(before.value, named?.value);
      if (options.yes || options.terms !== undefined) throw changes.length ? offerChanged(changes) : e;
      say(changes.length ? '  The listing has changed just now, and nothing was ordered. What is different:' : `  ${e.message.replace(/ To order it .*$/, '')} As it is now:`);
      for (const line of changeLines(changes)) say(`    ${line}`);
      await sayTerms();
      for (const line of sealedBuyer.commands.orderLines(sealedPlan, { kind: serviceType, runBy })) say(line);
      await agree();
      await order();
    }
    Object.assign(at, { ordered: true, jobId: job.id });
    if (sealedPlan) at.requestId = sealedPlan.requestId;
    say(isAgain ? `✅ Job ${job.id} is the one that was ordered with this --request-id (status=${job.status})` : `✅ Job ${job.id} created (status=${job.status})`);
    if (typed.ok && !keepSeller(dir, job.id, { ...typed, amount, payTo: runBy?.owner })) {
      fail('PAY_OTHER_JOB', `Junction41 gave this order the number of an earlier one of yours, ${job.id}, from another seller. Nothing was paid. Don't pay for it, and tell support.`, { jobId: job.id });
    }

    // Whether it is free only its seller knows, and as long as it isn't they don't answer.
    const ifRentedOut = sealedHire && serviceType === 'gpu-rental' && job.status === 'requested'
      ? `If their computer is rented out now, your order waits until it is free, for a day at most. Nothing is paid before they have taken it. To take it back: j41-dispatcher cancel ${buyerAgentId} ${job.id}` : null;
    if (ifRentedOut) say(`   ${ifRentedOut}`);

    let txid = null;
    let outputs = [];
    let stillPending = false;
    // A sealed hire: nothing is paid before the seller has answered, and that answer and every number were checked.
    const client = sealedHire ? sealedBuyer.buyer.paying(sealedHire) : agent.client;
    if (options.pay && sealedHire) {
      say('   Waiting for the seller to take it, two minutes at most …');
      try { job = await sealedBuyer.buyer.payable(sealedHire, { waitMs: acceptWaitMs }); } catch (e) {
        if (e.code !== 'ACCEPT_PENDING' && e.code !== 'ACCEPT_UNCHECKED') throw e;
        const payIt = `j41-dispatcher pay ${buyerAgentId} ${job.id}`;
        if (e.code === 'ACCEPT_UNCHECKED') fail(e.code, `${e.message} ${sealedHire.jobId} is ordered: don't hire again, and pay it with: ${payIt}`, { ...at, retryable: true });
        fail(e.code, `The seller hasn't taken this order yet, so nothing is paid. The order stands: don't order again. Once they have taken it, pay for it with: ${payIt}   While your dispatcher runs, j41-dispatcher attention names it then.${ifRentedOut ? ` ${ifRentedOut}` : ''}`, { ...at, retryable: true });
      }
    }
    let before = null;
    if (options.pay && isAgain) {
      before = jobAlreadyPaid(job) ? { txid: job.payment.txid } : await resumeJobPayment(tools.jobPaymentParts(client, buyerAgentId, job, amount, { ledger: isUnwatched(options) }));
      if (before?.ok === false) fail(before.code, before.message, { ...at, txid: before.txid, ...(before.retryable ? { retryable: true } : {}) });
      const no = !before && whyNotPayable(job);
      if (no) fail(no.code, no.message, { ...at, status: job.status });
    }
    if (options.pay && !before && !sealedHire && sellerPicks(listing)) {
      say('   Waiting for the seller to take it, two minutes at most …');
      try { job = await takenByNow({ job, read: () => client.getJob(job.id), waitMs: acceptWaitMs, now, sleep }); } catch (e) {
        if (e.code !== 'ACCEPT_PENDING') throw e;
        fail(e.code, `${e.message} ${job.id} is ordered: don't hire again. Once the seller has taken it, pay it with: j41-dispatcher pay ${buyerAgentId} ${job.id}   While your dispatcher runs, j41-dispatcher attention names it then.`, { ...at, retryable: true });
      }
      const no = whyNotPayable(job);
      if (no) fail(no.code, no.message, { ...at, status: job.status });
    }
    if (options.pay && isAgain && !before) await needFreeWallet(at);
    if (before) {
      txid = before.txid;
      say(`✅ It is paid already (${String(txid).substring(0, 16)}…). No second payment was sent.`);
    } else if (options.pay) {
      // For the seller that was typed, whoever Junction41 says that is.
      const payee = await payeeOf({ dir, jobId: job.id, job, who: typed, height: tools.chainHeightBy(agent.client) });
      if (!payee.ok) {
        const goOn = payee.code === 'PAY_NOT_CHECKED' ? ` Do not hire again; pay it with: j41-dispatcher pay ${buyerAgentId} ${job.id}` : '';
        fail(payee.code, `Job ${job.id} is created, but not paid. ${payee.message}${goOn}`, { jobId: job.id, retryable: payee.retryable });
      }
      if (payee.note) say(`   ${payee.note}`);
      job = payee.job;
      outputs = paymentOutputs(job, amount);
      const asksMore = whyOver(sumOf(outputs), options.maxTotal, options.currency);
      if (asksMore) fail(asksMore.code, `Job ${job.id} is created, but not paid. ${asksMore.message}`, { jobId: job.id, total: asksMore.total });

      // Where nobody is asked, the spend gate stands for the question. Somebody who is asked decides for themselves: these
      // limits (1000 VRSC a payment, 3 for a job, so many in an hour) aren't for a person who reads the price and says yes.
      const autonomous = isUnwatched(options);
      assertPaysJobAddress(outputs, job);
      if (!isAgreed && !await ask({ amountText: withItsFee(outputs), pay: true, to, ordered: job.id, undone: 'nothing was paid' })) {
        end({ ...at, ok: false, code: 'CANCELLED', message: `Cancelled. Nothing was paid. ${job.id} is ordered still, and can be paid with: j41-dispatcher pay ${buyerAgentId} ${job.id}` });
      }
      let takeBack = () => {};
      if (!autonomous) takeBack = permitFor(agent, { by: 'typed', purpose: 'hire', outputs });
      else {
        // expectedRecipients comes from Junction41's lookups of the seller, and from what the Verus node said, never from job.payment.address.
        // Deriving the expected set from the value under test is what makes the existing
        // kind:'payment' check a tautology (2026-09-01 review, S6). Resolving independently
        // means a payment address the platform returned that is NOT one of the seller's own
        // on-chain addresses gets denied right here, before any money moves.
        const sellerId = typed.who;
        let payInfo = null;
        try {
          payInfo = payee.isOwner ? null : await agent.client.getAgentPaymentAddress(sellerId);
        } catch (e) {
          fail('RECIPIENT_UNRESOLVED',
            `Cannot resolve the seller's on-chain address to authorise payment: ${e.message}`,
            { jobId: job.id });
        }
        const fallback = [payee.who, payInfo && payInfo.address, payInfo && payInfo.iAddress, listing.payaddress];
        const expected = payee.isOwner ? [payee.address] : await loadSellerRecipientSet(agent.client, sellerId, fallback);
        if (!expected.length) {
          fail('RECIPIENT_UNRESOLVED',
            'No on-chain address for the seller — refusing to pay an unverifiable recipient.',
            { jobId: job.id });
        }
        const g = gateExternalSend({
          jobId: job.id,
          toAddress: job.payment && job.payment.address,
          amount,
          jobPrice: amount,
          kind: 'payment',
          expectedRecipients: expected,
        });
        if (!g.allowed) {
          fail('SPEND_DENIED', `Job ${job.id} is created, but not paid. ${g.reason.replace(/\.?$/, '.')} Do not hire again; pay it with: j41-dispatcher pay ${buyerAgentId} ${job.id}`, { jobId: job.id, retryable: !!g.retryable });
        }
        takeBack = permitFor(agent, { by: 'gate', purpose: 'hire', outputs });
      }

      let paid;
      try {
        paid = await payJobOnce({
          ...tools.jobPaymentParts(client, buyerAgentId, job, amount, { ledger: autonomous, say }),
          outputs,
          send: (onBuilt, more) => {
            assertPaysJobAddress(outputs, job); // once more, right before the money leaves
            return agent.sendMultiPayment(outputs, { onBuilt, ...more });
          },
          force: !!options.force,
        });
      } catch (e) {
        fail('PAY_FAILED', `Job ${job.id} is created, but not paid: ${saidOf(e).replace(/\.?$/, '.')} Pay it with: j41-dispatcher pay ${buyerAgentId} ${job.id}`, { jobId: job.id });
      } finally { takeBack(); }
      if (!paid.ok) {
        const unpaid = `Job ${job.id} is created, but not paid: ${paid.message} Do not hire again; pay it with: j41-dispatcher pay ${buyerAgentId} ${job.id}`;
        fail(paid.code, paid.retryable && paid.code !== 'PAY_ALREADY_SENT' ? unpaid : paid.message, { jobId: job.id, txid: paid.txid, recorded: paid.recorded, ...(paid.retryable ? { retryable: true } : {}) });
      }
      txid = paid.txid;
      at.txid = txid;
      say(`✅ Payment broadcast ${String(txid).substring(0, 16)}… (${outputs.length} output${outputs.length === 1 ? '' : 's'})`);
      if (options.wait) {
        const waited = await tools.waitWalletPendingUnlink(agent.client, buyerAgentId, {
          intervalMs: process.env.NODE_ENV === 'test' ? 0 : LOOK_AGAIN_MS,
        });
        stillPending = !waited.cleared;
        if (stillPending) {
          warn('PAY_WAIT_TIMEOUT: payment broadcast but wallet-pending.json still in flight.');
        }
      } else {
        say('   The next payment from this wallet goes out once this one has arrived: a minute or two.');
        say('   A second pay in this block will be refused (PAY_PENDING) or rejected by the network.');
      }
    } else if (isAgain && jobAlreadyPaid(job)) {
      say('   It is paid already.');
    } else if (isAgain && whyNotPayable(job)) {
      say(`   ${whyNotPayable(job).message}`);
    } else {
      say(`   Pay later: j41-dispatcher pay ${buyerAgentId} ${job.id} [--yes]`);
      say('   or from the website. Seller cannot start work until payment verifies.');
    }

    return {
      ok: true,
      code: 'HIRED',
      jobId: job.id,
      status: job.status,
      buyer: { agentId: buyerAgentId, identity: keys.identity, iAddress: keys.iAddress || null },
      seller: {
        id: sellerVerusId,
        name: (typed.ok && typed.name) || listing.qualifiedName || listing.name || null,
        kind: sellerKind || 'agent',
      },
      ...(by ? { runBy: by } : {}),
      serviceId: options.service || null,
      amount,
      currency: options.currency,
      ...(isSealed ? { sealed: true, sovguard: sealedPlan.sovguard, ...waits } : {}),
      ...(at.requestId === undefined ? {} : { requestId: at.requestId, ...(isAgain ? { isAgain: true } : {}) }),
      ...(shown ? { terms: shown.terms } : {}),
      ...about.fields(),
      paid: !!options.pay,
      txid, // FULL txid. The human line above truncates to 16 chars, which loses it entirely.
      outputs,
      ...(options.pay && options.wait ? { pending: stillPending } : {}),
    };
  } catch (e) {
    if (isEnd(e)) throw e;
    if (isSale) {
      const { code, message, more } = await inWords(e);
      fail(code, message, more);
    }
    if (e.code === 'REQUEST_ID_USED') otherOrder(at);
    if (e.code === 'OFFER_CHANGED') fail(e.code, e.message, { ...at, ...e.more });
    // hire.js throws `CODE: message` for its own refusals; keep the code rather than flattening
    // every failure to HIRE_FAILED.
    if (e.name === 'HireError' || e.name === 'SealedHireError') {
      fail(e.code, e.message, { ...at, ...(e.requestId ? { requestId: e.requestId } : {}), ...(e.why ? { why: e.why } : {}), ...(LATER_CODES.has(e.code) || e.laterMs !== undefined || [e.code, e.why].includes('SELLER_PROGRAM_TOO_OLD') ? { retryable: true } : {}) }); // a program that was started just now says it within a minute
    }
    const why = saidOf(e);
    if (isFormOver(e)) fail(e.code, why);
    const m = /^([A-Z][A-Z0-9_]+):\s*([\s\S]*)$/.exec(why);
    if (m) fail(m[1], m[2]);
    const { code, message, ...more } = brokeOff(at, why, buyerAgentId);
    return fail(code, message, more);
  }
}

module.exports = { runHire };
