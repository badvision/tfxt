/**
 * reconstruct.mjs — rebuild the memory state behind each tools/refshots
 * manifest capture.
 *
 * For every capture in tools/refshots/manifest.json this replays the recorded
 * jace command log (jaceCommandLog) against a zeroed 64KiB main + 64KiB aux
 * image:
 *
 *   - "reset"            -> jace post-reset switch state (TEXT on, rest off;
 *                           verified against tools/refshots/logs/mode0.log).
 *   - "<addr>:<val>"     -> soft-switch poke. State = (addr === on-address),
 *                           per jace SoftSwitches.java (JACE_NOTES §a);
 *                           DHIRES addresses are inverted (on=$C05E,
 *                           off=$C05F). ANY-trigger switches (TEXT/MIXED/
 *                           PAGE2/HIRES/DHIRES) fire on read or write, but
 *                           the command log only contains writes, and the
 *                           "swstate" query reads status registers
 *                           ($C01x/$C07x), not toggle addresses, so plain
 *                           write semantics reproduce the recorded states.
 *   - "loadbin f a"      -> copy the blob into the bank jace would route the
 *                           write to: with 80STORE on, $400-$7FF (and
 *                           $2000-$3FFF when HIRES on) go via PAGE2
 *                           (on=aux, off=main), RAMWRT ignored for those
 *                           ranges (docs/REFSHOTS.md, RAM128k.java);
 *                           otherwise main (RAMWRT is never toggled here).
 *   - "swstate"/"runvbl"/"screenshot"/"showtext" -> queries, no memory effect.
 *
 * Cross-checks (all reported per capture):
 *   1. emulated switch state after each poke == manifest softSwitchSequence
 *      recorded state;
 *   2. emulated load-bank routing == manifest memoryWrites[].bank;
 *   3. switch state (80STORE/PAGE2/HIRES) at each loadbin == the jace log's
 *      RAM128k "Pre-config memory state" line from the matching loadBinary
 *      block (blocks also carry size + address, checked against the command);
 *   4. final emulated switch state == the last "Current SoftSwitch states"
 *      block in the capture log;
 *   5. blob file size == manifest sizeBytes == log "Loading N bytes".
 *
 * Pure node, no engine dependency. Used by run.mjs and standalone.
 */

import { readFileSync } from 'node:fs';

export const MEM_SIZE = 0x10000;

/** jace post-reset soft-switch state. Verified against
 *  tools/refshots/logs/mode0.log (capture with zero pokes): Text=ON,
 *  80Store/80COL/Mixed/Page2/Hires/Double-hires/RAMRD/RAMWRT/... all OFF. */
export const JACE_RESET_SWITCHES = Object.freeze({
  store80: false,
  ramReadAux: false,
  ramWriteAux: false,
  cxrom: false,
  altZp: false,
  slotC3Rom: false,
  col80: false,
  altCharset: false,
  textOn: true, // <- jace reset has TEXT on (mode0.log swstate)
  mixed: false,
  page2: false,
  hires: false,
  dhires: false,
});

/** Soft-switch address map — jace SoftSwitches.java via JACE_NOTES §a.
 *  Note DHIRES inversion: on=$C05E, off=$C05F. */
const SWITCH_DEFS = [
  { off: 0xc000, on: 0xc001, key: 'store80', label: '80STORE', trigger: 'write' },
  { off: 0xc002, on: 0xc003, key: 'ramReadAux', label: 'RAMRD', trigger: 'write' },
  { off: 0xc004, on: 0xc005, key: 'ramWriteAux', label: 'RAMWRT', trigger: 'write' },
  { off: 0xc006, on: 0xc007, key: 'cxrom', label: 'CXROM', trigger: 'write' },
  { off: 0xc008, on: 0xc009, key: 'altZp', label: 'AUXZP', trigger: 'write' },
  { off: 0xc00a, on: 0xc00b, key: 'slotC3Rom', label: 'C3ROM', trigger: 'write' },
  { off: 0xc00c, on: 0xc00d, key: 'col80', label: '80COL', trigger: 'write' },
  { off: 0xc00e, on: 0xc00f, key: 'altCharset', label: 'ALTCH', trigger: 'write' },
  { off: 0xc050, on: 0xc051, key: 'textOn', label: 'TEXT', trigger: 'any' },
  { off: 0xc052, on: 0xc053, key: 'mixed', label: 'MIXED', trigger: 'any' },
  { off: 0xc054, on: 0xc055, key: 'page2', label: 'PAGE2', trigger: 'any' },
  { off: 0xc056, on: 0xc057, key: 'hires', label: 'HIRES', trigger: 'any' },
  { off: 0xc05f, on: 0xc05e, key: 'dhires', label: 'DHIRES', trigger: 'any' },
];

