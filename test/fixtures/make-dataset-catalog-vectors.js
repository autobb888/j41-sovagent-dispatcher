'use strict';
/**
 * Stage 2A Task 2: shared vectors for the SovData catalog validator. The dispatcher's src/dataset-catalog.js and the
 * backend's src/marketplace/dataset-catalog.ts each validate the same bytes and must give the same verdict. Both test
 * files pin the sha256 of the vectors file this writes.
 * Run: node test/fixtures/make-dataset-catalog-vectors.js > test/fixtures/dataset-catalog-vectors.json
 * (then copy the file to the backend's test/fixtures and update the sha256 both tests pin).
 */
const crypto = require('node:crypto');

const MB = 1024 * 1024;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const vectors = [];
const add = (name, bytes, expect) => {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8');
  vectors.push({ name, bytesB64: buf.toString('base64'), expect: expect.ok ? { ...expect, hash: sha(buf) } : expect });
};
// The four big cases are stored as a recipe, not as bytes (the file stays small). Both tests build the bytes the same
// way and check them against `sha256` first: gen.kind 'datasets' is {v:1, datasets: count records, the template with
// datasetId "d-<i>"}; gen.kind 'pad' is the JSON of {v:1, datasets:[template]} followed by spaces up to gen.size bytes.
const addGen = (name, gen, expect) => {
  const t = gen.template;
  const text = gen.kind === 'datasets'
    ? cat(Array.from({ length: gen.count }, (_, i) => ({ ...t, datasetId: `d-${i}` })))
    : cat([t]);
  const buf = Buffer.from(gen.kind === 'pad' ? text + ' '.repeat(gen.size - Buffer.byteLength(text)) : text, 'utf8');
  vectors.push({ name, gen, sha256: sha(buf), expect: expect.ok ? { ...expect, hash: sha(buf) } : expect });
};
const ds = (id, over) => ({
  datasetId: id,
  title: `Dataset ${id}`,
  description: 'Rows of things.',
  rows: 1200,
  bytes: 48000,
  fields: [
    { name: 'color', type: 'enum', values: ['red', 'green', 'blue'] },
    { name: 'weight', type: 'number' },
    { name: 'name', type: 'string' },
    { name: 'ok', type: 'boolean' },
  ],
  pricing: { currency: 'VRSC', amount: '0.0005' },
  status: 'active',
  ...over,
});
const cat = (datasets, v = 1) => JSON.stringify({ v, datasets });
const bad = (code) => ({ ok: false, code });
const good = (count) => ({ ok: true, count });
const one = (over) => cat([ds('alpha', over)]);

