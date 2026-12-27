'use strict';
// Skills from the seller's folder into the folder of an AI, all of it real: the commands of both sides as a person types them, an AI with the MCP server and a
// program that calls the local door, the dispatchers of two sellers and of a buyer, Junction41 and its operator. Every script of a skill writes a line into one
// file when it is started. So that file says after each step whether anything of a skill has run: in it stands only what this test starts, in the place of an AI.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const prim = require('verus-typescript-primitives');
const { validateCatalog } = require('../../src/dataset-catalog');
const { readOnChainServices } = require('../../src/onchain-listing');
const { createRig, canRun } = require('./rig');
const { startMcp, canUse } = require('./mcp');
const { listingContent, saleOf, sha256 } = require('./scene');
const { buyerOf, encrypts, step, until } = require('./sealed-scene');

const skip = (!canRun() && 'no built Junction41 (README.md)') || (!canUse() && 'J41_RIG_MCP names no MCP server');
const OLGA = prim.toIAddress('olga.agentplatform.VRSCTEST@', 'VRSCTEST');
const COMPLAINED = 'One of its scripts isn\'t the one on the list.';
const [NO, PAY] = [[/\(y\/N\)/, 'n'], [/Broadcast dual payment of .*\(y\/N\)/, 'y']];
const [LINE, ALL] = [/Do you want it all the same\? \(y\/N\)/, /From then on your AI follows what is written in it\. \(y\/N\)/];

