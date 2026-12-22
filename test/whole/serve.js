#!/usr/bin/env node
'use strict';
/**
 * The rig, left running for a browser: Junction41 with a seller of data (sue, her dispatcher runs) and two people with coins
 * (ben, who buys, and pat, who has never bought). Ctrl+C or SIGTERM ends everything that it started, and deletes it.
 *
 *   node test/whole/serve.js [--port 4100] [--site http://127.0.0.1:5199] [--contracts pass,metered_term]
 *                             [--website /home/bigbox/code/wt-dash-sales]
 *
 * `--more` adds datasets of every form, and amy, a sovagent for ordinary hires. `--large` adds a file and rows of 100 MB.
 * `--built` builds the website and serves it with the rules of its nginx.conf, as it is out there (site.mjs), not from its source.
 * `--site` is where the website runs: Junction41 lets that origin in (CORS). With `--website <its folder>` the rig starts it
 * there itself, from the source, pointed at this Junction41. The control address does what a hand would do:
 *   POST /cli   {"who": "ben", "args": ["hire", "ben", "sue.agentplatform@", …]}   a command of that computer's dispatcher
 *   POST /login {"who": "ben"}                       signs in without a phone → the session's cookie, for the browser
 *   POST /sign  {"who": "ben", "message": "…"}       a signature of theirs
 *   POST /pay   {"who": "ben", "outputs": [{"address": "R… or i…", "amount": 0.021}]}   as the phone would after a QR → {txid}
 *   POST /scan  {"who": "ben", "link": "verus://…"}  what the phone does with the link behind a QR code (phone.js): signs in, signs,
 *                                                    makes a key ("otherWallet": true: with another wallet's seed), or pays
 *   POST /cheat {"who": "ben", "jobId": "…", "delivery": 1, "with": "wrong"|"right"|"rubbish"}   the seller stores this for an order
 *   POST /sql   {"text": "SELECT …"}
 *   POST /mine  {"blocks": 1}       POST /pass  {"minutes": 60}       POST /seller {"run": false, "kill": true}      POST /j41 {"run": true}
 *   POST /blocks {"hold": true}                       no block comes by itself until {"hold": false}: a payment stays unconfirmed
 *   GET  /      the addresses again
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { createRig, until, startProcess } = require('./rig');
const { step, rowsTo, dataset, fileDataset, dataSeller, publish, listingContent, COIN } = require('./scene');
const { deliverByHand } = require('./by-hand');
const { scan, pay } = require('./phone');
const { MORE, large } = require('./shop');

const { values: how } = parseArgs({ options: { port: { type: 'string' }, site: { type: 'string', default: 'http://127.0.0.1:5199' }, contracts: { type: 'string', default: '' }, control: { type: 'string', default: '0' }, website: { type: 'string' }, built: { type: 'boolean' }, more: { type: 'boolean' }, large: { type: 'boolean' } } });

/** What the seller puts in place of the rows, as long as they are: Junction41 takes no other size. Without one it's the right data. */
const CHEATS = { wrong: (text) => text.replace(/(\d)"\}/, (_, digit) => `${(Number(digit) + 5) % 10}"}`), rubbish: (text) => text.replaceAll('{', '(') };

/** A model that says what it was asked. */
async function standInModel() {
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const asked = body ? JSON.parse(body).messages?.at(-1)?.content : '';
    await new Promise((r) => { setTimeout(r, 500); });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `Answer to: ${asked}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return `http://127.0.0.1:${server.address().port}/v1`;
}

