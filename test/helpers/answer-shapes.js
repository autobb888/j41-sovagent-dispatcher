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
  const isJob = (j) => typeof j?.sale?.stage === 'string';
  const one = (j) => [`a job for its ${by}, ${j.status}, ${j.sale.stage}`, j];
  if (isJob(data)) return [one(data)];
  if (Array.isArray(data) && data.length > 0 && data.every(isJob)) return data.map(one);
  return [[route, answer]];
}

module.exports = { shapeOf, both, notIn, named };
