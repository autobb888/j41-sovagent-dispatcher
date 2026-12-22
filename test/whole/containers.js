'use strict';
/**
 * A seller whose jobs run in containers, as an operator has it: the real job image, the stock profiles of secure-setup, and the
 * network `j41-isolated`, from which a worker reaches nothing but the dispatcher's proxy.
 *
 * What this computer doesn't have, or mustn't get, is replaced:
 *  - The firewall drops what comes from a container to the computer itself, and stays as it is. So the network's gateway isn't
 *    this computer here: a small container has that address, and passes the proxy's port on to a socket file, which leads to the
 *    proxy. (That container is on the network too, so containers of it may talk to each other. secure-setup forbids that.)
 *  - A worker takes only https. Junction41 and the model are at https://api.rig.test and https://llm.rig.test, with a certificate
 *    of this run, which the image has to trust: one layer more on the real one. On the network `bridge` a worker asks for names
 *    outside, so there they are at the address of such a small container.
 *  - secure-setup looks for bubblewrap, and with `sudo` at the firewall: `bin/bwrap` and `bin/sudo` of the seller's home do nothing.
 *
 *   J41_RIG_IMAGE  the image, name and tag, made with scripts/build-image.sh. Without it no container run.
 */
const { execFile, execFileSync, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const tls = require('node:tls');
const TOML = require('@iarna/toml');

const run = promisify(execFile);
const NETWORK = 'j41-isolated';
const GATEWAY = '172.31.240.1';
/** Two connections that are one. */
function joined(a, b) { a.pipe(b).pipe(a); for (const x of [a, b]) x.on('error', () => { a.destroy(); b.destroy(); }); }
const docker = async (...args) => (await run('docker', args, { maxBuffer: 1 << 26 })).stdout.trim();
const has = async (...args) => { try { await docker(...args); return true; } catch { return false; } };

/** Makes `api.rig.test` and `llm.rig.test`, or whatever `targets` names, over https: {ca, ports, urlOf(name)}. `ip`: they are there. */
async function createHttps(t, rig, targets, { ip } = {}) {
  const dir = path.join(rig.home, 'tls');
  fs.mkdirSync(dir);
  const ssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
  ssl('req', '-x509', ...key, '-days', '3650', '-subj', '/CN=rig', '-keyout', 'ca.key', '-out', 'ca.pem');
  ssl('req', '-new', ...key, '-subj', '/CN=rig.test', '-keyout', 'server.key', '-out', 'server.csr');
  fs.writeFileSync(path.join(dir, 'names'), `subjectAltName=${[...Object.keys(targets).map((name) => `DNS:${name}`), ...(ip ? [`IP:${ip}`, 'IP:127.0.0.1'] : [])].join(',')}\n`);
  ssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '3650', '-extfile', 'names', '-out', 'server.pem');
  const ports = {};
  for (const [name, url] of Object.entries(targets)) {
    const server = tls.createServer({ key: fs.readFileSync(path.join(dir, 'server.key')), cert: fs.readFileSync(path.join(dir, 'server.pem')) }, (s) => joined(s, net.connect(Number(new URL(url).port), '127.0.0.1')));
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    t.after(() => server.close());
    ports[name] = server.address().port;
  }
  return { ca: path.join(dir, 'ca.pem'), ports: Object.values(ports), urlOf: (name) => `https://${ip ?? name}:${ports[name]}` };
}

/** The image, which trusts this run's certificate: {tag, remove}. */
async function imageFor(rig, ca, base = process.env.J41_RIG_IMAGE) {
  const dir = fs.mkdtempSync(path.join(rig.home, 'image-'));
  fs.copyFileSync(ca, path.join(dir, 'ca.pem'));
  const lines = [`FROM ${base}`, 'COPY ca.pem /etc/ssl/rig-ca.pem', 'ENV NODE_EXTRA_CA_CERTS=/etc/ssl/rig-ca.pem'];
  fs.writeFileSync(path.join(dir, 'Dockerfile'), `${lines.join('\n')}\n`);
  const tag = path.basename(dir).toLowerCase().replace('image-', `rig-${process.pid}-`);
  await docker('build', '-q', '--pull=false', '-t', `j41/job-agent:${tag}`, dir);
  return { tag, remove: () => docker('rmi', `j41/job-agent:${tag}`) };
}

/** The network as secure-setup makes it: this computer is its gateway, and the firewall decides. */
async function stockNetwork() {
  if (await has('network', 'inspect', NETWORK)) throw new Error(`there is a network ${NETWORK} already, and it isn't this run's`);
  const id = await docker('network', 'create', '--internal', '--driver', 'bridge', '-o', 'com.docker.network.bridge.enable_icc=false', NETWORK);
  return { remove: () => docker('network', 'rm', id) };
}

