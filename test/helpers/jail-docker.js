'use strict';
/**
 * A Docker that keeps the files which are put into its containers, and gives them out again, as the real one does: both ways as a tar. `image`: the files that
 * the image has already, { '/etc/ssh/ssh_host_ed25519_key.pub': 'text' }. `onStart(files, container)`: what the computer does when it starts.
 */
const { EventEmitter } = require('node:events');
const path = require('node:path');
const tar = require('tar-stream');

const take = (stream, folder, files) => new Promise((resolve, reject) => {
  const extract = tar.extract();
  extract.on('entry', ({ name, mode, uid }, body, next) => {
    const parts = [];
    body.on('data', (part) => parts.push(part));
    body.on('end', () => { files.set(path.posix.join(folder, name), { text: Buffer.concat(parts).toString('utf8'), mode, uid }); next(); });
  });
  extract.on('finish', resolve);
  extract.on('error', reject);
  stream.pipe(extract);
});

function jailDocker({ image = {}, onStart = () => {} } = {}) {
  const containers = [];
  const make = (spec) => {
    const files = new Map(Object.entries(image).map(([name, text]) => [name, { text, mode: 0o644, uid: 0 }]));
    const c = {
      id: `jail-${containers.length + 1}`, spec, files, isPaused: false, isRemoved: false, isStarted: false, execs: [],
      text: (name) => files.get(name)?.text ?? null,
      putArchive: (stream, { path: folder }) => take(stream, folder, files),
      async getArchive({ path: name }) {
        const file = files.get(name);
        if (!file) throw Object.assign(new Error('no such file'), { statusCode: 404 });
        const pack = tar.pack();
        pack.entry({ name: path.posix.basename(name), mode: file.mode, uid: file.uid }, file.text);
        pack.finalize();
        return pack;
      },
      async start() { c.isStarted = true; await onStart(files, c); },
      async pause() { c.isPaused = true; },
      async unpause() { c.isPaused = false; },
      async remove() { c.isRemoved = true; },
      async exec(o) { c.execs.push(o.Cmd); return { start: async () => Object.assign(new EventEmitter(), { destroy() {} }) }; },
      async inspect() { return { State: { Running: c.isStarted, Paused: c.isPaused }, NetworkSettings: { Ports: { '22/tcp': spec.HostConfig.PortBindings['22/tcp'] } } }; },
    };
    containers.push(c);
    return c;
  };
  return {
    containers,
    createContainer: async (spec) => make(spec),
    getContainer: (id) => containers.find((c) => c.id === id),
    listContainers: async () => [],
    getNetwork: () => ({ inspect: async () => ({}) }),
    createNetwork: async () => ({}),
  };
}

/** The settings of a computer of one's own with that Docker. */
const jailSettings = (docker, more = {}) => ({
  type: 'home-gpu', ssh_hostname: 'gpu.example.com', ssh_tunnel_port: 2222, device_index: 0, memory_mb: 8192, disk_gb: 40, docker, __probeSsh: async () => true, __nvidiaFiles: [],
  __nvidiaDevices: [{ PathOnHost: '/dev/nvidia0', PathInContainer: '/dev/nvidia0', CgroupPermissions: 'rwm' }], __apparmorParser: () => {}, ...more,
});

module.exports = { jailDocker, jailSettings };