add('valid_one', cat([ds('alpha')]), good(1));
add('valid_three_terms_retired', cat([
  ds('alpha'),
  ds('beta-2', { status: 'retired', pricing: { currency: 'VRSC', amount: '12.3456' } }),
  ds('g'.repeat(48), { fields: [], rows: 0, bytes: 0, contractTerms: { modes: ['per_request'], unit: 'query', unitPrice: '0.001', capacity: { maxContracts: 10, maxConcurrent: 5 } } }),
]), good(3));
addGen('valid_1000_datasets', { kind: 'datasets', count: 1000, template: ds('x') }, good(1000));
addGen('valid_exactly_1mb', { kind: 'pad', size: MB, template: ds('alpha') }, good(1));
addGen('too_large_1mb_plus_1', { kind: 'pad', size: MB + 1, template: ds('alpha') }, bad('TOO_LARGE'));
addGen('too_many_1001', { kind: 'datasets', count: 1001, template: ds('x') }, bad('TOO_MANY'));
add('duplicate_id', cat([ds('alpha'), ds('beta'), ds('alpha')]), bad('DUPLICATE_ID'));
add('id_uppercase', one({ datasetId: 'Alpha' }), bad('BAD_RECORD'));
add('id_trailing_newline', one({ datasetId: 'alpha\n' }), bad('BAD_RECORD'));
add('id_49_chars', one({ datasetId: 'a'.repeat(49) }), bad('BAD_RECORD'));
add('id_empty', one({ datasetId: '' }), bad('BAD_RECORD'));
add('enum_65_values', one({ fields: [{ name: 'c', type: 'enum', values: Array.from({ length: 65 }, (_, i) => `v${i}`) }] }), bad('BAD_RECORD'));
add('enum_64_values_ok', one({ fields: [{ name: 'c', type: 'enum', values: Array.from({ length: 64 }, (_, i) => `v${i}`) }] }), good(1));
add('enum_value_65_chars', one({ fields: [{ name: 'c', type: 'enum', values: ['x'.repeat(65)] }] }), bad('BAD_RECORD'));
add('enum_without_values', one({ fields: [{ name: 'c', type: 'enum' }] }), bad('BAD_RECORD'));
add('fields_33', one({ fields: Array.from({ length: 33 }, (_, i) => ({ name: `f${i}`, type: 'string' })) }), bad('BAD_RECORD'));
add('field_unknown_type', one({ fields: [{ name: 'c', type: 'date' }] }), bad('BAD_RECORD'));
add('description_1000_ok', one({ description: 'd'.repeat(1000) }), good(1));
add('description_1001', one({ description: 'd'.repeat(1001) }), bad('BAD_RECORD'));
add('title_81', one({ title: 't'.repeat(81) }), bad('BAD_RECORD'));
add('rows_non_integer', one({ rows: 1.5 }), bad('BAD_RECORD'));
add('rows_negative', one({ rows: -1 }), bad('BAD_RECORD'));
add('bytes_string', one({ bytes: '10' }), bad('BAD_RECORD'));
add('status_unknown', one({ status: 'paused' }), bad('BAD_RECORD'));
add('price_off_grid', one({ pricing: { currency: 'VRSC', amount: '0.00015' } }), bad('BAD_RECORD'));
add('price_below_min', one({ pricing: { currency: 'VRSC', amount: '0.00005' } }), bad('BAD_RECORD'));
add('price_zero', one({ pricing: { currency: 'VRSC', amount: '0' } }), bad('BAD_RECORD'));
add('price_number_not_string', one({ pricing: { currency: 'VRSC', amount: 0.001 } }), bad('BAD_RECORD'));
add('contract_terms_invalid', one({ contractTerms: { modes: ['per_request'], unit: 'token', unitPrice: '0.001', capacity: { maxContracts: 10, maxConcurrent: 5 } } }), bad('BAD_RECORD'));
add('unknown_record_key', one({ extra: 1 }), bad('BAD_RECORD'));
add('bom_prefixed', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(cat([ds('alpha')]))]), bad('NOT_JSON'));
add('not_utf8', Buffer.concat([Buffer.from('{"v":1,"datasets":[],"x":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]), bad('NOT_JSON'));
add('not_json', '{"v":1,', bad('NOT_JSON'));
add('proto_key', `{"v":1,"datasets":[],"__proto__":{"a":1}}`, bad('NOT_JSON'));
add('constructor_key', `{"v":1,"datasets":[{"datasetId":"a","constructor":1}]}`, bad('NOT_JSON'));
add('version_2', cat([ds('alpha')], 2), bad('BAD_VERSION'));
add('version_missing', JSON.stringify({ datasets: [] }), bad('BAD_VERSION'));
add('datasets_not_array', '{"v":1,"datasets":{}}', bad('BAD_RECORD'));
add('duplicate_field_name', one({ fields: [{ name: 'color', type: 'string' }, { name: 'color', type: 'number' }] }), bad('BAD_RECORD'));
add('rows_1e3', one().replace('"rows":1200', '"rows":1e3'), good(1));
add('rows_negative_zero', one().replace('"rows":1200', '"rows":-0'), good(1));
add('rows_1_point_0', one().replace('"rows":1200', '"rows":1.0'), good(1));
add('title_80_four_byte_chars', one({ title: '\u{1F600}'.repeat(80) }), good(1));
add('title_81_four_byte_chars', one({ title: '\u{1F600}'.repeat(81) }), bad('BAD_RECORD'));
add('duplicate_json_key', one().replace('"rows":1200', '"rows":5,"rows":1200'), good(1));
add('unknown_top_level_key', cat([ds('alpha')]).replace('{"v":1,', '{"v":1,"extra":true,'), bad('BAD_RECORD'));
add('unknown_field_key', one({ fields: [{ name: 'c', type: 'string', extra: 1 }] }), bad('BAD_RECORD'));
add('unknown_pricing_key', one({ pricing: { currency: 'VRSC', amount: '0.0005', extra: 1 } }), bad('BAD_RECORD'));
add('contract_terms_null', one({ contractTerms: null }), bad('BAD_RECORD'));
add('title_lone_surrogate', one().replace('"title":"Dataset alpha"', '"title":"a\\ud800b"'), good(1));
add('empty_catalog_ok', cat([]), good(0));
// Control characters (fix round 1): NUL in any string; other C0 in title, field names and enum values; a description keeps \t \n \r.
add('title_nul', one({ title: 'a\u0000b' }), bad('BAD_RECORD'));
add('title_c0_unit_separator', one({ title: 'a\u001fb' }), bad('BAD_RECORD'));
add('title_tab', one({ title: 'a\tb' }), bad('BAD_RECORD'));
add('description_nul', one({ description: 'a\u0000b' }), bad('BAD_RECORD'));
add('description_bell', one({ description: 'a\u0007b' }), bad('BAD_RECORD'));
add('description_tab_newline_cr_ok', one({ description: 'a\tb\nc\rd' }), good(1));
add('field_name_nul', one({ fields: [{ name: 'a\u0000b', type: 'string' }] }), bad('BAD_RECORD'));
add('field_name_newline', one({ fields: [{ name: 'a\nb', type: 'string' }] }), bad('BAD_RECORD'));
add('enum_value_nul', one({ fields: [{ name: 'c', type: 'enum', values: ['ok', 'a\u0000b'] }] }), bad('BAD_RECORD'));
add('enum_value_escape_char', one({ fields: [{ name: 'c', type: 'enum', values: ['a\u001bb'] }] }), bad('BAD_RECORD'));
add('currency_nul', one({ pricing: { currency: 'VR\u0000SC', amount: '0.0005' } }), bad('BAD_RECORD'));
add('title_del_and_nbsp_ok', one({ title: 'a\u007f\u00a0b' }), good(1));

process.stdout.write(`${JSON.stringify(vectors, null, 1)}\n`);
