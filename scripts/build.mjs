#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const cjsDir = path.join(distDir, 'cjs');
const esmDir = path.join(distDir, 'esm');

// Resolve tsc from either local node_modules or parent workspace node_modules.
function resolveTsc() {
  const candidates = [
    path.join(rootDir, 'node_modules', '.bin', 'tsc'),
    path.resolve(rootDir, '..', '..', 'node_modules', '.bin', 'tsc'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'tsc';
}

fs.rmSync(distDir, { recursive: true, force: true });

const tsc = resolveTsc();
execFileSync(tsc, ['-p', path.join(rootDir, 'tsconfig.build.json')], { stdio: 'inherit' });
execFileSync(tsc, ['-p', path.join(rootDir, 'tsconfig.esm.json')], { stdio: 'inherit' });

// Rewrite relative import/export specifiers in ESM output to include `.js` for strict Node ESM.
const RELATIVE_SPECIFIER_RE = /(from\s+['"]|export\s+\*\s+from\s+['"])(\.[^'"]+)(['"])/g;
for (const entry of fs.readdirSync(esmDir)) {
  if (!entry.endsWith('.js')) continue;
  const fullPath = path.join(esmDir, entry);
  const source = fs.readFileSync(fullPath, 'utf8');
  const rewritten = source.replace(RELATIVE_SPECIFIER_RE, (match, prefix, spec, suffix) => {
    if (spec.endsWith('.js') || spec.endsWith('.mjs') || spec.endsWith('.json')) {
      return match;
    }
    return `${prefix}${spec}.js${suffix}`;
  });
  fs.writeFileSync(fullPath, rewritten, 'utf8');
}

fs.writeFileSync(path.join(cjsDir, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n');
fs.writeFileSync(path.join(esmDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n');
