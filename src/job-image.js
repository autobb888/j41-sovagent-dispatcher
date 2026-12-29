'use strict';
/** The image that every job runs in: its name, and whether it runs as the user that every job container gets. */
const { execFile } = require('node:child_process');

const jobImage = (env = process.env) => `${env.J41_JOB_IMAGE || 'j41/job-agent'}:${env.J41_JOB_TAG || 'latest'}`;

/** Whoever runs this program: the folders of a job that its container writes in are theirs. */
const jobUser = () => `${process.getuid()}:${process.getgid()}`;

const CANT_READ = 8;
/** What `docker run` ends with where the container never began: Docker's own trouble, not the image's. */
const DOCKERS_OWN = 125;
// Runs in the container, and changes nothing: may this user read all of the worker's program?
const LOOK = `const fs = require('fs'), path = require('path');
const look = (at) => { for (const e of fs.readdirSync(at, { withFileTypes: true })) { const p = path.join(at, e.name); if (e.isDirectory()) look(p); else if (e.isFile()) fs.accessSync(p, fs.constants.R_OK); } };
try { look(process.argv[1]); } catch (e) { console.error(e.message); process.exit(${CANT_READ}); }`;

const docker = (args) => new Promise((resolve, reject) => {
  execFile('docker', args, { timeout: 45000 }, (err, _out, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve()));
});

/**
 * Starts the image once as a job is started, with its user and its walls, and without a network.
 * @returns {Promise<{state: 'runs'|'fails'|'unknown', why?: string, isDockers?: true}>} unknown: Docker gave no answer. isDockers: Docker couldn't begin it
 */
async function checkImageRuns({ image = jobImage(), user = jobUser(), run = docker } = {}) {
  try {
    await run(['run', '--rm', '--network', 'none', '--user', user, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--entrypoint', 'node', image, '-e', LOOK, '/app']);
    return { state: 'runs' };
  } catch (e) {
    const lines = String(e.stderr || e.message).split('\n').map((line) => line.trim()).filter(Boolean);
    const why = (lines.find((line) => /Error\b|EACCES|denied/.test(line)) ?? lines[0] ?? '').slice(0, 200);
    return { state: Number.isInteger(e.code) && !e.killed ? 'fails' : 'unknown', why, ...(e.code === DOCKERS_OWN && { isDockers: true }) };
  }
}

module.exports = { checkImageRuns, jobImage, jobUser, LOOK };
