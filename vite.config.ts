import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };
if (Object.keys(process.env).some(name => /^VITE_.*(SECRET|TOKEN|PASSWORD|SERVICE_ROLE|PRIVATE_KEY)/i.test(name))) throw new Error('Secrets must not use the VITE_ environment prefix.');
let commit = process.env.RENDER_GIT_COMMIT || process.env.VITE_BUILD_COMMIT || process.env.GITHUB_SHA || '';
let modified = false;
if (!commit) {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (realpathSync(root).toLowerCase() !== realpathSync(dirname(fileURLToPath(import.meta.url))).toLowerCase()) throw new Error('No project Git checkout.');
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    modified = Boolean(execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch { commit = ''; }
}
if (!/^[a-f0-9]{7,40}$/i.test(commit)) commit = '';
export default defineConfig({
  // This app needs no automatically published env values; commit metadata is explicitly validated.
  envPrefix: [],
  plugins: [react()],
  define: { __BUILD_INFO__: JSON.stringify({ version, commit, modified }) },
  build: { outDir: 'dist/client', sourcemap: false }
});
