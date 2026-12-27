// Arca Equity Steady Week — sandbox entrypoint (Node 22, stdlib only).
//
// The live trading bot runs on our own infrastructure (node/bot.mjs) against
// predicted.gg's paper equities markets. The sandbox program has exactly one
// job for scoring: hand make.fun the bind receipt, by copying PREDICTED.json
// from the repository root (/bot) into /output, where the grader reads the
// agent handle and signed receipt and pulls the witnessed window snapshot
// directly from predicted.gg. No network, no secrets, nothing else written.
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');
const target = join(outputDir, 'PREDICTED.json');

// Fail loudly before copying if the bind file is missing or not valid JSON,
// so a broken entry never masquerades as a scored one.
const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'));
if (typeof parsed !== 'object' || parsed === null) {
  console.error('PREDICTED.json is not a JSON object');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, target);
// The grader replaces predicted-counts.json with the signed window snapshot;
// this entrypoint intentionally writes nothing besides the bind receipt.
console.log(`PREDICTED.json copied to ${target}`);