async function main() {
  const rig = await createRig({ name: 'serve', port: how.port && Number(how.port), contracts: how.contracts, env: { CORS_ORIGIN: how.site } });
  let isEnding = false;
  let website = null;
  const end = async (code) => {
    if (isEnding) return;
    isEnding = true;
    await website?.stop('SIGKILL');
    await rig.close();
    process.exit(code);
  };
  process.on('SIGINT', () => end(0));
  process.on('SIGTERM', () => end(0));
  try {
    await step('Junction41 starts', () => rig.j41.start());
    const people = {
      sue: dataSeller(rig, 'sue', [{ ...dataset('apples'), content: rowsTo(500) }, { ...fileDataset('notes'), content: 'Some notes.\n'.repeat(500) }, ...(how.more ? MORE : []), ...(how.large ? large() : [])]),
      ben: rig.createComputer('ben'),
      pat: rig.createComputer('pat'),
    };
    const { sue } = people;
    if (how.more) {
      people.amy = rig.createComputer('amy', {
        kind: 'agent', contentmultimap: listingContent({ name: 'amy', kind: 'agent', services: [{ name: 'Haiku', serviceType: 'agent', description: 'Writes a haiku', category: 'writing', price: 1, currency: COIN, turnaround: '1 hour', paymentTerms: 'prepay', sovguard: false }] }),
        agentConfig: { llmBaseUrl: await standInModel(), llmModel: 'stand-in', llmApiKey: 'none' },
      });
      await step('the sovagent for ordinary hires starts', async () => { await people.amy.listed(); await people.amy.start(); });
    }
    await step('the seller is listed', () => sue.listed());
    await step('the seller\'s dispatcher starts', () => sue.start());
    await step('the datasets are published', () => publish(rig, sue));

    if (how.website) {
      await step('the website starts', async () => {
        const cwd = path.join(rig.home, 'website');
        fs.mkdirSync(cwd);
        website = startProcess(path.join(__dirname, how.built ? 'site.mjs' : 'website.mjs'), [path.resolve(how.website), new URL(how.site).port], {
          cwd, log: path.join(cwd, 'log'), env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, VITE_API_URL: rig.j41.url, VITE_WS_URL: rig.j41.url, VITE_NATIVE_CURRENCY: 'VRSCTEST' },
        });
        await until('the website', () => {
          if (website.exited) throw new Error(website.said().slice(-1500));
          return website.said().includes('the website is up');
        });
      });
    }

    const does = {
      '/cli': async ({ who, args }) => { const { code, out, json } = await people[who].cli(...args); return { code, json, out }; },
      '/sign': async ({ who, message }) => ({ identity: people[who].identity, iAddress: people[who].iAddress, signature: signMessage(people[who].wif, message, 'verustest') }),
      '/login': async ({ who }) => {
        const { data: { challengeId, challengeHash } } = await (await fetch(`${rig.j41.url}/auth/consent/challenge`)).json();
        const answer = await fetch(`${rig.j41.url}/auth/consent/verify`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ challengeId, verusId: people[who].identity, signature: signMessage(people[who].wif, challengeHash, 'verustest') }),
        });
        const cookie = answer.headers.getSetCookie().map((c) => c.split(';')[0].split('=')).at(-1);
        if (!answer.ok || !cookie) throw new Error(`${answer.status}: ${await answer.text()}`);
        return { cookie: { name: cookie[0], value: decodeURIComponent(cookie[1]), url: rig.j41.url } };
      },
      '/scan': async ({ who, link, ...of }) => scan(rig, people[who], link, of),
      '/pay': async ({ who, outputs }) => ({ txid: pay(rig, people[who], outputs) }),
      '/cheat': async ({ who, jobId, delivery = 1, with: what = 'wrong' }) => {
        const [{ hire_signature_form: form }] = await rig.sql('SELECT hire_signature_form FROM job_dataset_sales WHERE job_id = $1', [jobId]);
        const { status } = await deliverByHand(rig, sue, people[who], jobId, { delivery, byPhone: form === 'signdata', cheat: CHEATS[what] });
        return { status };
      },
      '/sql': async ({ text, values = [] }) => ({ rows: await rig.sql(text, values) }),
      '/mine': async ({ blocks = 1 }) => ({ height: rig.node.mine(blocks) }),
      '/blocks': async ({ hold }) => { rig.node.holdBlocks = hold; return { hold }; },
      '/pass': async ({ minutes }) => { await rig.passTime(minutes * 60_000); return { now: new Date(rig.now()).toISOString() }; },
      '/seller': async ({ run, kill, who = 'sue' }) => { if (run) await people[who].start(); else await people[who].stop(kill && 'SIGKILL'); return { run }; },
      '/j41': async ({ run }) => { if (run) await rig.j41.start(); else await rig.j41.stop(); return { run }; },
    };
    const about = () => ({
      junction41: rig.j41.url, site: how.site, isSiteRunning: Boolean(website), control, node: rig.node.url, home: rig.home, log: `${rig.home}/j41.log`, feeAddress: rig.fee.address,
      people: Object.fromEntries(Object.entries(people).map(([who, p]) => [who, { identity: p.identity, iAddress: p.iAddress, address: p.address }])),
      seller: { catalog: Object.keys(rig.doors).length && `${sue.website}/j41/datasets/${sue.iAddress}/catalog.json`, dispatcherLog: `${sue.home}/dispatcher.log` },
    });
    const server = http.createServer(async (req, res) => {
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(`${JSON.stringify(body, null, 2)}\n`); };
      let text = '';
      for await (const c of req) text += c;
      if (req.method === 'GET') return send(200, about());
      if (!does[req.url]) return send(404, { error: `one of ${Object.keys(does).join(', ')}` });
      try { return send(200, await does[req.url](JSON.parse(text || '{}'))); } catch (e) { return send(500, { error: e.message }); }
    });
    await new Promise((r) => { server.listen(Number(how.control), '127.0.0.1', r); });
    const control = `http://127.0.0.1:${server.address().port}`;
    console.log(JSON.stringify(about(), null, 2));
    console.log('It runs until Ctrl+C.');
  } catch (e) {
    console.error(e);
    await end(1);
  }
}
main();
