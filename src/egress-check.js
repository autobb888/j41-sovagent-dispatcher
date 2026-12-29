'use strict';
// Can a job container reach the host's egress proxy? On the isolated network that is its only way
// out: without it the job can't sign in, and the buyer has paid for a sovagent that never answers.
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');

const NETWORK = 'j41-isolated';
const NO_ANSWER = 7;
// Runs in the container. Two tries of 5 seconds; only the connection counts, nothing is sent.
const PROBE = `const [host, port] = process.argv.slice(1); let left = 2;
(function go() { const s = require('net').connect({ host, port: +port }); let over = false;
  const no = () => { if (over) return; over = true; s.destroy(); if (--left) return setTimeout(go, 500); process.exit(${NO_ANSWER}); };
  s.setTimeout(5000, no); s.on('error', no); s.on('connect', () => process.exit(0)); })();`;

const docker = (args) => new Promise((resolve, reject) => {
  execFile('docker', args, { timeout: 45000 }, (err, _out, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve()));
});

/** @returns {Promise<{state: 'open'|'blocked'|'unknown', why?: string}>} unknown: docker itself didn't run it */
async function checkContainerEgress({ image, gateway, port, run = docker }) {
  try {
    await run(['run', '--rm', '--network', NETWORK, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
      '--entrypoint', 'node', image, '-e', PROBE, gateway, String(port)]);
    return { state: 'open' };
  } catch (e) {
    if (e.code === NO_ANSWER) return { state: 'blocked' };
    return { state: 'unknown', why: String(e.stderr || e.message).trim().split('\n')[0].slice(0, 200) };
  }
}

/** The network's own range; what docker says goes into a command for root, so only a range is taken. */
function subnetOf(read = () => execFileSync('docker', ['network', 'inspect', NETWORK, '--format', '{{range .IPAM.Config}}{{.Subnet}} {{end}}'],
  { stdio: 'pipe', timeout: 10000 }).toString(), gateway) {
  try {
    const subnet = String(read()).split(/\s+/).find((s) => /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(s));
    if (subnet) return subnet;
  } catch { /* the fallback */ }
  return `${gateway}/16`;
}

function ufwIsOn(read = () => fs.readFileSync('/etc/ufw/ufw.conf', 'utf8')) {
  try { return /^ENABLED=yes\s*$/m.test(read()); } catch { return false; }
}

/** `goesOn`: started with --dev-unsafe, which starts all the same. */
function blockedEgressLines({ gateway, port, subnet, ufw, goesOn = false }) {
  return [
    `Job containers can't reach this computer at ${gateway}:${port}, their only way out.`,
    `A hire would be paid for and never answered${goesOn ? '. It starts all the same, because you said --dev-unsafe.' : ', so the dispatcher does not start.'}`,
    ...(ufw
      ? ['The firewall (ufw) of this computer is on and probably drops it. Allow it, then start again:',
        `  sudo ufw allow proto tcp from ${subnet} to ${gateway} port ${port}`]
      : [`A firewall on this computer probably drops it. Allow TCP from ${subnet} to ${gateway} port ${port}, then start again.`]),
  ];
}

module.exports = { checkContainerEgress, blockedEgressLines, subnetOf, ufwIsOn };