/** manifest softSwitchSequence `switch` label -> state key. */
const LABEL_TO_KEY = Object.fromEntries(SWITCH_DEFS.map((d) => [d.label, d.key]));

/** jace `swstate` log line prefix -> state key (anchored patterns). */
const LOG_LINE_MAP = [
  [/^\s*80Store:/, 'store80'],
  [/^\s*AuxRead \(RAMRD\)/, 'ramReadAux'],
  [/^\s*AuxWrite \(RAMWRT\)/, 'ramWriteAux'],
  [/^\s*IntCXROM/, 'cxrom'],
  [/^\s*AuxZeroPage/, 'altZp'],
  [/^\s*C3ROM/, 'slotC3Rom'],
  [/^\s*80ColumnVideo/, 'col80'],
  [/^\s*Mousetext/, 'altCharset'],
  [/^\s*Text:/, 'textOn'],
  [/^\s*Mixed:/, 'mixed'],
  [/^\s*Page2:/, 'page2'],
  [/^\s*Hires:/, 'hires'],
  [/^\s*Double-hires/, 'dhires'],
];

/** jace RAM128k "Pre-config memory state" line -> {store80, page2, hires}.
 *  Token layout: R<ramrd>_L0R_!CX_C3_C86_<80S|''>_P<1|2>_H<0|1>_Z0_0;...
 *  (empty slot between the double underscore = 80STORE off). */
function parsePreConfig(line) {
  const m = /Pre-config memory state:\s*(\S+)/.exec(line);
  if (!m) return null;
  const tok = m[1].split(';')[0].split('_');
  let store80 = false;
  let page2 = null;
  let hires = null;
  for (const t of tok) {
    if (t === '80S') store80 = true;
    else if (/^P[12]$/.test(t)) page2 = t === 'P2';
    else if (/^H[01]$/.test(t)) hires = t === 'H1';
  }
  return { store80, page2, hires };
}

/** Scan a capture log for jace loadBinary blocks (one per loadbin command,
 *  in order): pre-config RAM128k state + loaded size + load address. */
function scanLogFile(logPath) {
  const out = { blocks: [], warnings: [] };
  let text;
  try {
    text = readFileSync(logPath, 'utf8');
  } catch (e) {
    out.warnings.push(`cannot read log ${logPath}: ${e.message}`);
    return out;
  }
  let cur = null;
  for (const line of text.split('\n')) {
    const pre = parsePreConfig(line);
    if (pre) {
      cur = { preConfig: pre, size: null, addr: null };
      out.blocks.push(cur);
      continue;
    }
    if (!cur) continue;
    const loading = /Loading (\d+) bytes starting at \$([0-9A-Fa-f]+)/.exec(line);
    if (loading) {
      cur.size = parseInt(loading[1], 10);
      cur.addr = parseInt(loading[2], 16);
    }
    if (/Successfully loaded (\d+) bytes to \$([0-9A-Fa-f]+)/.test(line)) {
      const m = /Successfully loaded (\d+) bytes to \$([0-9A-Fa-f]+)/.exec(line);
      if (cur.size === null) {
        cur.size = parseInt(m[1], 10);
        cur.addr = parseInt(m[2], 16);
      }
      cur = null;
    }
  }
  return out;
}