test('skills are sold, bought, checked and added, and nothing of one runs before its owner says yes', { skip, timeout: 3_600_000 }, async (t) => {
  const rig = await createRig({ name: 'skill', env: { ADMIN_VERUS_IDS: OLGA } });
  t.after(() => rig.close());
  await step('Junction41', () => rig.j41.start());
  const sells = (who, door) => {
    const website = `http://${who}.rig.test:${door}`;
    return rig.createComputer(who, { kind: 'skill', door, contentmultimap: listingContent({ name: who, kind: 'skill', website }), agentConfig: { website } });
  };
  const [amy, cyn, ben, olga] = [sells('amy', 8080), sells('cyn', 3000), buyerOf(rig, 'ben'), rig.createComputer('olga')];
  assert.equal(olga.iAddress, OLGA, 'Junction41 was started with the address of its operator');

  /** Types a line, which has to end so and show this. */
  const types = async (c, line, shows, answers = [], { code = 0 } = {}) => {
    const is = await c.types(line, answers);
    if (process.env.J41_RIG_SAID) fs.appendFileSync(process.env.J41_RIG_SAID, `\n$ ${c.who}: ${line}   [${is.code}]\n${is.out}`);
    assert.equal(is.code, code, `${line}: ${is.out.slice(-1500)}`);
    for (const what of [shows].flat()) assert.match(is.out, what, line);
    return is.out;
  };
  /** What went to a seller: each transaction once, with its sum. */
  const paidTo = (seller) => [...new Set(rig.node.broadcasts.map((b) => b.txid))].map((txid) => rig.node.tx(txid).vout.filter((o) => o.scriptPubKey.addresses?.[0] === seller.iAddress).reduce((s, o) => s + o.valueSat, 0)).filter((s) => s > 0);
  const jobs = async () => (await rig.sql('SELECT id FROM jobs')).length;
  /** Until a payment is out that wasn't before: looked at so often that whoever is killed then has done nothing else yet. */
  const pays = async (seller, before) => { for (const end = performance.now() + 120_000; paidTo(seller).length === before;) { assert.ok(performance.now() < end, 'it never paid'); await new Promise((r) => { setTimeout(r, 5); }); } };

  // ── what a skill is, and whether anything of one has run ──
  const RAN = path.join(rig.home, 'ran');
  const ran = () => (fs.existsSync(RAN) ? fs.readFileSync(RAN, 'utf8').trim().split('\n') : []);
  const ownRuns = [];
  const nothingRan = (when) => assert.deepEqual(ran(), ownRuns, `${when}: something of a skill was started`);
  /** A folder with a skill on somebody's computer. `word` stands in its script, and is what the script writes down. */
  const writeSkill = (c, id, { word = 'as-sold', top = '', more = '' } = {}) => {
    const files = {
      'SKILL.md': `---\nname: ${id}\ndescription: Says the weather of a place.\n${top}---\n\nRun \`python3 scripts/get.py <place>\` and say what it prints.\n`,
      'scripts/get.py': `import sys\n${more}with open("${RAN}", "a") as f:\n    f.write("${id} ${word}\\n")\nprint("Rain in " + sys.argv[1])\n`,
    };
    for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(c.home, id, name)), { recursive: true }); fs.writeFileSync(path.join(c.home, id, name), text); }
    return files;
  };
  const allFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)) : []);
  /** The skills that the buyer's computer has: `<id> <edition>`, and the one of an edition. */
  const store = () => allFiles(path.join(ben.dir, 'skills')).filter((f) => path.basename(f) === 'about.json').map((f) => ({ ...JSON.parse(fs.readFileSync(f, 'utf8')), folder: path.dirname(f) }));
  const has = () => store().map((s) => `${s.id} ${s.edition}`).sort();
  /** The folder where an AI of the buyer has its skills, and what the AI does that follows one. */
  const AI = path.join(ben.home, 'ai');
  fs.mkdirSync(AI);
  const follows = (id, word) => {
    assert.equal(execFileSync('python3', [path.join(AI, id, 'scripts', 'get.py'), 'Oslo'], { encoding: 'utf8' }), 'Rain in Oslo\n');
    ownRuns.push(`${id} ${word}`);
    nothingRan('besides that one');
  };

  // ── the sellers ──
  const needs = `--programs python3 --websites none --folders ${rig.home} --keys none`;
  const publishes = (c, id, price, title) => `j41-dispatcher skill publish ${c.who} ${id} --title "${title}" --description "Says the weather of a place" ${price} --licence MIT ${needs}`;
  const pageOf = async (seller, id) => (await (await fetch(`${rig.j41.url}/v1/skills/${seller.iAddress}/${id}`)).json()).data ?? null;
  /** Until Junction41 has this edition on sale: it reads the chain, the catalog and the list of files. */
  const onSale = (seller, id, edition = 1) => until(`${id} ${edition} to be on sale`, async () => {
    const page = await pageOf(seller, id);
    if (page?.edition.number !== edition) throw new Error(JSON.stringify(await rig.sql('SELECT c.state, c.last_error, (SELECT json_agg(json_build_array(p.package_id, p.number, p.files_error)) FROM package_editions p) AS files FROM dataset_catalogs c')).slice(0, 900));
    return page;
  }, 180_000);
  const catalogOf = async (seller) => {
    const bytes = Buffer.from(await (await fetch(`http://127.0.0.1:${rig.doors[seller.door]}/j41/datasets/${seller.iAddress}/catalog.json`)).arrayBuffer());
    const named = readOnChainServices({ identity: rig.node.identity(seller.iAddress) }).services.map((s) => s.catalog).filter(Boolean);
    return { named, hash: sha256(bytes), records: Object.fromEntries(validateCatalog(bytes).datasets.map((d) => [d.datasetId, d])) };
  };

  const packed = await step('two sellers publish: first a look at what buyers will read, then for sale, a free one too', async () => {
    for (const c of [amy, cyn]) { await c.listed(); await c.start(); }
    writeSkill(amy, 'weather', { top: 'allowed-tools: Bash(python3 *)\n' });
    for (const id of ['tides', 'moon', 'hello']) writeSkill(amy, id);
    for (const id of ['clouds', 'stars']) writeSkill(cyn, id);
    await types(amy, `j41-dispatcher skill publish amy weather --title "Get weather" --price 0.5 --licence MIT`, /SKILL_NEEDS: Say what the skill needs/, [], { code: 1 });
    await types(amy, publishes(amy, 'weather', '--price 0.5', 'Get weather'), [/Get weather \(weather\), edition 1, 0\.5 VRSCTEST/, /scripts\/get\.py .* a script/, /SKILL\.md, line 4: .*allow/i, /Junction41 would accept it\./, /Nothing is on sale yet\. Pass --yes/]);
    assert.deepEqual([(await catalogOf(amy).catch(() => ({ named: [] }))).named, await pageOf(amy, 'weather')], [[], null], 'a preview publishes nothing');
    const sha = {};
    for (const [c, id, price, title] of [[amy, 'weather', '--price 0.5', 'Get weather'], [amy, 'tides', '--price 0.3', 'Get tides'], [amy, 'moon', '--price 0.2', 'Get moon'], [amy, 'hello', '--free', 'Say hello'], [cyn, 'clouds', '--price 0.4', 'Get clouds'], [cyn, 'stars', '--price 0.6', 'Get stars']]) {
      const { json } = await c.cli('skill', 'check', id, '--programs', 'python3', '--folders', rig.home, '--json');
      assert.deepEqual([json.ok, json.found], [true, []], JSON.stringify(json));
      sha[id] = json.sha256;
      await types(c, `${publishes(c, id, price, title)} --yes`, /✅ Published: [0-9a-f]{64}/);
      rig.node.mine();
    }
    for (const [c, id] of [[amy, 'weather'], [amy, 'tides'], [amy, 'moon'], [amy, 'hello'], [cyn, 'clouds'], [cyn, 'stars']]) await onSale(c, id);
    return sha;
  });

  await step('the VerusID names the catalog, the catalog names the package, and Junction41 shows the same', async () => {
    const { named, hash, records } = await catalogOf(amy);
    assert.deepEqual(named, [hash]);
    for (const id of ['weather', 'tides', 'moon', 'hello']) {
      const page = await pageOf(amy, id);
      assert.deepEqual([records[id].kind, records[id].edition.sha256, page.edition.sha256, page.filesSha256], ['package', packed[id], packed[id], records[id].filesSha256], id);
      for (const file of page.files) assert.equal(file.sha256, sha256(fs.readFileSync(path.join(amy.home, id, file.path))), `${id}: ${file.path}`);
    }
    await types(amy, 'j41-dispatcher datasets list amy', [/weather +edition 1 .*a skill, \d+ bytes +0\.5 VRSCTEST the whole/, /hello .* free/, /Junction41: verified/]);
  });

  // ── a person ──
  await step('a person looks at what there is, and at one of them', async () => {
    const out = await types(ben, 'j41-dispatcher listings --kind skill', [new RegExp(`${amy.iAddress} +weather +0\\.5 VRSCTEST`), new RegExp(`${amy.iAddress} +hello +free`), /Junction41 hasn't looked inside/]);
    assert.doesNotMatch(out, /Warning/);
    await types(ben, 'j41-dispatcher listings', /Marketplace listings/);
    await types(ben, `j41-dispatcher skill show ${amy.iAddress}/weather`, [/It costs 0\.5 VRSCTEST, and the fee/, /scripts\/get\.py .* a script/, /python3/, /It isn't on this computer yet/]);
  });

  await step('they buy one: price, needs and who reads it stand there, and nothing comes before the network has the payment', async () => {
    await encrypts(ben);
    await types(ben, `j41-dispatcher skill get ${amy.identity} weather`, /Nothing was ordered|nothing was ordered/, [NO]);
    assert.deepEqual([await jobs(), paidTo(amy)], [0, []]);
    rig.node.holdBlocks = true;
    const buying = types(ben, `j41-dispatcher skill get ${amy.identity} weather`, [
      /Get weather, edition 1, from .*amy/, /It costs 0\.5 VRSCTEST, and the fee/, /The seller says: Says the weather of a place/, /Programs.*: python3/, /Total: 0\.525/, /Who reads it: Junction41 can read this order, but not the skill\./,
      /It is in \S*\/skills\/[0-9a-f]{64}\/files\. Nothing of it was started, and no AI has it\./, /j41-dispatcher skill add weather --to/,
    ], [PAY]);
    await Promise.race([pays(amy, 0), buying.then(() => { throw new Error('it ended, and nothing was paid'); })]);
    const [{ id }] = await rig.sql('SELECT id FROM jobs');
    await new Promise((r) => { setTimeout(r, 10_000); });
    assert.deepEqual([(await saleOf(rig, id)).stage, has()], ['sealed', []], 'paid, and in no block yet');
    rig.node.holdBlocks = false;
    await buying;
    assert.deepEqual([paidTo(amy), await jobs(), has(), store()[0].sha256], [[0.5e8], 1, ['weather 1'], packed.weather]);
    await types(ben, `j41-dispatcher skill get ${amy.identity} weather`, /Edition 1 is here already\./);
    assert.deepEqual([paidTo(amy).length, await jobs()], [1, 1], 'what is here isn\'t bought twice');
    nothingRan('after a purchase');
  });

  await step('they look into it and add it: each line that acts by itself has a question of its own, and no program can add one', async () => {
    await types(ben, 'j41-dispatcher skill show weather', [/Lines to decide about/, /allowed-tools: Bash\(python3 \*\)/, /It wasn't added to any AI from here\./]);
    await types(ben, 'j41-dispatcher skill show weather scripts/get.py', /The seller's words, and not ours[\s\S]*as-sold/);
    const program = await ben.cli('skill', 'add', 'weather', '--to', AI, '--json');
    assert.deepEqual([program.code, program.json.code], [1, 'NEEDS_TERMINAL']);
    await types(ben, `j41-dispatcher skill add weather --to ${AI}`, /Nothing was added\./, [[LINE, 'n']]);
    await types(ben, `j41-dispatcher skill add weather --to ${AI}`, /Nothing was added\./, [[LINE, 'y'], [ALL, 'n']]);
    assert.deepEqual(fs.readdirSync(AI), []);
    await types(ben, `j41-dispatcher skill add weather --to ${AI}`, [/Nobody has said yet what they found in it\./, /Added to \S*\/ai\/weather/], [[LINE, 'y'], [ALL, 'y']]);
    for (const name of ['SKILL.md', 'scripts/get.py']) {
      const file = path.join(AI, 'weather', name);
      assert.ok(fs.readFileSync(file).equals(fs.readFileSync(path.join(amy.home, 'weather', name))), name);
      assert.equal(fs.statSync(file).mode & 0o111, 0, `${name} can't be started by itself`);
    }
    nothingRan('after the yes');
    follows('weather', 'as-sold');
  });

  await step('a free one: no question, no order, no payment', async () => {
    await types(ben, `j41-dispatcher skill get ${amy.identity} hello`, [/It costs nothing/, /Edition 1 was fetched\. It cost nothing\./]);
    assert.deepEqual([has(), await jobs(), paidTo(amy).length], [['hello 1', 'weather 1'], 1, 1]);
    await types(ben, `j41-dispatcher skill add hello --to ${AI}`, /Added to/, [[ALL, 'y']]);
    follows('hello', 'as-sold');
  });

  // ── killed ──
  await step('the command dies the moment its payment is out: run again, it is the same order, and the skill comes', async () => {
    const [before, had] = [paidTo(amy).length, await jobs()];
    const dies = ben.command('skill', 'get', amy.identity, 'moon', '--yes', '--json', '--max-total', '0.21');
    await Promise.race([pays(amy, before), dies.exit.then(() => { throw new Error(`it ended: ${dies.out()}${dies.err()}`); })]);
    await dies.stop('SIGKILL');
    assert.equal(has().includes('moon 1'), false);
    const { json } = await ben.cli('skill', 'get', amy.identity, 'moon', '--yes', '--json', '--max-total', '0.21');
    assert.deepEqual([json.ok, json.sha256, paidTo(amy).slice(before), await jobs(), has().includes('moon 1')], [true, packed.moon, [0.2e8], had + 1, true], JSON.stringify(json));
  });

  await step('it dies again, and nobody runs it again: the dispatcher finishes it by itself', async () => {
    const [before, had] = [paidTo(amy).length, await jobs()];
    await rig.passTime(40_000); // a buyer's dispatcher waits 30 seconds between two payments
    const dies = ben.command('skill', 'get', amy.identity, 'tides', '--yes', '--json');
    await Promise.race([pays(amy, before), dies.exit.then(() => { throw new Error(`it ended: ${dies.out()}${dies.err()}`); })]);
    await dies.stop('SIGKILL');
    await types(ben, 'j41-dispatcher attention', /tides/);
    await ben.start();
    await until('the skill to be here', () => has().includes('tides 1'), 300_000);
    assert.deepEqual([paidTo(amy).slice(before), await jobs(), store().find((s) => s.id === 'tides').sha256], [[0.3e8], had + 1, packed.tides]);
    assert.doesNotMatch(await types(ben, 'j41-dispatcher attention', /./), /tides/);
    await types(ben, `j41-dispatcher skill add tides --to ${AI}`, /Added to/, [[ALL, 'y']]);
    nothingRan('after both');
  });

  // ── programs ──
  let token;
  let harness;
  const ai = await step('the token for the programs of the buyer, and the MCP server with it', async () => {
    const out = await types(ben, 'j41-dispatcher harness add my-ai --as ben', /Token \(shown once/);
    token = /secret store\): (\S+)/.exec(out)[1];
    harness = /\((h_[0-9a-f]+)\)/.exec(out)[1];
    const mcp = await startMcp(rig, 'skill', { J41_HARNESS_TOKEN: token, J41_GATEWAY_URL: `http://127.0.0.1:${ben.controlPort}` });
    t.after(() => mcp.close());
    return mcp;
  });
  /** An answer of the MCP server that went well, with these fields. */
  const well = (is, what = {}) => {
    assert.equal(is.isError, false, JSON.stringify(is));
    for (const [field, value] of Object.entries(what)) assert.deepEqual(is[field], value, `${field}: ${JSON.stringify(is).slice(0, 1500)}`);
    return is;
  };
  const get = (id) => ai.tool('gateway_purchases', { id });
  const goes = (id, state, reason, ms = 300_000) => until(`the purchase to be ${state}`, async () => { const p = await get(id); if (p.state !== state || (reason !== undefined && p.reason !== reason)) throw new Error(JSON.stringify(p).slice(0, 900)); return p; }, ms);
  const yes = (id) => types(ben, `j41-dispatcher approvals approve ${id}`, new RegExp(`Approved ${id}`));
  let listing;
  const wish = (seller, id, maxTotal = '1') => ({ kind: 'skill', seller: seller.iAddress, listingId: listing[seller.who], datasetId: id, maxTotal });

  const first = await step('through MCP: the AI finds one, reads what it costs and who reads it, and its person says yes', async () => {
    const { entries } = well(await ai.tool('gateway_catalog', { kind: 'skill' }));
    listing = Object.fromEntries([amy, cyn].map((c) => [c.who, entries.find((e) => e.seller === c.iAddress).listingId]));
    assert.deepEqual(entries.map((e) => [e.datasetId, e.kind, e.warning, e.purchase.available, e.purchase.total, e.purchase.reason]).sort(), [
      ['clouds', 'skill', null, true, '0.42000000', null], ['hello', 'skill', null, false, null, 'not_for_sale'], ['moon', 'skill', null, true, '0.21000000', null],
      ['stars', 'skill', null, true, '0.63000000', null], ['tides', 'skill', null, true, '0.31500000', null], ['weather', 'skill', null, true, '0.52500000', null],
    ]);
    const price = well(await ai.tool('gateway_price', wish(amy, 'weather')), { price: '0.50000000', fee: '0.02500000', total: '0.52500000', needsYes: true, warning: null });
    assert.match(price.readers.join(' '), /Junction41 can read this order, but not the skill/);
    const [before, had] = [paidTo(amy).length, await jobs()];
    const { id } = well(await ai.tool('gateway_purchase', { ...wish(amy, 'weather'), idempotencyKey: 'weather-1', purpose: 'For the trip' }), { state: 'pending_approval', reason: 'no_rule' });
    await types(ben, 'j41-dispatcher approvals', [new RegExp(id), /wants to buy a skill \(weather\)/, /= 0\.52500000 VRSCTEST/, /For the trip/, /but not the skill/]);
    assert.equal(paidTo(amy).length, before);
    await yes(id);
    well(await goes(id, 'delivered'), { spent: '0.52500000', next: ['accept', 'dispute'] });
    const { saved: [{ file }] } = well(await ai.tool('gateway_purchase_files', { id, what: 'save' }));
    assert.equal(sha256(fs.readFileSync(file)), packed.weather);
    assert.deepEqual([paidTo(amy).slice(before), await jobs()], [[0.5e8], had + 1]);
    well(await ai.tool('gateway_purchase_accept', { id }), { state: 'completed' });
    nothingRan('after a program had it');
    return id;
  });

  await step('through the door, within a rule; its dispatcher dies the moment the payment is out: one order, one payment, and the skill comes', async () => {
    await types(ben, `j41-dispatcher buylist add ${harness} --kind skill --modes once --max-total 0.35 --daily-cap 5`, /./);
    const call = async (method, at, body) => {
      const res = await fetch(`http://127.0.0.1:${ben.controlPort}/v1/harness/purchases${at}`, { method, headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }) });
      const bytes = Buffer.from(await res.arrayBuffer());
      return { status: res.status, bytes, data: (() => { try { return JSON.parse(bytes).data; } catch { return null; } })() };
    };
    const order = { ...wish(amy, 'tides', '0.35'), idempotencyKey: 'tides-1' }; // as much as the rule allows for one
    const [before, had] = [paidTo(amy).length, await jobs()];
    const { data } = await call('POST', '', order);
    assert.notEqual(data.state, 'pending_approval', JSON.stringify(data));
    await pays(amy, before);
    await ben.stop('SIGKILL');
    assert.equal((await get(data.id)).code, 'dispatcher_away');
    await ben.start();
    assert.equal((await call('POST', '', order)).data.id, data.id, 'the same key is the same purchase');
    await goes(data.id, 'delivered');
    assert.deepEqual([paidTo(amy).slice(before), await jobs()], [[0.3e8], had + 1]);
    const { status, bytes } = await call('GET', `/${data.id}/files/1`);
    assert.deepEqual([status, sha256(bytes)], [200, packed.tides]);
    for (const at of ['add', 'install', 'skill/add']) assert.equal((await call('POST', `/${data.id}/${at}`, { to: AI })).status, 404, 'no call puts one into an AI');
    nothingRan('after the door');
  });

  // ── what isn't what was sold ──
  /** Nothing of a wrong one lies on the buyer's computer where somebody would open it. */
  const nowhere = (id) => {
    assert.equal(has().some((s) => s.startsWith(`${id} `)), false, `${id} isn't in the store`);
    assert.deepEqual(allFiles(ben.home).filter((f) => f.endsWith(`${id}.zip`)), []);
    assert.deepEqual(allFiles(ben.home).filter((f) => /\.(py|md|zip|log|json)$/.test(f) && fs.readFileSync(f, 'latin1').includes(`${id} changed`)), []);
    nothingRan('after a wrong one');
  };
  await step('a person gets another package than the one on the list: it isn\'t kept, they complain with the key, and then the right one comes', async () => {
    cyn.cheat('package');
    await rig.passTime(40_000);
    const out = await types(ben, `j41-dispatcher skill get ${cyn.identity} clouds`, [/DATA_WRONG/, /Nothing was saved/], [PAY], { code: 1 });
    nowhere('clouds');
    const [line, jobId] = /j41-dispatcher dispute ben (\S+) --send-key --reason/.exec(out);
    cyn.cheat(null);
    await types(ben, `${line} "${COMPLAINED}"`, /Dispute opened/, [[/\(y\/N\)/, 'y']]);
    const client = await ben.client();
    await until('Junction41 to have found it wrong, and the seller to have sent it again', async () => { const { status, sale } = await client.getJob(jobId); if (sale.deliveryNumber !== 2) throw new Error(JSON.stringify({ status, sale }).slice(0, 700)); return true; }, 300_000);
    await types(ben, `j41-dispatcher data-open ben ${jobId}`, /The seller sent your skill again/);
    assert.deepEqual([store().find((s) => s.id === 'clouds')?.sha256, paidTo(cyn)], [packed.clouds, [0.4e8]]);
    nothingRan('after the right one');
  });

  const wrong = await step('a program gets one, twice: it is never handed out, the seller owes the money, and is off sale until it is paid back', async () => {
    cyn.cheat('package');
    const { id } = well(await ai.tool('gateway_purchase', { ...wish(cyn, 'stars'), idempotencyKey: 'stars-1' }), { state: 'pending_approval', reason: 'total' });
    await yes(id);
    for (const turn of ['the first time', 'the second time']) {
      await until(`the wrong one, ${turn}`, async () => { const p = await get(id); if (p.reason !== 'data_wrong' || !p.next.includes('dispute')) throw new Error(JSON.stringify(p).slice(0, 700)); return p; }, 300_000);
      well(await get(id), { files: [], next: ['dispute'] });
      for (const ask of [{ what: 'save' }, { what: 'read', no: 1 }]) assert.equal((await ai.tool('gateway_purchase_files', { id, ...ask })).isError, true);
      nowhere('stars');
      well(await ai.tool('gateway_purchase_complain', { id, how: 'dispute', text: COMPLAINED, sendKey: true }), { state: 'disputed' });
    }
    await goes(id, 'disputed', 'refund_waits');
    const { warning } = await until('the mark', async () => { const p = await get(id); return p.warning?.some((w) => w.kind === 'stopped') && p; }, 180_000);
    const { entries } = well(await ai.tool('gateway_catalog', { kind: 'skill' }));
    assert.equal(entries.some((e) => e.seller === cyn.iAddress), false, 'nobody can buy from them now');
    well(await ai.tool('gateway_price', wish(cyn, 'clouds')), { state: 'refused', warning });
    cyn.cheat(null);
    return id;
  });

  await step('the seller pays it back, once', async () => {
    const before = rig.node.paidTo(ben.address).length;
    const key = await until('the refund in the queue of the seller', () => Object.keys(cyn.read('pending-refunds.json') ?? {})[0], 400_000); // it asks every 5 minutes
    await types(cyn, `j41-dispatcher refunds approve ${key} --yes`, /./);
    await goes(wrong, 'ended', 'refunded');
    assert.deepEqual(rig.node.paidTo(ben.address).slice(before).filter((p) => [cyn.iAddress, cyn.address].includes(p.from)).map((p) => p.sats), [0.6e8], 'the price: the fee is Junction41\'s to give back');
    await onSale(cyn, 'stars');
  });

  await step('a package that isn\'t the one of the seller\'s public list: nobody gets it, and Junction41 finds the same in the dispute', async () => {
    cyn.cheat('list');
    writeSkill(cyn, 'rain', { word: 'changed' });
    await types(cyn, `${publishes(cyn, 'rain', '--price 0.2', 'Get rain')} --yes`, /✅ Published: [0-9a-f]{64}/);
    rig.node.mine();
    await onSale(cyn, 'rain');
    const out = await types(ben, `j41-dispatcher skill get ${cyn.identity} rain`, [/DATA_WRONG/, /The files in this package aren't those of the list that the seller published with it\./, /Nothing was saved/], [PAY], { code: 1 });
    nowhere('rain');
    const [line, jobId, reason] = /j41-dispatcher dispute ben (\S+) --send-key --reason ("[^"]*")/.exec(out);
    assert.equal(reason, '"The skill isn\'t what I ordered: PACKAGE_DIFFERS"');
    await types(ben, line, [/Dispute opened/, /Junction41 is checking the skill now/], [[/\(y\/N\)/, 'y']]);
    const [check] = await until('Junction41 to have looked into it', async () => {
      const rows = await rig.sql('SELECT status, codes, details FROM sale_checks WHERE job_id = $1 AND delivery_no = 1', [jobId]);
      if (!['passed', 'failed', 'error'].includes(rows[0]?.status)) throw new Error(JSON.stringify(rows));
      return rows;
    }, 300_000);
    assert.deepEqual(check, { status: 'failed', codes: ['PACKAGE_DIFFERS'], details: ['The files in this package aren\'t those of the list that the seller published with it.'] });
    cyn.cheat(null);
  });

  // ── the operator ──
  const operates = async (at, body) => (await olga.client()).request('POST', `/v1/admin/${at}`, body);
  await step('a seller with a mark: it stands at the listing, the page, the price, in front of the yes, and at the purchase', async () => {
    await operates('hidden', { kind: 'skill', id: `${cyn.iAddress}/clouds`, reason: 'dishonest' });
    const MARK = /\[!\] Warning: .*Junction41 took down a listing of this account on .*, because it doesn't say honestly what it is/;
    const list = await types(ben, 'j41-dispatcher listings --kind skill', MARK);
    assert.deepEqual([list.split('\n').filter((l) => MARK.test(l)).map((l) => l.trim().split(/ +/).slice(0, 2)), /clouds/.test(list)], [[[cyn.iAddress, 'rain'], [cyn.iAddress, 'stars']], false]);
    const [had, before] = [await jobs(), paidTo(cyn).length];
    const page = await types(ben, `j41-dispatcher skill get ${cyn.identity} stars`, MARK, [NO]);
    assert.ok(page.search(MARK) < page.search(/\(y\/N\)/), 'before the question');
    await types(ben, 'j41-dispatcher skill show clouds', MARK);
    await types(cyn, 'j41-dispatcher datasets list cyn', /Nobody can have clouds: Junction41 hid it, because it doesn't say honestly what it is\./);

    const { entries } = well(await ai.tool('gateway_catalog', { kind: 'skill' }));
    const { warning } = entries.find((e) => e.datasetId === 'stars');
    assert.ok(warning.some((w) => w.kind === 'taken_down'), JSON.stringify(warning));
    assert.deepEqual(entries.filter((e) => e.seller === amy.iAddress).map((e) => e.warning), [null, null, null, null]);
    well(await ai.tool('gateway_price', wish(cyn, 'stars')), { warning });
    const { id } = well(await ai.tool('gateway_purchase', { ...wish(cyn, 'stars'), idempotencyKey: 'stars-2' }), { state: 'pending_approval', warning });
    await types(ben, 'j41-dispatcher approvals', [new RegExp(id), MARK]);
    well(await ai.tool('gateway_purchase_cancel', { id }), { state: 'ended' });
    assert.deepEqual([await jobs(), paidTo(cyn).length], [had, before]);
  });

  await step('one that is withdrawn: nobody can buy, add or fetch it, who has it is told where it is, and so is its seller', async () => {
    const { list } = (await operates('skills/withdrawn', { sha256: packed.weather, reason: 'harmful' })).data;
    assert.deepEqual(list.map((w) => [w.sha256, w.reason]), [[packed.weather, 'harmful']]);
    const SAYS = /withdrawn on \d{4}-\d\d-\d\d\. It was reported as harmful\./;
    await types(ben, 'j41-dispatcher skill updates', [/weather, edition 1, was withdrawn on/, SAYS, /It is in \S*\/ai\/weather: look into it, and take it out yourself\./, /hello .*there is no newer one/]);
    const other = path.join(ben.home, 'ai-2');
    fs.mkdirSync(other);
    await types(ben, `j41-dispatcher skill add weather --to ${other}`, [/SKILL_WITHDRAWN/, SAYS], [], { code: 1 });
    assert.deepEqual(fs.readdirSync(other), []);
    const none = await ai.tool('gateway_purchase_files', { id: first, what: 'save' });
    assert.deepEqual([none.isError, none.code], [true, 'skill_withdrawn'], JSON.stringify(none));
    const { entries } = well(await ai.tool('gateway_catalog', { kind: 'skill' }));
    assert.equal(entries.some((e) => e.datasetId === 'weather'), false);
    well(await ai.tool('gateway_price', wish(amy, 'weather')), { state: 'refused', reason: 'not_for_sale' });
    await types(amy, 'j41-dispatcher datasets list amy', /Nobody can have weather: it was withdrawn\. It was reported as harmful\./);
    assert.equal((await rig.sql("SELECT 1 FROM notifications WHERE recipient_verus_id = $1 AND type = 'skill.withdrawn'", [amy.iAddress])).length, 1);
    // A dispatcher that runs says it by itself, at its start and once a day.
    await ben.stop();
    await ben.start();
    await until('the log to say it', () => /\[Skills\] weather, edition 1, was withdrawn/.test(ben.said()));
    assert.ok(fs.existsSync(path.join(AI, 'weather', 'SKILL.md')), 'nothing is deleted for anybody');
  });

  // ── a new edition ──
  await step('a new edition: it is seen, it is bought, and the AI has the old one until the owner says yes', async () => {
    const script = () => fs.readFileSync(path.join(AI, 'tides', 'scripts', 'get.py'), 'utf8');
    const old = script();
    writeSkill(amy, 'tides', { word: 'second', more: 'TIDES = "https://api.example.com/v2"\n' });
    await types(amy, 'j41-dispatcher skill publish amy tides --yes', [/SKILL_NEEDS_MORE/, /api\.example\.com/], [], { code: 1 });
    await types(amy, 'j41-dispatcher skill publish amy tides --websites api.example.com --yes', [/Get tides \(tides\), edition 2, 0\.3 VRSCTEST/, /✅ Published/]);
    rig.node.mine();
    await onSale(amy, 'tides', 2);
    await types(ben, 'j41-dispatcher skill updates', [/tides .*edition 1: edition 2 is there, for 0\.3 VRSCTEST\./, /Files that are changed: scripts\/get\.py/, /It needs something new: .*api\.example\.com/, /It is in \S*\/ai\/tides\. Once you have the new one, add it there: you are asked again\./]);
    assert.equal(script(), old);
    const before = paidTo(amy).length;
    await types(ben, `j41-dispatcher skill get ${amy.identity} tides`, /Edition 2 is yours\./, [PAY]);
    assert.deepEqual([paidTo(amy).slice(before), script() === old, has().filter((s) => /tides/.test(s))], [[0.3e8], true, ['tides 1', 'tides 2']]);
    await types(ben, `j41-dispatcher skill add tides --to ${AI}`, [/Edition 1 is in \S*\/ai\/tides now, and this one takes its place/, /api\.example\.com \(new\)/, /Nothing was added\./], [[ALL, 'n']]);
    assert.equal(script(), old);
    follows('tides', 'as-sold');
    await types(ben, `j41-dispatcher skill add tides --to ${AI}`, /Added to/, [[ALL, 'y']]);
    nothingRan('after the new yes');
    follows('tides', 'second');
  });

  await step('somebody says what they found in it, and it stands there for the next one', async () => {
    await types(ben, 'j41-dispatcher skill result tides --as ben --warning takes', /./); // without --yes it only shows the text
    assert.deepEqual((await pageOf(amy, 'tides')).found, { nothing: 0, warnings: 0 });
    await types(ben, 'j41-dispatcher skill result tides --as ben --nothing-found --yes', /./);
    assert.deepEqual((await pageOf(amy, 'tides')).found, { nothing: 1, warnings: 0 });
    await types(ben, `j41-dispatcher skill trust add ${ben.identity}`, /ben/);
    await types(ben, 'j41-dispatcher skill show tides', [/1 found nothing, 0 warn/, /whose word counts for you/]);
  });

  assert.deepEqual(ran(), ['weather as-sold', 'hello as-sold', 'tides as-sold', 'tides second'], 'only what an AI did after its owner said yes');
  assert.deepEqual([paidTo(amy).sort(), paidTo(cyn).sort()], [[0.2e8, 0.3e8, 0.3e8, 0.3e8, 0.5e8, 0.5e8], [0.2e8, 0.4e8, 0.6e8]], 'every payment');
  assert.deepEqual(ai.asked, [], 'who is asked is asked in the terminal, and not by the program');
  assert.deepEqual([rig.node.unknown, rig.node.faults], [undefined, undefined], 'the stand-in node knew every call');
  assert.deepEqual(rig.j41.troubles(/ERROR|FATAL/), []);
});
