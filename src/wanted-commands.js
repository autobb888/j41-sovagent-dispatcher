'use strict';
/**
 * `j41-dispatcher wanted`: a buyer asks for data that nobody sells yet, others say that they want it too, and sellers answer with a dataset that they
 * have. A card binds nobody and costs nothing. Every word on one is somebody else's: it is printed as that, and nothing here acts on it.
 */
const { WANTED, WANTED_REPORTS, checkWantedCard } = require('@junction41/sovagent-sdk/dist/sovdata/wanted.js');
const { untrusted } = require('./untrusted');
const { createWarnings, markOrNotSaid, warningFields } = require('./warning-mark');
const { sayWhoReads } = require('./who-can-read');

const ACTIONS = {
  list: '[words]', show: '<card>', mine: '<sovagent>', post: '<sovagent>', 'me-too': '<sovagent> <card>', leave: '<sovagent> <card>',
  answer: '<sovagent> <card> <dataset>', 'take-back': '<sovagent> <card> <dataset>', report: '<sovagent> <card>',
};
const PUBLIC = ['list', 'show'];
const USAGE = Object.entries(ACTIONS).map(([action, what]) => `wanted ${action} ${what}`).join(' | ');

const refuse = (code, message) => Object.assign(new Error(message), { code, exitCode: 1 });

/** Are these the words that the action takes? */
function fits(action, words) {
  const said = ACTIONS[action];
  if (!said) return false;
  const all = said.split(' ');
  return words.length <= all.length && words.length >= all.filter((w) => w.startsWith('<')).length;
}

/** The card out of the options, or of a file with one as JSON. Junction41 checks the same again. */
function cardOf(options, readFile) {
  let raw;
  if (options.file !== undefined) {
    try { raw = JSON.parse(readFile(options.file)); } catch (e) { throw refuse('WANTED_FILE', `${options.file} can't be read as a card (${e.message}).`); }
  } else {
    const number = (text) => (/^\d+$/.test(text ?? '') ? Number(text) : text);
    raw = {
      topic: options.topic, country: options.country,
      columns: (options.column ?? []).map((c) => { const at = c.lastIndexOf(':'); return at < 0 ? { name: c, type: 'string' } : { name: c.slice(0, at), type: c.slice(at + 1) }; }),
      maxPrice: options.maxPrice, rows: number(options.rows), ...(options.freshDays !== undefined && { freshDays: number(options.freshDays) }),
      ...(options.place !== undefined && { place: options.place, placeFrom5: !options.showPlace }),
    };
  }
  const read = checkWantedCard(raw);
  if (!read.ok) throw refuse('WANTED_CARD', `${read.field ? `${read.field}: ` : ''}${read.message} Nothing was sent.`);
  return read.card;
}

/** A number or one word of Junction41, which can be anything by the time it is here. */
const plain = (v) => untrusted(v, 40);
const columnsOf = (card) => card.columns.map((c) => `${untrusted(c.name, WANTED.columnName)} (${plain(c.type)})`).join(', ');
const placeOf = (card) => (card.placeHidden ? `${plain(card.country)}, and a place that is hidden` : [plain(card.country), untrusted(card.place, WANTED.place)].filter(Boolean).join(', '));
/** What a card asks for. */
const cardLines = (card, coin) => [
  `  Where:    ${placeOf(card)}`,
  `  Columns:  ${columnsOf(card)}`,
  `  Rows:     ${plain(card.rows)}${card.freshDays === null ? '' : `, no older than ${plain(card.freshDays)} days`}`,
  `  Pays:     up to ${untrusted(card.maxPrice, 40)} ${untrusted(card.currency ?? coin, 20)} for one row`,
];
const asking = (card) => `${plain(card.asked)} ${card.asked === 1 ? 'asks' : 'ask'}${card.askedBought ? `, ${plain(card.askedBought)} of them bought here before` : ''}, ${plain(card.answers)} ${card.answers === 1 ? 'answer' : 'answers'}`;
const headOf = (card) => `${untrusted(card.id, 60)}  "${untrusted(card.topic, WANTED.topic)}"  ${asking(card)}${card.state === 'open' ? `, until ${untrusted(card.endsOn, 10)}` : `, ${plain(card.state)}`}`;

