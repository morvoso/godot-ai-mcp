#!/usr/bin/env node
/**
 * Build script: copies GDScript files to the build directory
 */
import { copyFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');

const srcScriptsDir = join(rootDir, 'src', 'scripts');
const buildScriptsDir = join(rootDir, 'build', 'scripts');

if (!existsSync(srcScriptsDir)) {
  console.error('Source scripts directory not found:', srcScriptsDir);
  process.exit(1);
}

mkdirSync(buildScriptsDir, { recursive: true });

// Copy all .gd files
import { readdirSync } from 'fs';
const files = readdirSync(srcScriptsDir);
for (const file of files) {
  if (file.endsWith('.gd')) {
    const src = join(srcScriptsDir, file);
    const dest = join(buildScriptsDir, file);
    copyFileSync(src, dest);
    console.log(`Copied: ${file} -> build/scripts/`);
  }
}

console.log('Build scripts copy complete.');
