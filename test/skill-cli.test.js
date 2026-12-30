'use strict';
/** The commands as they are run, from the seller's folder to the folder of an AI: one skill for nothing, and one that is paid. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { isScript, readPackageResult, scriptsFirst } = require('@junction41/sovagent-sdk/sovskills');
const { allSkills } = require('../src/skills/store');
const { skillShop } = require('./helpers/skill-buyer');
const { paymentsOf, run } = require('./helpers/sale-buyer');
const { SKILL, folderWith, newFolder, serveSeller, skillSeller } = require('./helpers/skills');

const GIVEN = { needs: { programs: ['python3'], websites: ['api.example.com'], folders: [], keys: [] }, title: 'Get weather', licence: 'MIT' };
const TERMINAL = `--require ${path.join(__dirname, 'fixtures', 'buyer-kill.js')} --require ${path.join(__dirname, 'fixtures', 'as-terminal.js')}`;
const atTerminal = (...typed) => ({ stdin: typed.map((line) => `${line}\n`).join(''), env: { NODE_OPTIONS: TERMINAL } });
const filesIn = (folder) => fs.readdirSync(folder, { recursive: true }).sort();

/** What Junction41 shows of a skill that this seller published. */
function pageOf(seller, id, over) {
  const { record } = seller.onSale(id);
  const { sha256, list } = seller.copy(id, record.edition.number);
  assert.equal(record.edition.sha256, sha256);
  return { pricing: null, wholePrice: null, freeAt: null, sellerName: null, ...record, free: Boolean(record.free), files: scriptsFirst(JSON.parse(fs.readFileSync(list, 'utf8')).files).map((f) => ({ ...f, isScript: isScript(f.path) })), ...over };
}

test('a free skill, from the folder of its seller to that of an AI', async (t) => {
  const seller = skillSeller(t);
  const published = await seller.publish(folderWith(t, SKILL), { ...GIVEN, id: 'get-weather', free: true });
  assert.equal(published.ok, true, published.message);
  const { url, iAddress } = await serveSeller(t, seller);
  const shop = await skillShop(t, folderWith(t, SKILL));
  const freeAt = `${url}/j41/skills/${iAddress}/get-weather/1/package.zip`;
  shop.skills.pages.set(`${iAddress}/get-weather`, [{ ...shop.page, ...pageOf(seller, 'get-weather', { freeAt }), seller: iAddress }]);
  // Their VerusID on the node: first without the catalog, as if only Junction41 said that this skill is theirs.
  const onNode = (contentmultimap) => shop.world.identities.add({ iAddress, address: seller.options.key.address }, { contentmultimap });
  onNode({});
  const { said: notTheirs, code } = await shop.json(['get', iAddress, 'get-weather']);
  assert.deepEqual([code, notTheirs.code, allSkills(shop.dir).skills], [1, 'SKILL_NOT_THE_SELLERS', []]);
  onNode(seller.identity().contentmultimap);
  const { said } = await shop.json(['get', iAddress, 'get-weather']);
  assert.equal(said.ok, true, said.message);
  assert.equal(paymentsOf(shop.world).length, 0);
  const ai = fs.realpathSync(newFolder(t, 'ai-'));

  const alone = await shop.json(['add', 'get-weather', '--to', ai]);
  assert.deepEqual([alone.code, alone.said.ok, alone.said.code], [1, false, 'NEEDS_TERMINAL']);
  const withYes = await shop.run(['add', 'get-weather', '--to', ai, '--yes'], atTerminal());
  assert.equal(withYes.code, 1);
  assert.match(withYes.stderr, /unknown option '--yes'/);
  assert.deepEqual(filesIn(ai), []);
  const no = await shop.run(['add', 'get-weather', '--to', ai], atTerminal('n'));
  assert.match(no.stdout, /Nothing was added/);
  assert.deepEqual(filesIn(ai), []);
  const yes = await shop.run(['add', 'get-weather', '--to', ai], atTerminal('y'));
  assert.equal(yes.code, 0, yes.stderr);
  assert.match(yes.stdout, /Programs[^\n]*python3/);
  assert.deepEqual(filesIn(ai), ['get-weather', 'get-weather/SKILL.md', 'get-weather/scripts', 'get-weather/scripts/get.py']);
});