/** A small container on that network, for its address: {id, ip}. */
async function addressOn(network, command = 'exec sleep 86400') {
  const id = await docker('run', '-d', '--network', network, '--cap-drop', 'ALL', '--cap-add', 'NET_ADMIN', 'alpine:latest', 'sh', '-c', command);
  return { id, ip: await docker('inspect', id, '--format', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`) };
}

/** From now on these ports of that container lead to the same ones of this computer, through a socket file each. */
async function openDoor(rig, image, { id }, ports) {
  const dir = fs.mkdtempSync(path.join(rig.home, 'door-'));
  const servers = await Promise.all(ports.map((port) => new Promise((r) => {
    const server = net.createServer((s) => joined(s, net.connect(port, '127.0.0.1')));
    server.listen(path.join(dir, `${port}.sock`), () => r(server));
  })));
  const door = await docker('run', '-d', '--network', `container:${id}`, '--read-only', '--cap-drop', 'ALL', '--user', `${process.getuid()}:${process.getgid()}`, '-v', `${dir}:/door`, '--entrypoint', 'node', image, '-e',
    `const net = require('net'); const joined = ${joined}; for (const p of ${JSON.stringify(ports)}) net.createServer((s) => joined(s, net.connect('/door/' + p + '.sock'))).listen(p, '0.0.0.0');`);
  return {
    async remove() {
      for (const s of servers) s.close();
      await docker('rm', '-f', door, id);
    },
  };
}

/** The network with a container in the gateway's place, which leads to `port` here. */
async function networkWithDoor(rig, image, port) {
  if (await has('network', 'inspect', NETWORK)) throw new Error(`there is a network ${NETWORK} already, and it isn't this run's`);
  const network = await docker('network', 'create', '--internal', '--driver', 'bridge', '-o', 'com.docker.network.bridge.inhibit_ipv4=true', '--subnet', '172.31.240.0/24', '--gateway', GATEWAY, NETWORK);
  const door = await openDoor(rig, image, await addressOn(NETWORK, `ip addr add ${GATEWAY}/24 dev eth0 && exec sleep 86400`), [port]);
  return { async remove() { await door.remove(); await docker('network', 'rm', network); } };
}

/** From now on this computer runs its jobs in containers of this image, as after `sudo j41-secure-setup --dispatcher`. */
async function useContainers(c, { https, tag }) {
  const nothing = (name, code) => { const file = path.join(c.home, 'bin', name); fs.writeFileSync(file, `#!/bin/sh\nexit ${code}\n`); fs.chmodSync(file, 0o755); };
  nothing('bwrap', 0);
  nothing('sudo', 1);
  fs.rmSync(path.join(c.home, 'bin', 'node')); // no worker runs here
  Object.assign(c.env, { J41_RIG_DOCKER: '1', J41_SIGNING_BROKER: '1', J41_JOB_TAG: tag, NODE_EXTRA_CA_CERTS: https.ca });
  const j41 = path.join(c.home, '.j41');
  const setup = path.join(__dirname, '..', '..', 'node_modules', '@junction41', 'secure-setup', 'lib');
  await run(process.execPath, ['--input-type=module', '-e', `
    const { deployProfiles } = await import(${JSON.stringify(path.join(setup, 'deploy-profiles.js'))});
    const { setupAllowlist } = await import(${JSON.stringify(path.join(setup, 'setup-allowlist.js'))});
    deployProfiles({ product: 'dispatcher', targetDir: ${JSON.stringify(j41)}, skipAppArmor: true }); setupAllowlist();`], { env: { PATH: c.env.PATH, HOME: c.home } });
  fs.writeFileSync(path.join(j41, 'network-allowlist.json'), JSON.stringify([{ host: 'api.junction41.io', port: 443, required: true }]), { mode: 0o600 });
  fs.writeFileSync(path.join(j41, 'dispatcher', 'config.json'), JSON.stringify({ runtime: 'docker' }));
  const file = path.join(c.dir, 'config.toml');
  const config = TOML.parse(fs.readFileSync(file, 'utf8'));
  config.platform.api_url = https.urlOf('api.rig.test');
  config.runtime.mode = 'docker';
  fs.writeFileSync(file, TOML.stringify(config), { mode: 0o600 });
}

/** The container of a job, once there is one that isn't `but`: {id, info, log: () => text}. What it says is kept, also when it is gone. */
async function containerOf(rig, jobId, { but } = {}) {
  const id = await rig.until('the container of the job', async () => {
    const found = await docker('ps', '-q', '--no-trunc', '--filter', `label=j41.job.id=${jobId}`);
    return found && found !== but ? found : null;
  }, 120_000);
  const file = path.join(rig.home, `container-${id.slice(0, 12)}.log`);
  const fd = fs.openSync(file, 'a');
  const p = spawn('docker', ['logs', '-f', id], { stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const ended = new Promise((r) => { p.on('exit', r); });
  const [info] = JSON.parse(await docker('inspect', id));
  return { id, info, ended, log: () => fs.readFileSync(file, 'utf8') };
}

/** The containers of a job, also the ones that ended. */
const containersOf = async (jobId) => (await docker('ps', '-aq', '--no-trunc', '--filter', `label=j41.job.id=${jobId}`)).split('\n').filter(Boolean);

module.exports = { GATEWAY, addressOn, containersOf, createHttps, imageFor, openDoor, stockNetwork, networkWithDoor, useContainers, containerOf, docker };