/** Parse the LAST "Current SoftSwitch states" block of a log file. */
function parseFinalSwstate(logPath) {
  let text;
  try {
    text = readFileSync(logPath, 'utf8');
  } catch {
    return null;
  }
  const idx = text.lastIndexOf('Current SoftSwitch states:');
  if (idx < 0) return null;
  const state = {};
  for (const line of text.slice(idx).split('\n').slice(1)) {
    if (!line.trim()) break;
    let matched = false;
    for (const [re, key] of LOG_LINE_MAP) {
      if (re.test(line)) {
        const on = /=\s*ON\b/.test(line);
        const off = /=\s*OFF\b/.test(line);
        if (on || off) state[key] = on;
        matched = true;
        break;
      }
    }
    if (!matched && !/Pushbutton|Paddle/.test(line) && Object.keys(state).length) {
      break; // unknown line after the block started — end of interest
    }
  }
  return Object.keys(state).length ? state : null;
}

/**
 * Bank jace routes a CPU write to `addr` through, given switch state.
 * REFSHOTS.md / RAM128k.java: 80STORE on -> video ranges via PAGE2
 * (on=aux, off=main); otherwise main (RAMWRT is never toggled in these
 * captures and is ignored for the video ranges anyway).
 */
export function routeWriteBank(addr, sw) {
  if (addr >= 0x0400 && addr <= 0x07ff) {
    return sw.store80 ? (sw.page2 ? 'aux' : 'main') : 'main';
  }
  if (addr >= 0x2000 && addr <= 0x3fff) {
    return sw.store80 && sw.hires ? (sw.page2 ? 'aux' : 'main') : 'main';
  }
  return 'main';
}

/**
 * Reconstruct one capture. Returns:
 *   { id, main, aux, switches, checks, warnings, loads }
 * where checks = [{name, ok, detail}] and loads = per-loadbin audit records.
 */
