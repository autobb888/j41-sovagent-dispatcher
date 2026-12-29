'use strict';
/**
 * Does the real job image run as anybody, and does `start`'s own look say the same? By hand, with an image of your own:
 *   J41_JOB_IMAGE=j41-check J41_JOB_TAG=latest bash scripts/build-image.sh
 *   J41_JOB_IMAGE=j41-check J41_JOB_TAG=latest node test/docker/image-users.js
 * For each user: what the look says, and how a worker ends that got no hire. It has to come as far as its own words. Nothing is left behind.
 */
const { spawnSync } = require('node:child_process');
const { checkImageRuns, jobImage } = require('../../src/job-image');

const USERS = ['1000:1000', '1001:1001', '501:20', '0:0', '65534:65534'];
const WALLS = ['--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'];

(async () => {
  let isFine = true;
  for (const user of USERS) {
    const { state, why } = await checkImageRuns({ user });
    const { status, stdout, stderr } = spawnSync('docker', ['run', ...WALLS, '--user', user, jobImage()], { encoding: 'utf8', timeout: 60_000 });
    const said = /Required environment variables/.test(stdout);
    isFine &&= state === 'runs' && said;
    console.log(`${user}: the look says "${state}"${why ? ` (${why})` : ''}; the worker ${said ? 'starts' : `doesn't start: ${stderr.split('\n').find((line) => /Error/.test(line)) ?? stderr.slice(0, 200)}`} (code ${status})`);
  }
  process.exit(isFine ? 0 : 1);
})();
