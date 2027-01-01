'use strict';
/**
 * The form of what a server answers: which fields there are, and of what type, without a single value. `shapeOf` makes it, `both` puts two of them together (a list has
 * the form of all its entries), and `notIn` says what one answer has that the other form doesn't know: a field, or a type of it.
 */
const isForm = (s) => typeof s === 'object';
const wordsOf = (s) => (typeof s === 'string' ? s.split('|') : []);

function shapeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return { '[]': value.map(shapeOf).reduce(both, null) };
  if (typeof value !== 'object') return typeof value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, shapeOf(value[k])]));
}

/** A field that is an object once and null at another time is written {"…": …, "?": "null"}. */
function both(a, b) {
  if (a === null || a === undefined) return b;
  if (b === null || b === undefined) return a;
  if (!isForm(a) && !isForm(b)) return [...new Set([...wordsOf(a), ...wordsOf(b)])].sort().join('|');
  if (!isForm(a)) return both({ '?': a }, b);
  if (!isForm(b)) return both(a, { '?': b });
  return Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].sort().map((k) => [k, both(a[k], b[k])]));
}

/** @returns {string[]} each as `sale.price: string, and only null there` */
function notIn(mine, real, at = '') {
  if (mine === null || mine === undefined) return [];
  if (!isForm(mine)) {
    const known = isForm(real) ? wordsOf(real['?']) : wordsOf(real);
    return wordsOf(mine).filter((w) => !known.includes(w)).map((w) => `${at}: ${w}, and there ${known.join('|') || 'an object'}`);
  }
  if (!isForm(real)) return [`${at}: an object, and there ${real}`];
  return Object.entries(mine).flatMap(([k, s]) => {
    if (k === '?') return notIn(s, real, at);
    if (Object.hasOwn(real, k)) return real[k] === null ? [] : notIn(s, real[k], `${at}${at && '.'}${k}`);
    return [`${at}${at && '.'}${k}: isn't there`];
  });
}

/** One name for all requests of a kind: `GET /v1/jobs/:id`. */
const routeOf = (method, path) => `${method} ${path.split('?')[0]
  .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, ':id').replace(/\/i[1-9A-HJ-NP-Za-km-z]{33}(?=\/|$)/g, '/:who').replace(/\/[0-9a-f]{64}(?=\/|$)/g, '/:hash')
  .replace(/\/sealed\/\d+\/parts\/\d+$/, '/sealed/:round/parts/:no').replace(/^(\/v1\/services\/)[^/]+/, '$1:id').replace(/^(\/v1\/skills\/:who\/).+/, '$1:id')}`;

/** A job says something else to each side at each step, so each has a form of its own; a list of them is as many jobs. [name, answer] */
function named({ method, path, by, answer }) {
  const route = routeOf(method, path);
  const { data } = answer ?? {};
  const isJob = (j) => typeof j?.sale?.stage === 'string' || (typeof j?.jobHash === 'string' && typeof j.status === 'string');
  const one = (j) => [`a job for its ${by}, ${j.status}${j.sale ? `, ${j.sale.stage}` : ''}`, j];
  if (isJob(data)) return [one(data)];
  if (Array.isArray(data) && data.length > 0 && data.every(isJob)) return data.map(one);
  return [[route, answer]];
}

/** Requests that aren't about a hire, or whose answers are held against real ones elsewhere (real-answers.test.js). */
const ELSEWHERE = /^\w+ \/(v1\/(identity|keys|tx|me\/identity|reviews)|auth|chain)\b|\/(witness|payment-address|keys)$/;

/** Everything that the stand-in answers while `t` runs, by request and side. `url()`: its addresses; `buyer`: the VerusID that the buyer is signed in as */
function listen(t, url, buyer) {
  const seen = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (to, init = {}) => {
    const answer = await fetch(to, init);
    const at = String(to?.url ?? to);
    if (answer.ok && url().some((u) => at.startsWith(u)) && /json/.test(answer.headers.get('content-type') ?? '')) {
      const path = at.replace(/^https?:\/\/[^/]+/, '');
      const by = JSON.stringify(init.headers instanceof Headers ? [...init.headers] : init.headers ?? {}).includes(buyer) ? 'buyer' : 'seller';
      seen.push({ method: init.method ?? 'GET', path, by, answer: await answer.clone().json() });
    }
    return answer;
  };
  t.after(() => { globalThis.fetch = fetch; });
  return seen;
}

/** What a stand-in answered, by name, and what of it the real server didn't: `real` is its form by the same names. */
function notThere(seen, real) {
  const mine = {};
  for (const one of seen) for (const [name, answer] of ELSEWHERE.test(`${one.method} ${one.path}`) ? [] : named(one)) mine[name] = both(mine[name], shapeOf(answer));
  const others = Object.entries(mine).flatMap(([name, shape]) => (real[name] ? notIn(shape, real[name]).map((is) => `${name}: ${is}`) : [`${name}: the server wasn't asked this`]));
  return { mine, others };
}

module.exports = { ELSEWHERE, shapeOf, both, notIn, notThere, named, listen };
