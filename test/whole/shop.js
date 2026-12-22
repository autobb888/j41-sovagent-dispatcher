'use strict';
/** More datasets for serve.js: every form that can be sold, with values that are awkward to show and to save. */
const { dataset, fileDataset, rowOf, COIN } = require('./scene');

const LIMIT = 104857600;
const lines = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
const CITIES = ['Zürich', 'São Paulo', 'New York', 'Reykjavík', 'Kyōto'];

const orchards = Array.from({ length: 240 }, (_, i) => ({
  id: i + 1, city: CITIES[i % CITIES.length], kind: ['orchard', 'garden', 'field'][i % 3], area: Number((i * 0.37).toFixed(2)), open: i % 4 !== 0, since: `20${String(10 + (i % 15)).padStart(2, '0')}-0${1 + (i % 9)}-15`,
  note: i % 7 === 0 ? `A "quoted" note, with a comma;\nand a second line ${i}` : i % 11 === 0 ? '=1+2' : `Trees: ${i * 3}`,
}));

const MORE = [
  {
    ...dataset('orchards'), title: 'Orchards and gardens of five cities, with their area and opening hours', content: lines(orchards),
    description: 'Every orchard that is open to visitors.\nMeasured in spring, and checked by hand.',
    fields: [
      { name: 'id', type: 'number' }, { name: 'city', type: 'enum', values: CITIES }, { name: 'kind', type: 'enum', values: ['orchard', 'garden', 'field'] }, { name: 'area', type: 'number' },
      { name: 'open', type: 'boolean' }, { name: 'since', type: 'string' }, { name: 'note', type: 'string' },
    ],
    price: { currency: COIN, amount: '0.05' }, whole_price: { currency: COIN, amount: '7.5' },
  },
  { ...fileDataset('prices'), title: 'Prices as a table', file: 'prices.csv', file_name: 'prices.csv', media_type: 'text/csv', content: `name,price\r\n${orchards.map((o) => `"${o.city} ${o.id}",${o.area}`).join('\r\n')}\r\n` },
  { ...fileDataset('shops'), title: 'Shops as JSON', file: 'shops.json', file_name: 'shops.json', media_type: 'application/json', content: JSON.stringify(orchards.map(({ id, city }) => ({ id, city })), null, 2) },
  { ...dataset('dear', { whole_price: { currency: COIN, amount: '12' } }), title: 'A dear one', content: lines(orchards.slice(0, 20).map((_, i) => rowOf(i))) },
];

/** The most that one order can hold: as a file, and as 20,000 rows. */
function large() {
  const line = 'A line of the largest file that can be sold here.\n';
  const text = 'x'.repeat(Math.floor(LIMIT / 20_000) - 60);
  return [
    { ...fileDataset('largefile'), content: line.repeat(Math.ceil(LIMIT / line.length)).slice(0, LIMIT) },
    { ...dataset('largerows'), content: lines(Array.from({ length: 20_000 }, (_, n) => ({ ...rowOf(n), text: `${n} ${text}` }))) },
  ];
}

module.exports = { MORE, large };
