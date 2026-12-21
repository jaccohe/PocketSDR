import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig } from 'vite';

/**
 * Names the service worker's cache after the contents of the build, so every
 * release with changes gets a fresh cache without a version number to bump.
 */
function swVersion() {
  const PLACEHOLDER = '__BUILD_HASH__';
  let outDir;
  return {
    name: 'sw-version',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    // public/ (with sw.js) has been copied to the output folder by now.
    writeBundle() {
      const hash = createHash('sha256');
      const files = readdirSync(outDir, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => join(f.parentPath, f.name))
        .sort();
      for (const f of files) hash.update(f.slice(outDir.length)).update('\0').update(readFileSync(f));

      const sw = join(outDir, 'sw.js');
      const code = readFileSync(sw, 'utf8');
      if (!code.includes(PLACEHOLDER)) this.error(`${PLACEHOLDER} not found in sw.js`);
      writeFileSync(sw, code.replace(PLACEHOLDER, hash.digest('hex').slice(0, 12)));
    },
  };
}

// Relative base so the build works on GitHub Pages under /pocketsdr/ and anywhere else.
export default defineConfig({
  base: './',
  build: { target: 'es2022' },
  plugins: [swVersion()],
});
