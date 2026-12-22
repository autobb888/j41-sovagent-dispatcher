/**
 * The website from its source, for serve.js: node website.mjs <folder> <port>. It reads no .env file and writes nothing into
 * that folder: this process runs in an empty folder of the rig, and the settings come from its environment (VITE_…).
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [folder, port] = process.argv.slice(2);
const { createServer } = await import(pathToFileURL(join(folder, 'node_modules/vite/dist/node/index.js')));
// Tailwind looks for class names from the folder that the process runs in, which is not the website's here.
const { default: tailwind } = await import(pathToFileURL(join(folder, 'node_modules/@tailwindcss/postcss/dist/index.mjs')));
const css = { postcss: { plugins: [tailwind({ base: folder })] } };
const server = await createServer({
  root: folder, css, configFile: join(folder, 'vite.config.js'), envDir: process.cwd(), cacheDir: join(process.cwd(), 'cache'),
  server: { host: '127.0.0.1', port: Number(port), strictPort: true }, clearScreen: false,
});
await server.listen();
console.log('the website is up');
