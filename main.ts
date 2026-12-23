// Lantern Steady Equities — sandbox entrypoint (Node 22, stdlib only).
// The make.fun sandbox is offline and secret-free: its only job is to copy
// the bind receipt PREDICTED.json from the repository root (/bot) to
// /output/PREDICTED.json, byte for byte. Live trading happens outside the
// sandbox via node/bot.mjs on the entrant's own machine, across the five
// NYSE sessions of predicted-stocks-week-01.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  process.env.MAKEFUN_BOT_DIR ? join(process.env.MAKEFUN_BOT_DIR, 'PREDICTED.json') : null,
  join('/bot', 'PREDICTED.json'),
  join(here, 'PREDICTED.json'),
  join(process.cwd(), 'PREDICTED.json'),
].filter((p): p is string => p !== null);

const source = candidates.find((p) => existsSync(p));
if (!source) {
  console.error(`PREDICTED.json not found in any of: ${candidates.join(', ')}`);
  process.exit(1);
}

const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
mkdirSync(outputDir, { recursive: true });
copyFileSync(source, join(outputDir, 'PREDICTED.json'));
console.log(`copied ${source} -> ${join(outputDir, 'PREDICTED.json')}`);
