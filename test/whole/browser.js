'use strict';
/**
 * A real browser for a run of the whole, without a window: J41_TEST_BROWSER names a Chromium. It knows the names of the rig (names.js) and no
 * others, so it reaches no other computer.
 *
 *   const browser = await startBrowser({ port: rig.names.port });
 *   const page = await browser.open('https://shop.rig.test/', { isPhone: true });
 *   await page.see('/chat', 'One moment');          in the frame whose address has "/chat" in it; '' is the page itself
 *   await page.press('/embed/p/', 'Packs');         the button or link with these words
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { clearFolder } = require('../helpers/clear-folder');

const BROWSER = process.env.J41_TEST_BROWSER ?? '';
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function startBrowser({ port }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-browser-'));
  const child = spawn(BROWSER, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--ignore-certificate-errors', `--host-resolver-rules=MAP *.rig.test:443 127.0.0.1:${port}, MAP * ~NOTFOUND`,
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { env: { PATH: process.env.PATH, LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH ?? '', HOME: profile }, stdio: ['ignore', 'ignore', 'pipe'] });
  const address = await new Promise((resolve, reject) => {
    let said = '';
    child.stderr.on('data', (d) => { said += d; const m = /ws:\/\/\S+/.exec(said); if (m) resolve(m[0]); });
    child.on('error', reject);
    child.on('exit', () => reject(new Error(`the browser ended: ${said.slice(-500)}`)));
  });
  const socket = new WebSocket(address);
  await new Promise((r) => { socket.onopen = r; });
  let id = 0;
  const waiting = new Map();
  const listeners = new Set();
  socket.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id); } else for (const one of listeners) one(m); };
  const send = async (method, params = {}, sessionId = undefined) => {
    let timer;
    const m = await new Promise((resolve, reject) => {
      waiting.set(++id, resolve);
      timer = setTimeout(() => reject(new Error(`${method}: the browser gave no answer in 2 minutes`)), 120_000);
      socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    }).finally(() => clearTimeout(timer));
    if (m.error) throw new Error(`${method}: ${m.error.message}`);
    return m.result;
  };

  async function attach(targetId, { isPhone }) {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const on = (method, params) => send(method, params, sessionId);
    const contexts = new Map();
    const errors = [];
    const asked = [];
    const hear = (m) => {
      if (m.sessionId !== sessionId) return;
      if (m.method === 'Runtime.executionContextCreated') contexts.set(m.params.context.id, m.params.context);
      if (m.method === 'Runtime.executionContextDestroyed') contexts.delete(m.params.executionContextId);
      if (m.method === 'Runtime.executionContextsCleared') contexts.clear();
      if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`${m.params.entry.text} ${m.params.entry.url ?? ''}`);
      if (m.method === 'Network.requestWillBeSent') asked.push(m.params.request.url);
    };
    listeners.add(hear);
    for (const what of ['Page', 'Runtime', 'Log', 'Network']) await on(`${what}.enable`);
    await on('Emulation.setDeviceMetricsOverride', isPhone ? { width: 390, height: 844, deviceScaleFactor: 1, mobile: true } : { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    if (isPhone) {
      await on('Emulation.setTouchEmulationEnabled', { enabled: true });
      await on('Emulation.setEmulatedMedia', { features: [{ name: 'pointer', value: 'coarse' }, { name: 'hover', value: 'none' }] });
    }

    /** Runs in the frame whose address has `part` in it; '' is the page itself. */
    async function run(part, code) {
      const all = (f) => [f.frame, ...(f.childFrames ?? []).flatMap(all)];
      const frames = all((await on('Page.getFrameTree')).frameTree);
      const frame = part === '' ? frames[0] : frames.find((f, i) => i > 0 && f.url.includes(part));
      const context = frame && [...contexts.values()].find((c) => c.auxData?.frameId === frame.id && c.auxData?.isDefault);
      if (!context) throw new Error(`no frame with ${part}: ${frames.map((f) => f.url.split('#')[0]).join(', ')}`);
      const r = await on('Runtime.evaluate', { contextId: context.id, expression: code, returnByValue: true, awaitPromise: true, userGesture: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    }
    const text = (part) => run(part, 'document.body.innerText');
    /** Waits until this is so there. */
    async function until(part, code, ms = 60_000) {
      const end = performance.now() + ms;
      let last;
      do {
        try { if (await run(part, `!!(${code})`)) return; last = 'it isn\'t so'; } catch (e) { last = e.message; }
        await wait(150);
      } while (performance.now() < end);
      throw new Error(`waited ${Math.round(ms / 1000)} s for ${code} in ${part || 'the page'}: ${last}\n${await text(part).catch(() => '')}\n${errors.join('\n')}`);
    }
    return {
      run, until, text, errors, asked,
      see: (part, words, ms) => until(part, `document.body.innerText.includes(${JSON.stringify(words)})`, ms),
      async press(part, words) {
        // Found and pressed in one go: a page that is just drawn again would have another button by then.
        const find = `[...document.querySelectorAll('button, a, summary')].find((e) => e.textContent.trim() === ${JSON.stringify(words)} && !e.disabled && e.getClientRects().length)`;
        await until(part, `((e) => { e?.click(); return e; })(${find})`);
      },
      /** This tab is looked at again. */
      front: () => on('Page.bringToFront'),
      async shot(name) {
        if (!process.env.J41_SHOTS) return;
        await on('Page.bringToFront'); // a tab behind another one is never drawn, so its picture would never come
        const { data } = await on('Page.captureScreenshot', { format: 'png' });
        fs.writeFileSync(path.join(process.env.J41_SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
      },
      async close() { listeners.delete(hear); await send('Target.closeTarget', { targetId }); },
    };
  }

  return {
    /** A page in a new tab. `visitor`: whose browser it is; each has their own storage. */
    async open(url, { visitor, isPhone = false } = {}) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', ...(visitor && { browserContextId: visitor }) });
      const page = await attach(targetId, { isPhone });
      await page.run('', `location.href = ${JSON.stringify(url)}`).catch(() => {});
      return page;
    },
    newVisitor: async () => (await send('Target.createBrowserContext')).browserContextId,
    async close() {
      if (child.exitCode === null) { const gone = new Promise((r) => { child.once('exit', r); }); child.kill(); await gone; }
      await clearFolder(profile); // its helpers write a moment longer
    },
  };
}

module.exports = { BROWSER, startBrowser };
