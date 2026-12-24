'use strict';
/** What the runs of sealed hires share: a seller of work and a buyer whose keys are encrypted, a model of our own, and the lines of the docs as they are typed. */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { renameKeys } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { textAdditions } = require('../../src/onchain-listing');
const { until } = require('./rig');
const { step, listingContent, COIN } = require('./scene');

const PASS = 'a passphrase of the rig';
const WORK = { name: 'Letters', serviceType: 'agent', description: 'Translates letters', category: 'writing', price: 1, currency: COIN, turnaround: '1 hour', paymentTerms: 'prepay', refundPolicy: { policy: 'fixed', percent: 50 }, sovguard: false };

/** A model that says what it was asked. `prompts`: every call. While `hold` is in a question, it isn't answered. */
async function standInModel({ host = '127.0.0.1' } = {}) {
  const m = { prompts: [], tokens: 10, hold: null, answer: (asked) => `Answer to: ${asked}` };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { messages } = JSON.parse(body || '{"messages":[{"content":""}]}');
    const asked = String(messages.at(-1).content);
    m.prompts.push({ asked, messages });
    while (m.hold && asked.includes(m.hold)) await new Promise((r) => { setTimeout(r, 50); });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: m.answer(asked, messages) }, finish_reason: 'stop' }], usage: { prompt_tokens: m.tokens - 3, completion_tokens: 3, total_tokens: m.tokens } }));
  });
  await new Promise((r) => { server.listen(0, host, r); });
  m.port = server.address().port;
  m.url = `http://127.0.0.1:${m.port}/v1`;
  m.close = () => { m.hold = null; server.closeAllConnections(); server.close(); };
  return m;
}

const withPass = (more = {}) => ({ J41_KEYS_PASSPHRASE: PASS, J41_BUYER_INBOX_TIMEOUT_MS: '0', ...more });
const NEW = { network: 'verustest', form: 'new' };
/** What a seller needs whose jobs run in containers of `image`, with the signing broker, as an installed dispatcher has it. */
const inContainers = (image) => ({
  J41_RIG_DOCKER: '1', J41_SIGNING_BROKER: '1', J41_JOB_IMAGE: image.split(':')[0], J41_JOB_TAG: image.split(':')[1],
  ...(process.env.J41_RIG_EGRESS_PORT ? { J41_EGRESS_PROXY_PORT: process.env.J41_RIG_EGRESS_PORT } : {}),
});
/** A sovagent that sells work. `isReady`: its keys have the new names and the mark for sealed hires already, which saves the run some minutes. `image`: its jobs run in containers of it. */
function worker(rig, who, model, { image = null, env = {}, ...more } = {}) {
  // A container can't reach this computer's own 127.0.0.1. The dispatcher's proxy can, and the rig's names lead there (preload.js).
  const reached = image ? { url: model.url.replace('127.0.0.1', 'model.rig.test') } : model;
  const c = beside(rig, who, reached, { ...more, env: { ...env, ...(image ? inContainers(image) : {}) }, ...(image ? { runtime: 'docker' } : {}) });
  if (image) fs.copyFileSync(path.join(__dirname, '..', '..', 'node_modules', '@junction41', 'secure-setup', 'profiles', 'seccomp-agent.json'), path.join(c.home, '.j41', 'seccomp-agent.json'));
  return c;
}
const beside = (rig, who, model, { env = {}, listing = WORK, agentConfig = {}, isReady = false, ...more } = {}) => rig.createComputer(who, {
  kind: 'agent', contentmultimap: ((content) => (isReady ? { ...renameKeys(content, NEW), ...textAdditions('listing.sealkeys', 'hires-v2', NEW) } : content))(listingContent({ name: who, kind: 'agent', services: [].concat(listing) })), agentConfig: { llmBaseUrl: model.url, llmModel: 'stand-in', llmApiKey: 'none', ...agentConfig }, env: withPass(env), ...more,
});
const buyerOf = (rig, who, { env = {}, ...more } = {}) => rig.createComputer(who, { kind: 'agent', env: withPass(env), ...more });

/** `encrypt-keys`, as a person does it. Its question isn't answered by the passphrase in the environment. */
async function encrypts(c) {
  const { code, out } = await c.types('j41-dispatcher encrypt-keys', [[/passphrase.*:/i, PASS], [/(?:again|confirm|repeat).*:/i, PASS]]);
  if (code !== 0) throw new Error(`encrypt-keys (${code}): ${out}`);
  return out;
}
const serviceOf = (rig, seller) => until('the service', async () => (await rig.sql("SELECT s.id FROM services s JOIN agents a ON a.id = s.agent_id WHERE a.verus_id = $1 AND s.status = 'active'", [seller.iAddress]))[0]?.id);
const jobOf = async (rig, jobId) => (await rig.sql('SELECT * FROM jobs WHERE id = $1', [jobId]))[0];
/** A file with this text in the home of a computer. */
/** A text that a person writes on their own computer: `texts` has the names, so that the search for words leaves them out. */
const put = (c, name, text) => { (c.texts ??= new Set()).add(name); fs.writeFileSync(path.join(c.home, name), text); return name; };

module.exports = { PASS, WORK, standInModel, worker, buyerOf, encrypts, serviceOf, jobOf, put, step, until, COIN };
