#!/usr/bin/env node
// Diagnostic: why does the second loadbin deterministically miss main in the
// dhgr-audit capture sequence? Each variant = one fresh jace session using
// DISTINCT fill blobs (aux = A5, main = 5A) so every dump is self-classifying.
//
// Variants:
//   base    — exact dhgr-audit sequence (runvbl/load/C054/swstate/runvbl/load),
//             dumps at the end only.
//   probe1  — dumps immediately after EACH loadbin.
//   settle  — base + extra swstate/runvbl/swstate after the C054 toggle.
//   swap    — load main FIRST (PAGE2 off), then aux (PAGE2 on).
//   theirs  — tools/capture/run.mjs mode5 sequence verbatim.

import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const JACE = process.env.JACE_DIR ?? '/Users/brobert/Documents/code/personal/jace';
const OUT = join(here, 'out');
const DIAG = join(OUT, 'diag');
mkdirSync(DIAG, { recursive: true });

const auxBin = join(DIAG, 'fill-aux.bin');
const mainBin = join(DIAG, 'fill-main.bin');
writeFileSync(auxBin, Buffer.alloc(8192, 0xa5));
writeFileSync(mainBin, Buffer.alloc(8192, 0x5a));
const AUX_HEX = 'A5 '.repeat(8).trim();
const MAIN_HEX = '5A '.repeat(8).trim();

const SETUP = ['reset', 'C050:00', 'C052:00', 'C054:00', 'C057:00', 'C05E:00', 'C00D:00', 'C001:00', 'C055:00', 'swstate'];
const DUMPS = ['memaux 2000 2007', 'memmain 2000 2007', 'memaux 2228 222f', 'memmain 2228 222f'];
const TAIL = ['C051:00', 'C050:00', 'runvbl'];

const variants = {
  base: [...SETUP, 'runvbl', `loadbin ${auxBin} 2000`, 'C054:00', 'swstate', 'runvbl', `loadbin ${mainBin} 2000`,
    ...DUMPS, ...TAIL, `screenshot ${join(DIAG, 'base.png')} --vbl`],
  probe1: [...SETUP, 'runvbl', `loadbin ${auxBin} 2000`, ...DUMPS.slice(0, 2),
    'C054:00', 'swstate', 'runvbl', `loadbin ${mainBin} 2000`, ...DUMPS, ...TAIL,
    `screenshot ${join(DIAG, 'probe1.png')} --vbl`],
  settle: [...SETUP, 'runvbl', `loadbin ${auxBin} 2000`, 'C054:00', 'swstate', 'runvbl', 'swstate', 'runvbl', 'swstate',
    `loadbin ${mainBin} 2000`, ...DUMPS, ...TAIL, `screenshot ${join(DIAG, 'settle.png')} --vbl`],
  swap: ['reset', 'C050:00', 'C052:00', 'C057:00', 'C05E:00', 'C00D:00', 'C001:00', 'swstate', 'runvbl',
    `loadbin ${mainBin} 2000`, 'C055:00', 'swstate', 'runvbl', `loadbin ${auxBin} 2000`,
    ...DUMPS, ...TAIL, `screenshot ${join(DIAG, 'swap.png')} --vbl`],
  theirs: [...SETUP, 'runvbl', `loadbin ${auxBin} 2000`, 'C054:00', 'swstate', 'runvbl', `loadbin ${mainBin} 2000`,
    ...DUMPS, ...TAIL, `screenshot ${join(DIAG, 'theirs.png')} --vbl`, 'swstate'],
};

const dumpLines = (out) => {
  const lines = [];
  const re = /^JACE>([0-9A-Fa-f]{4}): ((?:[0-9A-Fa-f]{2} )+)\s*\|/gm;
  let m;
  while ((m = re.exec(out))) lines.push(`${m[1]}: ${m[2].trim()}`);
  return lines;
};
for (const [name, cmds] of Object.entries(variants)) {
  let sawMain = false;
  for (let attempt = 1; attempt <= 3 && !sawMain; attempt++) {
    const input = cmds.join('\n') + '\n';
    const res = spawnSync('timeout', ['180', 'mvn', '-q', 'exec:java', '-Dexec.mainClass=jace.JaceLauncher', '-Dexec.args=--terminal'],
      { cwd: JACE, input, encoding: 'utf8', timeout: 200000 });
    const out = (res.stdout ?? '') + (res.stderr ?? '');
    writeFileSync(join(DIAG, `${name}-a${attempt}.log`), out);
    const dumps = dumpLines(out);
    console.log(`\n--- ${name} attempt ${attempt} (exit ${res.status}) ---`);
    for (const d of dumps) console.log('   ', d);
    sawMain = dumps.some((d) => d.split(': ')[1] === MAIN_HEX);
    const sawAux = dumps.some((d) => d.split(': ')[1] === AUX_HEX);
    console.log(`    -> aux-blob dump seen: ${sawAux}, main-blob dump seen: ${sawMain}`);
  }
  if (!sawMain) console.log(`\n!!! ${name}: main blob NEVER appeared in any dump after 3 attempts`);
}