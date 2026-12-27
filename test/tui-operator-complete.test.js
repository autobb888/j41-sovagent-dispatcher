'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DASH = fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8');

test('TUI and CLI can hire as a buyer, not only accept as a seller', () => {
  assert.match(DASH, /Hire a listing \(this fleet as buyer\)/);
  assert.match(DASH, /hireScreen/);
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  assert.match(cli, /\.command\('hire <buyer-agent-id> <seller>'\)/);
});

test('TUI can build jail images, rental-setup a compute listing, and activate this listing', () => {
  assert.match(DASH, /Build job-agent \+ gpu-jail images|build_image/);
  assert.match(DASH, /'build-image'/);
  assert.match(DASH, /Rental-setup \(Cat-1 jail\)/);
  assert.match(DASH, /'rental-setup'/);
  assert.match(DASH, /Activate this listing/);
  assert.match(DASH, /Deactivate this listing/);
});

test('TUI money screens can approve refunds and sweep without dumping to CLI-only', () => {
  // Send it, don't send it, note its transaction, let it be sent again: owner-lists.test.js presses each of them.
  assert.match(DASH, /listScreens\(inquirer\)\.refunds\(\)/);
  assert.match(DASH, /\['wallet', 'sweep'/);
  assert.match(DASH, /\['wallet', 'send'/);
  assert.doesNotMatch(DASH, /Credit a deposit/);
});

test('TUI jobs screen can accept stacked hires and respond to disputes', () => {
  assert.match(DASH, /Respond to a dispute/);
  assert.match(DASH, /'respond-dispute'/);
  assert.match(DASH, /name: '  Say no to a hire', value: 'decline'/);
  assert.match(DASH, /action === 'decline'\) \{\n[^\n]*require\('\.\/tui\/decline-screen'\);\n[^\n]*openHires\(client, all\)[^\n]*\n[^\n]*accountWarnings\(\)[^\n]*\n[^\n]*declineScreen\(\{[^\n]*run: runDispatcherCli, agentId, jobs \}\)/);
});

test('compute Configure Services offers rental-setup instead of CLI-only copy', () => {
  const cfg = DASH.slice(DASH.indexOf('async function configureServicesScreen'), DASH.indexOf('while (true)'));
  assert.match(cfg, /listingKindOf\(keys\) === 'compute'/);
  assert.match(cfg, /computeProviderScreen/);
  assert.match(cfg, /rentalSetupScreen/);
});