export function reconstructCapture(capture) {
  const checks = [];
  const warnings = [];
  const loads = [];
  const main = new Uint8Array(MEM_SIZE);
  const aux = new Uint8Array(MEM_SIZE);
  const sw = { ...JACE_RESET_SWITCHES };

  const logScan = capture.log ? scanLogFile(capture.log) : { blocks: [], warnings: [] };
  warnings.push(...logScan.warnings);
  const cmdLoadbins = capture.jaceCommandLog.filter((c) => c.startsWith('loadbin '));
  if (logScan.blocks.length !== cmdLoadbins.length) {
    warnings.push(
      `log loadBinary block count ${logScan.blocks.length} != command-log loadbin count ${cmdLoadbins.length}`,
    );
  }

  let ssIdx = 0; // softSwitchSequence cursor
  let writeIdx = 0; // memoryWrites cursor
  let blockIdx = 0; // log loadBinary-block cursor

  for (const cmd of capture.jaceCommandLog) {
    if (
      cmd === 'reset' ||
      cmd === 'swstate' ||
      cmd === 'runvbl' ||
      cmd === 'showtext' ||
      cmd.startsWith('screenshot')
    ) {
      if (cmd === 'reset') Object.assign(sw, JACE_RESET_SWITCHES);
      continue;
    }

    const poke = /^([0-9A-Fa-f]{4}):([0-9A-Fa-f]{2})$/.exec(cmd);
    if (poke) {
      const addr = parseInt(poke[1], 16);
      const def = SWITCH_DEFS.find((d) => d.off === addr || d.on === addr);
      if (!def) {
        warnings.push(`poke to unmapped address ${cmd}`);
        continue;
      }
      sw[def.key] = addr === def.on;
      const rec = capture.softSwitchSequence[ssIdx];
      if (rec && rec.command.toUpperCase() === cmd.toUpperCase()) {
        const expectedKey = LABEL_TO_KEY[rec.switch];
        const okKey = expectedKey === def.key;
        const okState = rec.state === (sw[def.key] ? 'on' : 'off');
        checks.push({
          name: `${cmd} -> ${def.label}`,
          ok: okKey && okState,
          detail: `emulated ${def.label}=${sw[def.key] ? 'on' : 'off'}; manifest ${rec.switch}=${rec.state}`,
        });
        ssIdx++;
      } else if (rec) {
        warnings.push(`poke ${cmd} out of sync with softSwitchSequence (expected ${rec.command})`);
      }
      continue;
    }

    const load = /^loadbin\s+(\S+)\s+([0-9A-Fa-f]+)$/.exec(cmd);
    if (load) {
      const file = load[1];
      const addr = parseInt(load[2], 16);
      const rec = capture.memoryWrites[writeIdx++];
      const block = logScan.blocks[blockIdx++];
      if (!rec) {
        warnings.push(`loadbin without manifest memoryWrites entry: ${cmd}`);
        continue;
      }
      if (rec.blobFile !== file) warnings.push(`loadbin file mismatch: log=${file} manifest=${rec.blobFile}`);
      if (parseInt(rec.loadAddress, 16) !== addr) {
        warnings.push(`loadbin address mismatch: log=${addr.toString(16)} manifest=${rec.loadAddress}`);
      }

      // 1. emulated routing vs manifest bank
      const bank = routeWriteBank(addr, sw);
      checks.push({
        name: `loadbin @0x${addr.toString(16)} bank`,
        ok: bank === rec.bank,
        detail: `emulated=${bank} manifest=${rec.bank} (80STORE=${sw.store80} PAGE2=${sw.page2} HIRES=${sw.hires})`,
      });
      // 2. jace RAM128k pre-config line vs emulated switch state at load time.
      //    The config string only tracks PAGE2/HIRES while 80STORE is on
      //    (they only affect routing then), so with 80STORE off only the
      //    80STORE flag is comparable.
      if (block?.preConfig) {
        const pre = block.preConfig;
        const ok =
          pre.store80 === sw.store80 &&
          (!sw.store80 || (pre.page2 === sw.page2 && pre.hires === sw.hires));
        checks.push({
          name: `loadbin @0x${addr.toString(16)} pre-config`,
          ok,
          detail: `RAM128k pre-config 80S=${pre.store80} P=${pre.page2} H=${pre.hires}; emulated 80S=${sw.store80} P=${sw.page2} H=${sw.hires}`,
        });
        if (block.addr !== null && block.addr !== addr) {
          warnings.push(`log loadBinary address $${block.addr.toString(16)} != command $${addr.toString(16)}`);
        }
        if (block.size !== null) {
          const bytes0 = readFileSync(file);
          if (block.size !== bytes0.length) {
            warnings.push(`log loadBinary size ${block.size} != blob file size ${bytes0.length}`);
          }
        }
      } else {
        warnings.push(`no RAM128k loadBinary block found for loadbin @0x${addr.toString(16)}`);
      }

      // 3. load the blob
      const bytes = readFileSync(file);
      if (bytes.length !== rec.sizeBytes) {
        warnings.push(`blob ${file}: ${bytes.length} bytes != manifest sizeBytes ${rec.sizeBytes}`);
      }
      if (addr + bytes.length > MEM_SIZE) warnings.push(`blob @0x${addr.toString(16)} overflows 64KiB`);
      const target = bank === 'aux' ? aux : main;
      target.set(bytes.subarray(0, Math.min(bytes.length, MEM_SIZE - addr)), addr);
      loads.push({ file, addr, bank, sizeBytes: bytes.length });
      continue;
    }

    warnings.push(`unrecognized command: ${cmd}`);
  }

  if (ssIdx !== capture.softSwitchSequence.length) {
    warnings.push(`softSwitchSequence not fully consumed (${ssIdx}/${capture.softSwitchSequence.length})`);
  }
  if (writeIdx !== capture.memoryWrites.length) {
    warnings.push(`memoryWrites not fully consumed (${writeIdx}/${capture.memoryWrites.length})`);
  }

  // 4. final switch state vs the log's last swstate block
  const finalLog = capture.log ? parseFinalSwstate(capture.log) : null;
  if (finalLog) {
    for (const [key, want] of Object.entries(finalLog)) {
      checks.push({
        name: `final ${key}`,
        ok: sw[key] === want,
        detail: `emulated=${sw[key]} log=${want}`,
      });
    }
  } else {
    warnings.push('no swstate block found in capture log');
  }

  return { id: capture.id, main, aux, switches: sw, checks, warnings, loads };
}