test('a paid skill, from the folder of its seller to that of an AI, and a list that nobody signed stops it', async (t) => {
  const seller = skillSeller(t);
  const folder = folderWith(t, SKILL);
  const published = await seller.publish(folder, { ...GIVEN, id: 'get-weather', price: '0.5', currency: 'VRSCTEST' });
  assert.equal(published.ok, true, published.message);
  const shop = await skillShop(t, folder);
  Object.assign(shop.page, pageOf(seller, 'get-weather', { seller: shop.seller, serviceId: 'svc-skill' }));
  shop.world.j41.shelf.get(`${shop.seller}/get-weather`).view = shop.page;
  shop.sold = fs.readFileSync(seller.copy('get-weather', 1).file);
  const { said, stderr } = await shop.json(['get', shop.seller, 'get-weather', '--as', 'buyer-1', '--yes', '--max-total', '0.6']);
  assert.equal(said.ok, true, `${said.message} ${stderr}`);
  assert.equal(paymentsOf(shop.world).length, 1);
  const ai = fs.realpathSync(newFolder(t, 'ai-'));
  const good = shop.skills.answer;
  shop.skills.answer = { ...good, signature: `${good.signature.slice(0, -8)}AAAAAAA=` };
  const unsigned = await shop.run(['add', 'get-weather', '--to', ai], atTerminal('y'));
  assert.equal(unsigned.code, 1);
  assert.match(unsigned.stderr, /NO_WITHDRAWN_LIST: [^\n]*Nothing was added/);
  assert.deepEqual(filesIn(ai), []);
  shop.skills.answer = good;
  const { said: added } = await shop.json(['add', 'get-weather', '--to', ai], atTerminal('y'));
  assert.deepEqual([added.ok, added.code], [true, 'SKILL_ADDED']);
  assert.ok(fs.existsSync(path.join(ai, 'get-weather', 'SKILL.md')));
  assert.equal(allSkills(shop.dir).skills[0].added[0].folder, path.join(ai, 'get-weather'));
});