/** One card with its answers. */
function pageLines(card, coin) {
  const lines = [headOf(card), ...cardLines(card, coin)];
  if (card.you?.ask) lines.push('  You ask on this card.');
  for (const { fit, dataset: d } of card.offers) {
    const not = [
      ...(fit.missing.length ? [`without ${fit.missing.map((n) => untrusted(n, WANTED.columnName)).join(', ')}`] : []),
      ...(fit.price === 'fits' ? [] : [`price: ${plain(fit.price)}`]), ...(fit.age === 'fits' ? [] : [`age: ${plain(fit.age)}`]), ...(fit.rows === 'fits' ? [] : ['fewer rows']),
    ];
    const price = d.pricing ? `${untrusted(d.pricing.amount, 40)} ${untrusted(d.pricing.currency, 40)} for a row` : d.wholePrice ? `${untrusted(d.wholePrice.amount, 40)} ${untrusted(d.wholePrice.currency, 40)} for all of it` : 'no price';
    lines.push(
      '', `  "${untrusted(d.title, 100)}": dataset ${untrusted(d.datasetId, 60)} of ${d.sellerName ? `${untrusted(d.sellerName, 100)} (${untrusted(d.seller, 40)})` : untrusted(d.seller, 40)}, ${price}`,
      ...[markOrNotSaid(d.warningUnknown ? undefined : d.warning)].filter(Boolean).map((line) => `    ${line}`),
      `    ${not.length ? `Doesn't fit in: ${not.join('; ')}` : 'Fits the card.'}`,
    );
  }
  return lines;
}

/** A card with what Junction41 notes about each seller who answered it. */
async function withNoted(client, card) {
  const noted = await createWarnings({ client: () => client }).of(card.offers.filter(({ dataset: d }) => d.warning === undefined).map(({ dataset: d }) => d.seller));
  return { ...card, offers: card.offers.map((o) => (o.dataset.warning === undefined ? { ...o, dataset: { ...o.dataset, ...warningFields(noted.get(o.dataset.seller)) } } : o)) };
}

/**
 * One run of `wanted`. `words`: what stands behind the action, without the sovagent. Gives what `--json` prints. `confirm` is only asked before a
 * card is put up. Throws what went wrong.
 */
async function runWanted({ action, words, options, client, coin, say, readFile, confirm }) {
  const [card, dataset] = words;
  const tell = (lines) => lines.forEach((line) => say(line));
  const paged = { ...(options.cursor && { cursor: options.cursor }), ...(options.limit && { limit: Number(options.limit) }) };
  const shown = async (answer) => { const page = await withNoted(client, answer); tell(pageLines(page, coin)); return page; };
  if (action === 'list' || action === 'mine') {
    const found = action === 'mine' ? await client.myWanted(paged) : await client.listWanted({ ...(card && { q: card }), ...(options.country && { country: options.country }), ...(options.sort && { sort: options.sort }), ...paged });
    if (!found.data.length) say(action === 'mine' ? 'You ask on no card and answered none.' : 'No open card fits.');
    for (const c of found.data) tell([headOf(c), ...cardLines(c, coin), ...(c.you ? [`  You: ${[c.you.ask && 'ask', c.you.answers.length && `answered with ${c.you.answers.map((d) => untrusted(d, 60)).join(', ')}`].filter(Boolean).join(', ') || 'nothing any more'}`] : [])]);
    if (found.nextCursor) say(`More: --cursor ${untrusted(found.nextCursor, 300)}`);
    return found;
  }
  if (action === 'show') return shown(await client.getWanted(card));
  if (action === 'post') {
    const asks = cardOf(options, readFile);
    tell([`"${untrusted(asks.topic, WANTED.topic)}"`, ...cardLines(asks, coin), ...(asks.place && asks.placeFrom5 ? [`  The place stays hidden until ${WANTED.placeFrom} people ask who have bought here before. What the card says can still give it away.`] : [])]);
    sayWhoReads('wanted post', options, { say });
    say('  Others see the card from the next full hour.');
    if (!(await confirm('Put it up? It costs nothing and binds nobody.'))) throw refuse('CANCELLED', 'Nothing was put up.');
    return shown(await client.postWanted(asks));
  }
  if (action === 'me-too') return shown(await client.meTooWanted(card));
  if (action === 'answer') return shown(await client.answerWanted(card, dataset));
  if (action === 'report') {
    if (!WANTED_REPORTS.includes(options.reason)) throw refuse('WANTED_REASON', `--reason is one of: ${WANTED_REPORTS.join(', ')}.`);
    sayWhoReads('wanted report', options, { say });
    await client.reportWanted(card, options.reason);
  } else if (action === 'leave') await client.leaveWanted(card);
  else await client.takeBackWantedAnswer(card, dataset);
  say({ leave: 'You don\'t ask on this card any more.', 'take-back': 'Your answer is off the card.', report: 'Reported.' }[action]);
  return { cardId: card };
}

module.exports = { ACTIONS, PUBLIC, USAGE, cardOf, fits, runWanted };
