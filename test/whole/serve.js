#!/usr/bin/env node
'use strict';
/**
 * The rig, left running for a browser: Junction41 with a seller of data (sue, her dispatcher runs) and two people with coins
 * (ben, who buys, and pat, who has never bought). Ctrl+C or SIGTERM ends everything that it started, and deletes it.
 *
 *   node test/whole/serve.js [--port 4100] [--site http://127.0.0.1:5199] [--contracts pass,metered_term]
 *                             [--website /home/bigbox/code/wt-dash-sales]
 *
 * `--site` is where the website runs: Junction41 lets that origin in (CORS). With `--website <its folder>` the rig starts it
 * there itself, from the source, pointed at this Junction41. The control address does what a hand would do:
 *   POST /cli   {"who": "ben", "args": ["hire", "ben", "sue.agentplatform@", …]}   a command of that computer's dispatcher
 *   POST /login {"who": "ben"}                       signs in without a phone → the session's cookie, for the browser
 *   POST /sign  {"who": "ben", "message": "…"}       a signature of theirs
 *   POST /pay   {"who": "ben", "outputs": [{"address": "R… or i…", "amount": 0.021}]}   as the phone would after a QR → {txid}
 *   POST /mine  {"blocks": 1}       POST /pass  {"minutes": 60}       POST /seller {"run": false}      POST /j41 {"run": true}
 *   GET  /      the addresses again
 */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { buildMultiPayment } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { createRig, until, startProcess } = require('./rig');
const { step, rowsTo, dataset, fileDataset, dataSeller, publish } = require('./scene');

const { values: how } = parseArgs({ options: { port: { type: 'string' }, site: { type: 'string', default: 'http://127.0.0.1:5199' }, contracts: { type: 'string', default: '' }, control: { type: 'string', default: '0' }, website: { type: 'string' } } });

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
      sue: dataSeller(rig, 'sue', [{ ...dataset('apples'), content: rowsTo(500) }, { ...fileDataset('notes'), content: 'Some notes.\n'.repeat(500) }]),
      ben: rig.createComputer('ben'),
      pat: rig.createComputer('pat'),
    };
    const { sue } = people;
    await step('the seller is listed', () => sue.listed());
    await step('the seller\'s dispatcher starts', () => sue.start());
    await step('the datasets are published', () => publish(rig, sue));

    if (how.website) {
      await step('the website starts', async () => {
        const cwd = path.join(rig.home, 'website');
        fs.mkdirSync(cwd);
        website = startProcess(path.join(__dirname, 'website.mjs'), [path.resolve(how.website), new URL(how.site).port], {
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
      '/pay': async ({ who, outputs }) => {
        const utxos = rig.node.methods.getaddressutxos({ addresses: [people[who].address] }).map((u) => ({ ...u, vout: u.outputIndex }));
        const made = buildMultiPayment({ wif: people[who].wif, outputs, utxos, network: 'verustest' });
        return { txid: rig.node.methods.sendrawtransaction(typeof made === 'string' ? made : made.hex ?? made.rawhex) };
      },
      '/mine': async ({ blocks = 1 }) => ({ height: rig.node.mine(blocks) }),
      '/pass': async ({ minutes }) => { await rig.passTime(minutes * 60_000); return { now: new Date(rig.now()).toISOString() }; },
      '/seller': async ({ run }) => { if (run) await sue.start(); else await sue.stop(); return { run }; },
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