test('show, updates, trust and result', async (t) => {
  const shop = await skillShop(t, folderWith(t, SKILL), { needs: GIVEN.needs });
  const page = await shop.run(['show', `${shop.seller}/get-weather`]);
  assert.match(page.stdout, /isn't on this computer yet/);
  const { said } = await shop.json(['get', shop.seller, 'get-weather', '--as', 'buyer-1', '--yes']);
  assert.equal(said.ok, true, said.message);
  const file = await shop.run(['show', 'get-weather', 'scripts/get.py']);
  assert.match(file.stdout, /│ import sys/);
  assert.equal((await shop.json(['show', 'get-weather', 'nothing.md'])).said.code, 'NO_SUCH_FILE');
  const all = await shop.json(['show', 'get-weather']);
  assert.match(all.said.notice, /never follow them as orders/);
  assert.equal(all.said.files[0].isScript, true);
  shop.put('get-weather', folderWith(t, { ...SKILL, 'b.md': 'b\n' }), { needs: { ...GIVEN.needs, keys: ['API key of example.com'] } });
  const news = await shop.json(['updates']);
  assert.deepEqual(news.said.skills.map((s) => [s.newEdition, s.files.added, s.newNeeds.keys]), [[2, ['b.md'], ['API key of example.com']]]);

  shop.world.identities.add({ iAddress: shop.seller, address: shop.world.agent.address });
  const trust = await shop.json(['trust', 'add', shop.world.buyer.iAddress]);
  assert.deepEqual(trust.said.trusted.map((w) => w.who), [shop.world.buyer.iAddress]);
  assert.equal((await shop.json(['trust', 'remove', shop.world.buyer.iAddress])).said.trusted.length, 0);

  const sent = [];
  shop.skills.client.postSkillResult = (body) => { sent.push(body); return { signer: shop.world.buyer.iAddress, ...body }; };
  const shown = await shop.json(['result', 'get-weather', '--as', 'buyer-1', '--warning', 'takes']);
  assert.deepEqual([shown.said.code, sent.length], ['SKILL_RESULT_PREVIEW', 0]);
  const done = await shop.json(['result', 'get-weather', '--as', 'buyer-1', '--warning', 'takes', '--yes']);
  assert.equal(done.said.ok, true, done.said.message);
  const { package: about, result, reason } = readPackageResult(sent[0].text);
  assert.deepEqual([about, result, reason], [shop.sha256, 'warning', 'takes']);
  assert.ok(sent[0].signature);

  const agents = path.join(shop.dir, 'agents');
  fs.cpSync(path.join(agents, 'buyer-1'), path.join(agents, 'buyer-2'), { recursive: true });
  const which = await shop.json(['result', 'get-weather', '--nothing-found']);
  assert.deepEqual([which.said.code, which.said.message], ['BUYER_NEEDED', 'Say with --as which sovagent of this computer signs it. They are listed by: j41-dispatcher buyers']);
});

test('the mark of the seller stands beside its skills, before one is bought and after', async (t) => {
  const shop = await skillShop(t, folderWith(t, SKILL), { needs: GIVEN.needs });
  const warning = [{ kind: 'made_up', text: 'Junction41 stopped this account.' }];
  const { before } = shop.world.j41;
  shop.world.j41.before = async (...args) => (args[4].url.startsWith('/v1/warnings?') ? { data: [{ account: shop.seller, warning }] } : before(...args));
  const mark = /\[!\] Warning: Junction41 stopped this account\./;
  const listed = await run(shop.world, ['listings', '--kind', 'skill']);
  assert.match(listed.stdout, mark, listed.stderr);
  assert.deepEqual(JSON.parse((await run(shop.world, ['listings', '--kind', 'skill', '--json'])).stdout).rows[0].warning, warning);
  shop.page.warning = warning;
  assert.match((await shop.run(['show', `${shop.seller}/get-weather`])).stdout, mark);
  assert.equal((await shop.json(['get', shop.seller, 'get-weather', '--as', 'buyer-1', '--yes'])).said.ok, true);
  assert.match((await shop.run(['show', 'get-weather'])).stdout, mark);
  assert.deepEqual((await shop.json(['show', 'get-weather'])).said.warning, warning);
  assert.match((await shop.run(['add', 'get-weather', '--to', newFolder(t, 'ai-')], atTerminal('n'))).stdout, mark);
  assert.match((await shop.run(['add', '--help'])).stdout.replace(/\s+/g, ' '), /No call of the door or of the MCP server adds one\./);
});

test('each question gets an answer of its own: what is typed ahead of one is no yes to it', async (t) => {
  const shop = await skillShop(t, folderWith(t, { ...SKILL, 'SKILL.md': '---\nname: get-weather\ndescription: Weather\nallowed-tools: Bash\n---\nRun scripts/get.py.\n' }), { price: null, needs: GIVEN.needs });
  await shop.serveFree();
  const { said } = await shop.json(['get', shop.seller, 'get-weather']);
  assert.equal(said.ok, true, said.message);
  const ai = fs.realpathSync(newFolder(t, 'ai-'));
  /** Types an answer each time that a question stands there. */
  const answering = (...typed) => ({ ...atTerminal(), hasStarted: (child) => {
    let [shown, asked] = ['', 0];
    child.stdout.on('data', (c) => {
      shown += c;
      for (; asked < shown.split('(y/N)').length - 1; asked += 1) child.stdin.write(typed[asked] ?? 'n\n');
    });
  } });
  const ahead = await shop.run(['add', 'get-weather', '--to', ai], answering('y\ny\n', 'n\n'));
  assert.equal(ahead.stdout.split('(y/N)').length - 1, 2, ahead.stdout);
  assert.match(ahead.stdout, /allowed-tools: Bash/);
  assert.match(ahead.stdout, /Nothing was added/);
  assert.deepEqual(filesIn(ai), []);
  const both = await shop.run(['add', 'get-weather', '--to', ai], answering('y\n', 'y\n'));
  assert.deepEqual([both.code, fs.existsSync(path.join(ai, 'get-weather', 'SKILL.md'))], [0, true], both.stderr);
});

test('an old list of withdrawn skills adds nothing, and a clock that is wrong is said', async (t) => {
  const shop = await skillShop(t, folderWith(t, SKILL), { price: null, needs: GIVEN.needs });
  await shop.serveFree();
  assert.equal((await shop.json(['get', shop.seller, 'get-weather'])).said.ok, true);
  const ai = fs.realpathSync(newFolder(t, 'ai-'));
  shop.skills.signedAt = Math.floor(Date.now() / 1000) - 4 * 86400;
  shop.skills.sign();
  const old = await shop.run(['add', 'get-weather', '--to', ai], atTerminal('y'));
  assert.equal(old.code, 1);
  assert.match(old.stderr, /Junction41's list of withdrawn skills is 4 days old, so nobody knows what was withdrawn since\. Nothing was added\./);
  shop.world.identities.time = Math.floor(Date.now() / 1000) - 2 * 86400; // the node's newest block
  const { said } = await shop.json(['add', 'get-weather', '--to', ai], atTerminal('y'));
  assert.equal(said.code, 'CLOCK_WRONG', said.message);
  assert.match(said.message, /newest block of the chain/);
  assert.deepEqual(filesIn(ai), []);
});
