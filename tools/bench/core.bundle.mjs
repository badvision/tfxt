// src/core/memory.ts
var MEM_SIZE = 65536;
var SOFT_SWITCHES = [
  { off: 49152, on: 49153, key: "store80", trigger: "write", status: 49176 },
  { off: 49154, on: 49155, key: "ramReadAux", trigger: "write", status: 49171 },
  { off: 49156, on: 49157, key: "ramWriteAux", trigger: "write", status: 49172 },
  { off: 49158, on: 49159, key: "cxrom", trigger: "write", status: 49173 },
  { off: 49160, on: 49161, key: "altZp", trigger: "write", status: 49174 },
  { off: 49162, on: 49163, key: "slotC3Rom", trigger: "write", status: 49175 },
  { off: 49164, on: 49165, key: "col80", trigger: "write", status: 49183 },
  { off: 49166, on: 49167, key: "altCharset", trigger: "write", status: 49182 },
  { off: 49232, on: 49233, key: "textOn", trigger: "any", status: 49178 },
  { off: 49234, on: 49235, key: "mixed", trigger: "any", status: 49179 },
  { off: 49236, on: 49237, key: "page2", trigger: "any", status: 49180 },
  { off: 49238, on: 49239, key: "hires", trigger: "any", status: 49181 },
  // DHIRES: on-address $C05E, off-address $C05F (note the inversion).
  { off: 49247, on: 49246, key: "dhires", trigger: "any", status: 49279 }
];
function defaultSwitches() {
  return {
    store80: false,
    ramReadAux: false,
    ramWriteAux: false,
    cxrom: false,
    altZp: false,
    slotC3Rom: false,
    col80: false,
    altCharset: false,
    textOn: false,
    mixed: false,
    page2: false,
    hires: false,
    dhires: false
  };
}
var AppleIIMemory = class _AppleIIMemory {
  main;
  aux;
  switches;
  constructor(main, aux, switches) {
    this.main = main ?? new Uint8Array(MEM_SIZE);
    this.aux = aux ?? new Uint8Array(MEM_SIZE);
    this.switches = { ...defaultSwitches(), ...switches };
  }
  // ---- video page selection ------------------------------------------------
  /** PAGE2 && !80STORE selects the displayed page (jace configureVideoMode). */
  get videoPage2() {
    return this.switches.page2 && !this.switches.store80;
  }
  /** jace dhgrMode = 80COL && DHIRES && HIRES. */
  get dhgrActive() {
    return this.switches.col80 && this.switches.dhires && this.switches.hires;
  }
  // ---- physical (video-side) access ----------------------------------------
  readVideo(bank, addr) {
    return (bank === "main" ? this.main : this.aux)[addr & 65535];
  }
  // ---- CPU-side dispatch ----------------------------------------------------
  /** CPU read with soft-switch bank dispatch. Soft-switch region reads return
   *  status (0x80*state) for defined status addresses, toggle ANY-trigger
   *  switches, and return 0 elsewhere. */
  read(addr) {
    addr &= 65535;
    if (addr >= 49152 && addr <= 49279) {
      return this.accessSwitch(addr, false);
    }
    return this.dispatchRead(addr);
  }
  dispatchRead(addr) {
    if (addr <= 511) {
      return (this.switches.altZp ? this.aux : this.main)[addr];
    }
    if (addr >= 512 && addr <= 1023) {
      return (this.switches.ramReadAux ? this.aux : this.main)[addr];
    }
    if (addr >= 1024 && addr <= 2047) {
      const bank = this.switches.store80 && this.switches.page2 ? "aux" : "main";
      return this[bank][addr];
    }
    if (addr >= 2048 && addr <= 3071) {
      return this.main[addr];
    }
    if (addr >= 8192 && addr <= 16383) {
      const bank = this.switches.store80 && this.switches.hires && this.switches.page2 ? "aux" : "main";
      return this[bank][addr];
    }
    return this.main[addr];
  }
  write(addr, value) {
    addr &= 65535;
    if (addr >= 49152 && addr <= 49279) {
      this.accessSwitch(addr, true);
      return;
    }
    this.dispatchWrite(addr, value & 255);
  }
  dispatchWrite(addr, value) {
    if (addr <= 511) {
      (this.switches.altZp ? this.aux : this.main)[addr] = value;
      return;
    }
    if (addr >= 512 && addr <= 1023) {
      (this.switches.ramWriteAux ? this.aux : this.main)[addr] = value;
      return;
    }
    if (addr >= 1024 && addr <= 2047) {
      const bank = this.switches.store80 && this.switches.page2 ? "aux" : "main";
      this[bank][addr] = value;
      return;
    }
    if (addr >= 2048 && addr <= 3071) {
      this.main[addr] = value;
      return;
    }
    if (addr >= 8192 && addr <= 16383) {
      const bank = this.switches.store80 && this.switches.hires && this.switches.page2 ? "aux" : "main";
      this[bank][addr] = value;
      return;
    }
    this.main[addr] = value;
  }
  /** Access a soft-switch address. Returns the value a read would produce
   *  (0x80 * state for defined switches, 0 for undefined I/O space). */
  accessSwitch(addr, isWrite) {
    for (const def of SOFT_SWITCHES) {
      if (addr === def.off || addr === def.on) {
        if (isWrite || def.trigger === "any") {
          this.switches[def.key] = addr === def.on;
        }
        return def.status !== void 0 ? this.readStatus(def.status) : 0;
      }
    }
    return this.readStatus(addr);
  }
  readStatus(addr) {
    for (const def of SOFT_SWITCHES) {
      if (def.status === addr) {
        return this.switches[def.key] ? 128 : 0;
      }
    }
    return 0;
  }
  // ---- snapshots (Z timeline) ------------------------------------------------
  snapshot() {
    return {
      main: this.main.slice(),
      aux: this.aux.slice(),
      switches: { ...this.switches }
    };
  }
  static fromSnapshot(image) {
    return new _AppleIIMemory(image.main.slice(), image.aux.slice(), image.switches);
  }
  /** Apply a sparse patch in place (used by timeline playback). */
  applyPatch(bank, address, value) {
    this[bank][address & 65535] = value & 255;
  }
};

// src/core/tables.ts
function byteDoubler(b) {
  const num = (b & 64) << 6 | (b & 32) << 5 | (b & 16) << 4 | (b & 8) << 3 | (b & 4) << 2 | (b & 2) << 1 | b & 1;
  return num | num << 1;
}
var HGR_TO_DHGR = buildHgrToDhgr();
var HGR_TO_DHGR_BW = buildHgrToDhgrBw();
function buildHgrToDhgr() {
  const t = new Int32Array(512 * 256);
  for (let bb1 = 0; bb1 < 512; bb1++) {
    for (let bb2 = 0; bb2 < 256; bb2++) {
      let value = (bb1 & 385) >= 257 ? 1 : 0;
      let b1 = byteDoubler(bb1 & 127);
      if ((bb1 & 128) !== 0) b1 <<= 1;
      let b2 = byteDoubler(bb2 & 127);
      if ((bb2 & 128) !== 0) b2 <<= 1;
      if ((bb1 & 64) === 64 && (bb2 & 1) !== 0) b2 |= 1;
      value |= b1 | b2 << 14;
      if ((bb2 & 64) !== 0) value |= 268435456;
      t[bb1 * 256 + bb2] = value;
    }
  }
  return t;
}
function buildHgrToDhgrBw() {
  const t = new Int32Array(256 * 256);
  for (let b1 = 0; b1 < 256; b1++) {
    for (let b2 = 0; b2 < 256; b2++) {
      t[b1 * 256 + b2] = byteDoubler(b1) | byteDoubler(b2) << 14;
    }
  }
  return t;
}
function textOffset(row) {
  return ((row & 7) << 7) + 40 * (row >> 3);
}
function hiresOffset(y) {
  return textOffset(y >> 3) + ((y & 7) << 10);
}
var CHAR_MAP1 = buildCharMap(1);
var CHAR_MAP2 = buildCharMap(2);
var CHAR_MAP3 = buildCharMap(3);
function buildCharMap(map) {
  const m = new Int32Array(256);
  for (let b = 0; b < 256; b++) {
    const mod = b % 32;
    if (b < 32) {
      m[b] = mod + 192;
    } else if (b < 64) {
      m[b] = mod + 160;
    } else if (b < 96) {
      if (map === 1) m[b] = mod + 192;
      else if (map === 2) m[b] = mod + 64;
      else m[b] = mod === 6 ? 17 : mod === 7 ? 18 : mod + 128;
    } else if (b < 128) {
      m[b] = map === 1 ? mod + 160 : map === 2 ? mod + 32 : mod + 224;
    } else if (b < 160) {
      m[b] = mod + 64;
    } else if (b < 192) {
      m[b] = mod + 32;
    } else if (b < 224) {
      m[b] = mod + 64;
    } else {
      m[b] = mod + 96;
    }
  }
  return m;
}
var TIMING = {
  cyclesPerLine: 65,
  fetchCyclesPerLine: 40,
  hblankTicks: 25,
  totalLines: 262,
  visibleLines: 192,
  cyclesPerFrame: 17030,
  cpuClockHz: 1020484,
  /** Mode-change delays in ticks (jace SoftSwitches.java:71-116). */
  delays: { text: 2, mixed: 2, page2: 1, hires: 1, store80WithPage2: 1, col80: 0, altCh: 0, dhires: 0 }
};

// src/core/geometry.ts
var BUFFER_WIDTH = 560;
var BUFFER_HEIGHT = 384;
var NATIVE_LINES = 192;
var MODE_GEOMETRY = [
  { mode: 0, pixelWidth: 14, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: "text 40col: char cell 14x16" },
  { mode: 1, pixelWidth: 7, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: "text 80col: char cell 7x16" },
  { mode: 2, pixelWidth: 14, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: "lo-res: cell 14x8, 48 half-rows" },
  { mode: 3, pixelWidth: 7, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: "double lo-res: cell 7x8" },
  { mode: 4, pixelWidth: 2, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: "hi-res: pixel 2x2" },
  { mode: 5, pixelWidth: 1, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: "DHGR: pixel 1x2" },
  { mode: 6, pixelWidth: 1, rowsPerData: 2, dataRows: 192, bytesPerRow: 40, note: "DHGR + hi-bit gating: pixel 1x2" },
  { mode: 7, pixelWidth: 3.5, rowsPerData: 4, dataRows: 96, bytesPerRow: 80, note: "chunky: pixel 3.5x2 (4 buffer rows per data row)" }
];
function mode7PixelX(k) {
  return Math.round(k * 3.5);
}

// src/core/palettes.ts
var PROVISIONAL_MAX_I = 0.5957;
var PROVISIONAL_MAX_Q = 0.5226;
var PROVISIONAL_MAX_LEVEL = 10;
var PROVISIONAL_LEVEL_WEIGHTS = [1, 1, 2, 4, 2, 1];
var PROVISIONAL_YIQ = [
  [0, 0, 0],
  [0.25, 0.5, 0.5],
  [0.25, -0.5, 0.5],
  [0.5, 0, 1],
  [0.25, -0.5, -0.5],
  [0.5, 0, 0],
  [0.5, -1, 0],
  [0.75, -0.5, 0.5],
  [0.25, 0.5, -0.5],
  [0.5, 1, 0],
  [0.5, 0, 0],
  [0.75, 0.5, 0.5],
  [0.5, 0, -1],
  [0.75, 0.5, -0.5],
  [0.75, -0.5, -0.5],
  [1, 0, 0]
];
var PROVISIONAL_FLAT16 = [
  [0, 0, 0],
  [208, 0, 48],
  [0, 0, 128],
  [255, 0, 255],
  [0, 128, 0],
  [128, 128, 128],
  [0, 0, 255],
  [96, 160, 255],
  [128, 80, 0],
  [255, 128, 0],
  [192, 192, 192],
  [255, 144, 128],
  [0, 255, 0],
  [255, 255, 0],
  [64, 255, 144],
  [255, 255, 255]
];
var PROVISIONAL_BLACK_ARGB = 4278190080;
var PROVISIONAL_WHITE_ARGB = 4294967295;
function clamp01(x) {
  return x < 0 ? 0 : Math.min(1, x);
}
function yiqToRgb(y, i, q) {
  const r = Math.trunc(clamp01(y + 0.956 * i + 0.621 * q) * 255);
  const g = Math.trunc(clamp01(y - 0.272 * i - 0.647 * q) * 255);
  const b = Math.trunc(clamp01(y - 1.105 * i + 1.702 * q) * 255);
  return [r, g, b];
}
function buildNtscPalettes(yiq, maxI = PROVISIONAL_MAX_I, maxQ = PROVISIONAL_MAX_Q, maxLevel = PROVISIONAL_MAX_LEVEL) {
  const solid = [];
  const text = [];
  for (let offset = 0; offset < 4; offset++) {
    const solidRow = [];
    const textRow = [];
    for (let pattern = 0; pattern < 128; pattern++) {
      let level = 0;
      for (let b = 0; b < 6; b++) {
        level += (pattern >> b & 1) * PROVISIONAL_LEVEL_WEIGHTS[b];
      }
      let col = pattern >> 2 & 15;
      for (let rot = 0; rot < offset; rot++) {
        col = (col & 8) >> 3 | col << 1 & 15;
      }
      const [yr, yi, yq] = yiq[col];
      const [sr, sg, sb] = yiqToRgb(yr, yi * maxI, yq * maxQ);
      const [tr, tg, tb] = yiqToRgb(level / maxLevel, yi * maxI, yq * maxQ);
      solidRow.push((255 << 24 | sr << 16 | sg << 8 | sb) >>> 0);
      textRow.push((255 << 24 | tr << 16 | tg << 8 | tb) >>> 0);
    }
    solid.push(solidRow);
    text.push(textRow);
  }
  return { solid, text };
}
function provisionalPaletteSource() {
  const { solid, text } = buildNtscPalettes(PROVISIONAL_YIQ);
  return {
    solidPaletteARGB: solid,
    textPaletteARGB: text,
    blackARGB: PROVISIONAL_BLACK_ARGB,
    whiteARGB: PROVISIONAL_WHITE_ARGB,
    flatPalette16RGB: PROVISIONAL_FLAT16
  };
}
function toArgb(v) {
  if (typeof v === "number" && Number.isInteger(v)) return v >>> 0;
  if (typeof v === "string" && /^0x[0-9a-fA-F]{1,8}$/.test(v)) return parseInt(v, 16) >>> 0;
  return null;
}
function toNumberTable(v, rows, cols) {
  if (!Array.isArray(v) || v.length !== rows) return null;
  const out = [];
  for (let r = 0; r < rows; r++) {
    const row = v[r];
    if (!Array.isArray(row) || row.length !== cols) return null;
    const nums = [];
    for (let c = 0; c < cols; c++) {
      const n = toArgb(row[c]);
      if (n === null) return null;
      nums.push(n);
    }
    out.push(nums);
  }
  return out;
}
function paletteSourceFromJson(json) {
  if (typeof json !== "object" || json === null) return null;
  const obj = json;
  if (obj["format"] !== "jace-colors-v1") return null;
  const ntsc = obj["ntscModel"];
  if (ntsc === void 0) return null;
  const solid = toNumberTable(ntsc["solidPaletteARGB"], 4, 128);
  const text = toNumberTable(ntsc["textPaletteARGB"], 4, 128);
  if (solid === null || text === null) return null;
  const mono = obj["monochrome"];
  const black = mono !== void 0 ? toArgb(mono["blackARGB"]) : null;
  const white = mono !== void 0 ? toArgb(mono["whiteARGB"]) : null;
  if (black === null || white === null) return null;
  const flat = obj["flatPalette16"];
  const flatRgb = flat?.["rgb"];
  if (!Array.isArray(flatRgb) || flatRgb.length !== 16) return null;
  const flat16 = [];
  for (const entry of flatRgb) {
    if (!Array.isArray(entry) || entry.length !== 3) return null;
    if (entry.some((c) => typeof c !== "number")) return null;
    flat16.push([entry[0], entry[1], entry[2]]);
  }
  return {
    solidPaletteARGB: solid,
    textPaletteARGB: text,
    blackARGB: black,
    whiteARGB: white,
    flatPalette16RGB: flat16
  };
}
function setPixel(data, offset, argb) {
  data[offset] = argb >>> 16 & 255;
  data[offset + 1] = argb >>> 8 & 255;
  data[offset + 2] = argb & 255;
  data[offset + 3] = argb >>> 24 & 255;
}

// src/core/glyphs.ts
var PROVISIONAL_GLYPH_BYTES = [127, 65, 65, 65, 65, 65, 65, 127];
function provisionalGlyphSource() {
  return {
    glyph(_charCode) {
      return PROVISIONAL_GLYPH_BYTES;
    }
  };
}
function glyphSourceFromJson(json) {
  if (typeof json !== "object" || json === null) return null;
  const obj = json;
  if (obj["format"] !== "apple2-textrom-v1") return null;
  const glyphs = obj["glyphs"];
  if (!Array.isArray(glyphs) || glyphs.length !== 256) return null;
  for (const g of glyphs) {
    if (!Array.isArray(g) || g.length !== 8) return null;
    for (const b of g) {
      if (typeof b !== "number" || !Number.isInteger(b) || b < 0 || b > 255) return null;
    }
  }
  const table = glyphs;
  return {
    glyph(charCode) {
      return table[charCode & 255];
    }
  };
}

// src/core/data/textrom.json
var textrom_default = { format: "apple2-textrom-v1", glyphs: [[0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [112, 96, 126, 49, 121, 48, 63, 2], [0, 24, 7, 0, 7, 12, 8, 112], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0], [8, 8, 8, 8, 8, 0, 8, 0], [20, 20, 20, 0, 0, 0, 0, 0], [20, 20, 62, 20, 62, 20, 20, 0], [8, 60, 10, 28, 40, 30, 8, 0], [6, 38, 16, 8, 4, 50, 48, 0], [4, 10, 10, 4, 42, 18, 44, 0], [8, 8, 8, 0, 0, 0, 0, 0], [8, 4, 2, 2, 2, 4, 8, 0], [8, 16, 32, 32, 32, 16, 8, 0], [8, 42, 28, 8, 28, 42, 8, 0], [0, 8, 8, 62, 8, 8, 0, 0], [0, 0, 0, 0, 8, 8, 4, 0], [0, 0, 0, 62, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 8, 0], [0, 32, 16, 8, 4, 2, 0, 0], [28, 34, 50, 42, 38, 34, 28, 0], [8, 12, 8, 8, 8, 8, 28, 0], [28, 34, 32, 24, 4, 2, 62, 0], [62, 32, 16, 24, 32, 34, 28, 0], [16, 24, 20, 18, 62, 16, 16, 0], [62, 2, 30, 32, 32, 34, 28, 0], [56, 4, 2, 30, 34, 34, 28, 0], [62, 32, 16, 8, 4, 4, 4, 0], [28, 34, 34, 28, 34, 34, 28, 0], [28, 34, 34, 60, 32, 16, 14, 0], [0, 0, 8, 0, 8, 0, 0, 0], [0, 0, 8, 0, 8, 8, 4, 0], [16, 8, 4, 2, 4, 8, 16, 0], [0, 0, 62, 0, 62, 0, 0, 0], [4, 8, 16, 32, 16, 8, 4, 0], [28, 34, 16, 8, 8, 0, 8, 0], [28, 34, 42, 58, 26, 2, 60, 0], [8, 20, 34, 34, 62, 34, 34, 0], [30, 34, 34, 30, 34, 34, 30, 0], [28, 34, 2, 2, 2, 34, 28, 0], [30, 34, 34, 34, 34, 34, 30, 0], [62, 2, 2, 30, 2, 2, 62, 0], [62, 2, 2, 30, 2, 2, 2, 0], [60, 2, 2, 2, 50, 34, 60, 0], [34, 34, 34, 62, 34, 34, 34, 0], [28, 8, 8, 8, 8, 8, 28, 0], [32, 32, 32, 32, 32, 34, 28, 0], [34, 18, 10, 6, 10, 18, 34, 0], [2, 2, 2, 2, 2, 2, 62, 0], [34, 54, 42, 42, 34, 34, 34, 0], [34, 34, 38, 42, 50, 34, 34, 0], [28, 34, 34, 34, 34, 34, 28, 0], [30, 34, 34, 30, 2, 2, 2, 0], [28, 34, 34, 34, 42, 18, 44, 0], [30, 34, 34, 30, 10, 18, 34, 0], [28, 34, 2, 28, 32, 34, 28, 0], [62, 8, 8, 8, 8, 8, 8, 0], [34, 34, 34, 34, 34, 34, 28, 0], [34, 34, 34, 34, 34, 20, 8, 0], [34, 34, 34, 42, 42, 54, 34, 0], [34, 34, 20, 8, 20, 34, 34, 0], [34, 34, 20, 8, 8, 8, 8, 0], [62, 32, 16, 8, 4, 2, 62, 0], [62, 6, 6, 6, 6, 6, 62, 0], [0, 2, 4, 8, 16, 32, 0, 0], [62, 48, 48, 48, 48, 48, 62, 0], [0, 0, 8, 20, 34, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 127], [4, 8, 16, 0, 0, 0, 0, 0], [0, 0, 28, 32, 60, 34, 60, 0], [2, 2, 30, 34, 34, 34, 30, 0], [0, 0, 60, 2, 2, 2, 60, 0], [32, 32, 60, 34, 34, 34, 60, 0], [0, 0, 28, 34, 62, 2, 60, 0], [24, 36, 4, 30, 4, 4, 4, 0], [0, 0, 28, 34, 34, 60, 32, 28], [2, 2, 30, 34, 34, 34, 34, 0], [8, 0, 12, 8, 8, 8, 28, 0], [16, 0, 24, 16, 16, 16, 18, 12], [2, 2, 34, 18, 14, 18, 34, 0], [12, 8, 8, 8, 8, 8, 28, 0], [0, 0, 54, 42, 42, 42, 34, 0], [0, 0, 30, 34, 34, 34, 34, 0], [0, 0, 28, 34, 34, 34, 28, 0], [0, 0, 30, 34, 34, 30, 2, 2], [0, 0, 60, 34, 34, 60, 32, 32], [0, 0, 58, 6, 2, 2, 2, 0], [0, 0, 60, 2, 28, 32, 30, 0], [4, 4, 30, 4, 4, 36, 24, 0], [0, 0, 34, 34, 34, 50, 44, 0], [0, 0, 34, 34, 34, 20, 8, 0], [0, 0, 34, 34, 42, 42, 54, 0], [0, 0, 34, 20, 8, 20, 34, 0], [0, 0, 34, 34, 34, 60, 32, 28], [0, 0, 62, 16, 8, 4, 62, 0], [56, 12, 12, 6, 12, 12, 56, 0], [8, 8, 8, 8, 8, 8, 8, 8], [14, 24, 24, 48, 24, 24, 14, 0], [44, 26, 0, 0, 0, 0, 0, 0], [0, 42, 20, 42, 20, 42, 0, 0], [16, 8, 54, 127, 63, 63, 126, 54], [16, 8, 54, 65, 33, 33, 74, 54], [0, 0, 2, 6, 14, 30, 54, 66], [127, 34, 20, 8, 8, 20, 42, 127], [0, 64, 32, 17, 10, 4, 4, 0], [127, 63, 95, 110, 117, 123, 123, 127], [63, 63, 63, 59, 57, 0, 121, 123], [127, 0, 127, 0, 127, 0, 0, 127], [8, 4, 2, 127, 2, 4, 8, 0], [0, 0, 0, 0, 0, 0, 0, 42], [8, 8, 8, 8, 73, 42, 28, 8], [8, 28, 42, 73, 8, 8, 8, 8], [127, 0, 0, 0, 0, 0, 0, 0], [64, 64, 64, 68, 70, 127, 6, 4], [63, 63, 63, 63, 63, 63, 63, 63], [19, 24, 28, 126, 28, 24, 16, 111], [100, 12, 28, 63, 28, 12, 4, 123], [64, 72, 8, 127, 62, 28, 72, 64], [64, 72, 28, 62, 127, 8, 72, 64], [0, 0, 0, 127, 0, 0, 0, 0], [1, 1, 1, 1, 1, 1, 1, 127], [8, 16, 32, 127, 32, 16, 8, 0], [42, 85, 42, 85, 42, 85, 42, 85], [85, 42, 85, 42, 85, 42, 85, 42], [0, 62, 65, 1, 1, 1, 127, 0], [0, 0, 63, 64, 64, 64, 127, 0], [64, 64, 64, 64, 64, 64, 64, 64], [8, 28, 62, 127, 62, 28, 8, 0], [127, 0, 0, 0, 0, 0, 0, 127], [20, 20, 119, 0, 119, 20, 20, 0], [127, 64, 64, 76, 76, 64, 64, 127], [1, 1, 1, 1, 1, 1, 1, 1], [127, 127, 127, 127, 127, 127, 127, 127], [119, 119, 119, 119, 119, 127, 119, 127], [107, 107, 107, 127, 127, 127, 127, 127], [107, 107, 65, 107, 65, 107, 107, 127], [119, 67, 117, 99, 87, 97, 119, 127], [121, 89, 111, 119, 123, 77, 79, 127], [123, 117, 117, 123, 85, 109, 83, 127], [119, 119, 119, 127, 127, 127, 127, 127], [119, 123, 125, 125, 125, 123, 119, 127], [119, 111, 95, 95, 95, 111, 119, 127], [119, 85, 99, 119, 99, 85, 119, 127], [127, 119, 119, 65, 119, 119, 127, 127], [127, 127, 127, 127, 119, 119, 123, 127], [127, 127, 127, 65, 127, 127, 127, 127], [127, 127, 127, 127, 127, 127, 119, 127], [127, 95, 111, 119, 123, 125, 127, 127], [99, 93, 77, 85, 89, 93, 99, 127], [119, 115, 119, 119, 119, 119, 99, 127], [99, 93, 95, 103, 123, 125, 65, 127], [65, 95, 111, 103, 95, 93, 99, 127], [111, 103, 107, 109, 65, 111, 111, 127], [65, 125, 97, 95, 95, 93, 99, 127], [71, 123, 125, 97, 93, 93, 99, 127], [65, 95, 111, 119, 123, 123, 123, 127], [99, 93, 93, 99, 93, 93, 99, 127], [99, 93, 93, 67, 95, 111, 113, 127], [127, 127, 119, 127, 119, 127, 127, 127], [127, 127, 119, 127, 119, 119, 123, 127], [111, 119, 123, 125, 123, 119, 111, 127], [127, 127, 65, 127, 65, 127, 127, 127], [123, 119, 111, 95, 111, 119, 123, 127], [99, 93, 111, 119, 119, 127, 119, 127], [99, 93, 85, 69, 101, 125, 67, 127], [119, 107, 93, 93, 65, 93, 93, 127], [97, 93, 93, 97, 93, 93, 97, 127], [99, 93, 125, 125, 125, 93, 99, 127], [97, 93, 93, 93, 93, 93, 97, 127], [65, 125, 125, 97, 125, 125, 65, 127], [65, 125, 125, 97, 125, 125, 125, 127], [67, 125, 125, 125, 77, 93, 67, 127], [93, 93, 93, 65, 93, 93, 93, 127], [99, 119, 119, 119, 119, 119, 99, 127], [95, 95, 95, 95, 95, 93, 99, 127], [93, 109, 117, 121, 117, 109, 93, 127], [125, 125, 125, 125, 125, 125, 65, 127], [93, 73, 85, 85, 93, 93, 93, 127], [93, 93, 89, 85, 77, 93, 93, 127], [99, 93, 93, 93, 93, 93, 99, 127], [97, 93, 93, 97, 125, 125, 125, 127], [99, 93, 93, 93, 85, 109, 83, 127], [97, 93, 93, 97, 117, 109, 93, 127], [99, 93, 125, 99, 95, 93, 99, 127], [65, 119, 119, 119, 119, 119, 119, 127], [93, 93, 93, 93, 93, 93, 99, 127], [93, 93, 93, 93, 93, 107, 119, 127], [93, 93, 93, 85, 85, 73, 93, 127], [93, 93, 107, 119, 107, 93, 93, 127], [93, 93, 107, 119, 119, 119, 119, 127], [65, 95, 111, 119, 123, 125, 65, 127], [65, 121, 121, 121, 121, 121, 65, 127], [127, 125, 123, 119, 111, 95, 127, 127], [65, 79, 79, 79, 79, 79, 65, 127], [127, 127, 119, 107, 93, 127, 127, 127], [127, 127, 127, 127, 127, 127, 127, 0], [123, 119, 111, 127, 127, 127, 127, 127], [127, 127, 99, 95, 67, 93, 67, 127], [125, 125, 97, 93, 93, 93, 97, 127], [127, 127, 67, 125, 125, 125, 67, 127], [95, 95, 67, 93, 93, 93, 67, 127], [127, 127, 99, 93, 65, 125, 67, 127], [103, 91, 123, 97, 123, 123, 123, 127], [127, 127, 99, 93, 93, 67, 95, 99], [125, 125, 97, 93, 93, 93, 93, 127], [119, 127, 115, 119, 119, 119, 99, 127], [111, 127, 103, 111, 111, 111, 109, 115], [125, 125, 93, 109, 113, 109, 93, 127], [115, 119, 119, 119, 119, 119, 99, 127], [127, 127, 73, 85, 85, 85, 93, 127], [127, 127, 97, 93, 93, 93, 93, 127], [127, 127, 99, 93, 93, 93, 99, 127], [127, 127, 97, 93, 93, 97, 125, 125], [127, 127, 67, 93, 93, 67, 95, 95], [127, 127, 69, 121, 125, 125, 125, 127], [127, 127, 67, 125, 99, 95, 97, 127], [123, 123, 97, 123, 123, 91, 103, 127], [127, 127, 93, 93, 93, 77, 83, 127], [127, 127, 93, 93, 93, 107, 119, 127], [127, 127, 93, 93, 85, 85, 73, 127], [127, 127, 93, 107, 119, 107, 93, 127], [127, 127, 93, 93, 93, 67, 95, 99], [127, 127, 65, 111, 119, 123, 65, 127], [71, 115, 115, 121, 115, 115, 71, 127], [119, 119, 119, 119, 119, 119, 119, 119], [113, 103, 103, 79, 103, 103, 113, 127], [83, 101, 127, 127, 127, 127, 127, 127], [127, 85, 107, 85, 107, 85, 127, 127]] };

// src/core/data/palettes.json
var palettes_default = { format: "jace-colors-v1", _comment: ["Exact color data extracted from the jace Apple //e emulator (source of truth for tfxt).", "All video color behavior lives in jace's Java video circuitry model, NOT in any ROM:", "jace/apple2e/VideoNTSC.java (NTSC/YIQ artifact renderer, the default and authentic path),", "jace/apple2e/VideoDHGR.java (fallback flat-RGB renderer + mode writers), jace/core/Palette.java.", "See tfxt/docs/JACE_NOTES.md sections a-f for the full model."], ntscModel: { _comment: "VideoNTSC.initNtscPalette() builds two 4-phase x 128-pattern ARGB palettes from these constants. Pixel = 7-bit pattern; palette entry = [phase][pattern] where phase = pixel index within 4 (i%4 in renderScanline). Reproduce exactly; do not substitute a textbook NTSC encoder.", maxI: 0.5957, maxQ: 0.5226, maxLevel: 10, levelWeights_bits0to5: [1, 1, 2, 4, 2, 1], yiqValues_16colors: [[0, 0, 0], [0.25, 0.5, 0.5], [0.25, -0.5, 0.5], [0.5, 0, 1], [0.25, -0.5, -0.5], [0.5, 0, 0], [0.5, -1, 0], [0.75, -0.5, 0.5], [0.25, 0.5, -0.5], [0.5, 1, 0], [0.5, 0, 0], [0.75, 0.5, 0.5], [0.5, 0, -1], [0.75, 0.5, -0.5], [0.75, -0.5, -0.5], [1, 0, 0]], yiqComment: "index = 4-bit color value; entries 5 and 10 are identical {0.5,0,0}; YIQ_VALUES[VideoNTSC.java:316-333]", algorithm: ["for phase in 0..3: for pattern in 0..127:", "  level = sum(bit(b)*weight[b] for b in 0..5)  # bits 0-5 of the 7-bit pattern", "  col = (pattern >> 2) & 0x0F; col = rotate-left-4bit(col, phase)  # color-clock phase rotation", "  solid[phase][pattern]  = yiqToRgb(YIQ[col].y, YIQ[col].i*maxI, YIQ[col].q*maxQ)   # Y fixed per color", "  text[phase][pattern]   = yiqToRgb(level/maxLevel, YIQ[col].i*maxI, YIQ[col].q*maxQ) # Y from run-length level (text-friendly)", "yiqToRgb(y,i,q): r=(int)clamp01(y+0.956i+0.621q)*255; g=(int)clamp01(y-0.272i-0.647q)*255; b=(int)clamp01(y-1.105i+1.702q)*255", "  (clamp to [0,1] BEFORE *255, truncate; VideoNTSC.yiqToRgbColor:381-386, normalize:392-397)", "active palette = SOLID_PALETTE unless the 'Text palette' config is on (useTextPalette), VideoNTSC.java:134,401"], solidPaletteARGB: [[4278190080, 4278190080, 4278190080, 4278190080, 4289790045, 4289790045, 4289790045, 4289790045, 4280297983, 4280297983, 4280297983, 4280297983, 4291963391, 4291963391, 4291963391, 4291963391, 4278222626, 4278222626, 4278222626, 4278222626, 4286545791, 4286545791, 4286545791, 4286545791, 4278233343, 4278233343, 4278233343, 4278233343, 4288719103, 4288719103, 4288719103, 4288719103, 4284372480, 4284372480, 4284372480, 4284372480, 4294923776, 4294923776, 4294923776, 4294923776, 4286545791, 4286545791, 4286545791, 4286545791, 4294934492, 4294934492, 4294934492, 4294934492, 4281128192, 4281128192, 4281128192, 4281128192, 4292793600, 4292793600, 4292793600, 4292793600, 4283301793, 4283301793, 4283301793, 4283301793, 4294967295, 4294967295, 4294967295, 4294967295, 4278190080, 4278190080, 4278190080, 4278190080, 4289790045, 4289790045, 4289790045, 4289790045, 4280297983, 4280297983, 4280297983, 4280297983, 4291963391, 4291963391, 4291963391, 4291963391, 4278222626, 4278222626, 4278222626, 4278222626, 4286545791, 4286545791, 4286545791, 4286545791, 4278233343, 4278233343, 4278233343, 4278233343, 4288719103, 4288719103, 4288719103, 4288719103, 4284372480, 4284372480, 4284372480, 4284372480, 4294923776, 4294923776, 4294923776, 4294923776, 4286545791, 4286545791, 4286545791, 4286545791, 4294934492, 4294934492, 4294934492, 4294934492, 4281128192, 4281128192, 4281128192, 4281128192, 4292793600, 4292793600, 4292793600, 4292793600, 4283301793, 4283301793, 4283301793, 4283301793, 4294967295, 4294967295, 4294967295, 4294967295], [4278190080, 4278190080, 4278190080, 4278190080, 4280297983, 4280297983, 4280297983, 4280297983, 4278222626, 4278222626, 4278222626, 4278222626, 4278233343, 4278233343, 4278233343, 4278233343, 4284372480, 4284372480, 4284372480, 4284372480, 4286545791, 4286545791, 4286545791, 4286545791, 4281128192, 4281128192, 4281128192, 4281128192, 4283301793, 4283301793, 4283301793, 4283301793, 4289790045, 4289790045, 4289790045, 4289790045, 4291963391, 4291963391, 4291963391, 4291963391, 4286545791, 4286545791, 4286545791, 4286545791, 4288719103, 4288719103, 4288719103, 4288719103, 4294923776, 4294923776, 4294923776, 4294923776, 4294934492, 4294934492, 4294934492, 4294934492, 4292793600, 4292793600, 4292793600, 4292793600, 4294967295, 4294967295, 4294967295, 4294967295, 4278190080, 4278190080, 4278190080, 4278190080, 4280297983, 4280297983, 4280297983, 4280297983, 4278222626, 4278222626, 4278222626, 4278222626, 4278233343, 4278233343, 4278233343, 4278233343, 4284372480, 4284372480, 4284372480, 4284372480, 4286545791, 4286545791, 4286545791, 4286545791, 4281128192, 4281128192, 4281128192, 4281128192, 4283301793, 4283301793, 4283301793, 4283301793, 4289790045, 4289790045, 4289790045, 4289790045, 4291963391, 4291963391, 4291963391, 4291963391, 4286545791, 4286545791, 4286545791, 4286545791, 4288719103, 4288719103, 4288719103, 4288719103, 4294923776, 4294923776, 4294923776, 4294923776, 4294934492, 4294934492, 4294934492, 4294934492, 4292793600, 4292793600, 4292793600, 4292793600, 4294967295, 4294967295, 4294967295, 4294967295], [4278190080, 4278190080, 4278190080, 4278190080, 4278222626, 4278222626, 4278222626, 4278222626, 4284372480, 4284372480, 4284372480, 4284372480, 4281128192, 4281128192, 4281128192, 4281128192, 4289790045, 4289790045, 4289790045, 4289790045, 4286545791, 4286545791, 4286545791, 4286545791, 4294923776, 4294923776, 4294923776, 4294923776, 4292793600, 4292793600, 4292793600, 4292793600, 4280297983, 4280297983, 4280297983, 4280297983, 4278233343, 4278233343, 4278233343, 4278233343, 4286545791, 4286545791, 4286545791, 4286545791, 4283301793, 4283301793, 4283301793, 4283301793, 4291963391, 4291963391, 4291963391, 4291963391, 4288719103, 4288719103, 4288719103, 4288719103, 4294934492, 4294934492, 4294934492, 4294934492, 4294967295, 4294967295, 4294967295, 4294967295, 4278190080, 4278190080, 4278190080, 4278190080, 4278222626, 4278222626, 4278222626, 4278222626, 4284372480, 4284372480, 4284372480, 4284372480, 4281128192, 4281128192, 4281128192, 4281128192, 4289790045, 4289790045, 4289790045, 4289790045, 4286545791, 4286545791, 4286545791, 4286545791, 4294923776, 4294923776, 4294923776, 4294923776, 4292793600, 4292793600, 4292793600, 4292793600, 4280297983, 4280297983, 4280297983, 4280297983, 4278233343, 4278233343, 4278233343, 4278233343, 4286545791, 4286545791, 4286545791, 4286545791, 4283301793, 4283301793, 4283301793, 4283301793, 4291963391, 4291963391, 4291963391, 4291963391, 4288719103, 4288719103, 4288719103, 4288719103, 4294934492, 4294934492, 4294934492, 4294934492, 4294967295, 4294967295, 4294967295, 4294967295], [4278190080, 4278190080, 4278190080, 4278190080, 4284372480, 4284372480, 4284372480, 4284372480, 4289790045, 4289790045, 4289790045, 4289790045, 4294923776, 4294923776, 4294923776, 4294923776, 4280297983, 4280297983, 4280297983, 4280297983, 4286545791, 4286545791, 4286545791, 4286545791, 4291963391, 4291963391, 4291963391, 4291963391, 4294934492, 4294934492, 4294934492, 4294934492, 4278222626, 4278222626, 4278222626, 4278222626, 4281128192, 4281128192, 4281128192, 4281128192, 4286545791, 4286545791, 4286545791, 4286545791, 4292793600, 4292793600, 4292793600, 4292793600, 4278233343, 4278233343, 4278233343, 4278233343, 4283301793, 4283301793, 4283301793, 4283301793, 4288719103, 4288719103, 4288719103, 4288719103, 4294967295, 4294967295, 4294967295, 4294967295, 4278190080, 4278190080, 4278190080, 4278190080, 4284372480, 4284372480, 4284372480, 4284372480, 4289790045, 4289790045, 4289790045, 4289790045, 4294923776, 4294923776, 4294923776, 4294923776, 4280297983, 4280297983, 4280297983, 4280297983, 4286545791, 4286545791, 4286545791, 4286545791, 4291963391, 4291963391, 4291963391, 4291963391, 4294934492, 4294934492, 4294934492, 4294934492, 4278222626, 4278222626, 4278222626, 4278222626, 4281128192, 4281128192, 4281128192, 4281128192, 4286545791, 4286545791, 4286545791, 4286545791, 4292793600, 4292793600, 4292793600, 4292793600, 4278233343, 4278233343, 4278233343, 4278233343, 4283301793, 4283301793, 4283301793, 4283301793, 4288719103, 4288719103, 4288719103, 4288719103, 4294967295, 4294967295, 4294967295, 4294967295]], textPaletteARGB: [[4278190080, 4279834905, 4279834905, 4281545523, 4288938064, 4290645097, 4290645097, 4292290179, 4282798079, 4284508671, 4284508671, 4286153471, 4293608191, 4294925567, 4294925567, 4294931967, 4278219285, 4278225967, 4278225967, 4278232392, 4284900966, 4286545791, 4286545791, 4288256409, 4278698751, 4280409087, 4280409087, 4282054143, 4289508863, 4291219455, 4291219455, 4292864255, 4281872128, 4283582720, 4283582720, 4285227520, 4292682496, 4294392832, 4294392832, 4294923776, 4286545791, 4288256409, 4288256409, 4289901234, 4294931151, 4294937833, 4294937833, 4294944255, 4278231552, 4279483392, 4279483392, 4281128192, 4288582912, 4290293504, 4290293504, 4291938304, 4282446485, 4284153774, 4284153774, 4285792200, 4293256677, 4294967295, 4294967295, 4294967295, 4278190080, 4279834905, 4279834905, 4281545523, 4288938064, 4290645097, 4290645097, 4292290179, 4282798079, 4284508671, 4284508671, 4286153471, 4293608191, 4294925567, 4294925567, 4294931967, 4278219285, 4278225967, 4278225967, 4278232392, 4284900966, 4286545791, 4286545791, 4288256409, 4278698751, 4280409087, 4280409087, 4282054143, 4289508863, 4291219455, 4291219455, 4292864255, 4281872128, 4283582720, 4283582720, 4285227520, 4292682496, 4294392832, 4294392832, 4294923776, 4286545791, 4288256409, 4288256409, 4289901234, 4294931151, 4294937833, 4294937833, 4294944255, 4278231552, 4279483392, 4279483392, 4281128192, 4288582912, 4290293504, 4290293504, 4291938304, 4282446485, 4284153774, 4284153774, 4285792200, 4293256677, 4294967295, 4294967295, 4294967295], [4278190080, 4279834905, 4279834905, 4281545523, 4279442680, 4281153279, 4281153279, 4282798079, 4278232392, 4279091042, 4279091042, 4280801403, 4278698751, 4280409087, 4280409087, 4282054143, 4283582720, 4285227520, 4285227520, 4286938112, 4284900966, 4286545791, 4286545791, 4288256409, 4282838784, 4284481280, 4284481280, 4286185216, 4284153774, 4285792200, 4285792200, 4287496161, 4287299638, 4288938064, 4288938064, 4290645097, 4288610559, 4290252799, 4290252799, 4291963391, 4286545791, 4288256409, 4288256409, 4289901234, 4287864063, 4289508863, 4289508863, 4291219455, 4292682496, 4294392832, 4294392832, 4294923776, 4294000540, 4294924726, 4294924726, 4294931151, 4291938304, 4293648902, 4293648902, 4294966048, 4293256677, 4294967295, 4294967295, 4294967295, 4278190080, 4279834905, 4279834905, 4281545523, 4279442680, 4281153279, 4281153279, 4282798079, 4278232392, 4279091042, 4279091042, 4280801403, 4278698751, 4280409087, 4280409087, 4282054143, 4283582720, 4285227520, 4285227520, 4286938112, 4284900966, 4286545791, 4286545791, 4288256409, 4282838784, 4284481280, 4284481280, 4286185216, 4284153774, 4285792200, 4285792200, 4287496161, 4287299638, 4288938064, 4288938064, 4290645097, 4288610559, 4290252799, 4290252799, 4291963391, 4286545791, 4288256409, 4288256409, 4289901234, 4287864063, 4289508863, 4289508863, 4291219455, 4292682496, 4294392832, 4294392832, 4294923776, 4294000540, 4294924726, 4294924726, 4294931151, 4291938304, 4293648902, 4293648902, 4294966048, 4293256677, 4294967295, 4294967295, 4294967295], [4278190080, 4279834905, 4279834905, 4281545523, 4278219285, 4278225967, 4278225967, 4278232392, 4286938112, 4288582912, 4288582912, 4290293504, 4282838784, 4284481280, 4284481280, 4286185216, 4288938064, 4290645097, 4290645097, 4292290179, 4284900966, 4286545791, 4286545791, 4288256409, 4294930176, 4294936842, 4294936842, 4294943268, 4293648902, 4294966048, 4294966048, 4294967097, 4278191070, 4279442680, 4279442680, 4281153279, 4278220276, 4278226943, 4278226943, 4278233343, 4286545791, 4288256409, 4288256409, 4289901234, 4282446485, 4284153774, 4284153774, 4285792200, 4288610559, 4290252799, 4290252799, 4291963391, 4284508671, 4286153471, 4286153471, 4287864063, 4294931151, 4294937833, 4294937833, 4294944255, 4293256677, 4294967295, 4294967295, 4294967295, 4278190080, 4279834905, 4279834905, 4281545523, 4278219285, 4278225967, 4278225967, 4278232392, 4286938112, 4288582912, 4288582912, 4290293504, 4282838784, 4284481280, 4284481280, 4286185216, 4288938064, 4290645097, 4290645097, 4292290179, 4284900966, 4286545791, 4286545791, 4288256409, 4294930176, 4294936842, 4294936842, 4294943268, 4293648902, 4294966048, 4294966048, 4294967097, 4278191070, 4279442680, 4279442680, 4281153279, 4278220276, 4278226943, 4278226943, 4278233343, 4286545791, 4288256409, 4288256409, 4289901234, 4282446485, 4284153774, 4284153774, 4285792200, 4288610559, 4290252799, 4290252799, 4291963391, 4284508671, 4286153471, 4286153471, 4287864063, 4294931151, 4294937833, 4294937833, 4294944255, 4293256677, 4294967295, 4294967295, 4294967295], [4278190080, 4279834905, 4279834905, 4281545523, 4283582720, 4285227520, 4285227520, 4286938112, 4292290179, 4294000540, 4294000540, 4294924726, 4294930176, 4294936842, 4294936842, 4294943268, 4279442680, 4281153279, 4281153279, 4282798079, 4284900966, 4286545791, 4286545791, 4288256409, 4293608191, 4294925567, 4294925567, 4294931967, 4294937833, 4294944255, 4294944255, 4294950911, 4278212864, 4278219285, 4278219285, 4278225967, 4278231552, 4279483392, 4279483392, 4281128192, 4286545791, 4288256409, 4288256409, 4289901234, 4291938304, 4293648902, 4293648902, 4294966048, 4278220276, 4278226943, 4278226943, 4278233343, 4279091042, 4280801403, 4280801403, 4282446485, 4287864063, 4289508863, 4289508863, 4291219455, 4293256677, 4294967295, 4294967295, 4294967295, 4278190080, 4279834905, 4279834905, 4281545523, 4283582720, 4285227520, 4285227520, 4286938112, 4292290179, 4294000540, 4294000540, 4294924726, 4294930176, 4294936842, 4294936842, 4294943268, 4279442680, 4281153279, 4281153279, 4282798079, 4284900966, 4286545791, 4286545791, 4288256409, 4293608191, 4294925567, 4294925567, 4294931967, 4294937833, 4294944255, 4294944255, 4294950911, 4278212864, 4278219285, 4278219285, 4278225967, 4278231552, 4279483392, 4279483392, 4281128192, 4286545791, 4288256409, 4288256409, 4289901234, 4291938304, 4293648902, 4293648902, 4294966048, 4278220276, 4278226943, 4278226943, 4278233343, 4279091042, 4280801403, 4280801403, 4282446485, 4287864063, 4289508863, 4289508863, 4291219455, 4293256677, 4294967295, 4294967295, 4294967295]], argbNote: "0xAARRGGBB as jace writes via PixelWriter.setArgb (alpha always 0xFF)" }, flatPalette16: { _comment: "jace/core/Palette.java:38-53 - flat RGB used ONLY by the fallback VideoDHGR renderer (and lo-res/dlores there). NTSC path does not use this; it derives color from the YIQ model above.", rgb: [[0, 0, 0], [208, 0, 48], [0, 0, 128], [255, 0, 255], [0, 128, 0], [128, 128, 128], [0, 0, 255], [96, 160, 255], [128, 80, 0], [255, 128, 0], [192, 192, 192], [255, 144, 128], [0, 255, 0], [255, 255, 0], [64, 255, 144], [255, 255, 255]] }, monochrome: { _comment: "BW path in VideoNTSC.renderScanline:287 - pixels with colorActive=false (text, and mode-6 RGB-mixed groups whose source byte high bit is 0) render BLACK or WHITE from the 7-bit pattern LSB. WHITE is retintable (VideoMode Amber/Green).", blackARGB: "0xFF000000", whiteARGB: "0xFFFFFFFF", amberWhite: "0xFFFF8000", greenWhite: "0xFF0CCC68" }, rgbMonitorMode6: { _comment: "No separate RGB-monitor color table exists in jace. Mode 6 (RGB monitor, 80COL + DHIRES + !HIRES mixed) is modeled by graphicsMode in VideoNTSC (rgbMode enum, VideoNTSC.java:409-436), driven by AN3($C05E)/80COL($C05F) write tracking (registerStateListeners:440-466). In MIX mode with dhgrMode && !hiresMode && enableVideo7, each 7-pixel group whose source DHGR byte high bit is 0 (useColor[], set in VideoDHGR.displayDoubleHires:438-441) renders monochrome (black/white), others render via the same NTSC palettes (VideoNTSC.renderScanline:280-290). graphicsMode default is COLOR (programs that never touch the RGB switches get color).", graphicsModeDerivation: "graphicsMode = f1 ? (f2 ? COLOR : MIX) : (f2 ? COLOR : BW)  # jace's deliberate simplification of the Brodener-patent RGB state machine; f1/f2 track last two of {80COL,AN3} writes; reset hook at $FA62 forces COLOR" } };

// src/core/data-loader.ts
var glyphSource = null;
var paletteSource = null;
function loadGlyphSource() {
  glyphSource ??= glyphSourceFromJson(textrom_default) ?? provisionalGlyphSource();
  return glyphSource;
}
function loadPaletteSource() {
  paletteSource ??= paletteSourceFromJson(palettes_default) ?? provisionalPaletteSource();
  return paletteSource;
}
function usingRealGlyphs() {
  return glyphSourceFromJson(textrom_default) !== null;
}
function usingRealPalettes() {
  return paletteSourceFromJson(palettes_default) !== null;
}

// src/core/colors.ts
function showDhgr(st, byteX, word) {
  const pos = byteX >> 1;
  st.colorActive[pos * 4] = 1;
  st.colorActive[pos * 4 + 1] = 1;
  st.colorActive[pos * 4 + 2] = 1;
  st.colorActive[pos * 4 + 3] = 1;
  st.words[pos] = word & 268435455;
}
function showBw(st, byteX, word) {
  const pos = byteX >> 1;
  st.colorActive[pos * 4] = 0;
  st.colorActive[pos * 4 + 1] = 0;
  st.colorActive[pos * 4 + 2] = 0;
  st.colorActive[pos * 4 + 3] = 0;
  st.words[pos] = word;
}
function displayHires(ctx, st, rowAddress2, xOffset) {
  if ((xOffset & 1) === 1 || xOffset < 0 || xOffset > 39) return;
  const b1 = ctx.mem.main[rowAddress2 + xOffset] & 255;
  const b2 = ctx.mem.main[rowAddress2 + xOffset + 1] & 255;
  const dhgrWord = HGR_TO_DHGR[(st.extraHalfBit && xOffset > 0 ? b1 | 256 : b1) * 256 + b2];
  st.extraHalfBit = (dhgrWord & 268435456) !== 0;
  showDhgr(st, xOffset, dhgrWord);
}
function displayDoubleHires(ctx, st, rowAddress2, xOffset) {
  if ((xOffset & 1) === 1 || xOffset < 0) return;
  const b1 = ctx.mem.aux[rowAddress2 + xOffset] & 255;
  const b2 = ctx.mem.main[rowAddress2 + xOffset] & 255;
  const b3 = ctx.mem.aux[rowAddress2 + xOffset + 1] & 255;
  const b4 = ctx.mem.main[rowAddress2 + xOffset + 1] & 255;
  const useColOffset = xOffset << 1;
  st.useColor[useColOffset] = (b1 & 128) !== 0 ? 1 : 0;
  st.useColor[useColOffset + 1] = (b2 & 128) !== 0 ? 1 : 0;
  st.useColor[useColOffset + 2] = (b3 & 128) !== 0 ? 1 : 0;
  st.useColor[useColOffset + 3] = (b4 & 128) !== 0 ? 1 : 0;
  const dhgrWord = b1 & 127 | (b2 & 127) << 7 | (b3 & 127) << 14 | (b4 & 127) << 21;
  showDhgr(st, xOffset, dhgrWord);
}
function loresNibble(data, y) {
  return (y & 7) < 4 ? data & 15 : data >> 4;
}
function displayLores(ctx, st, rowAddress2, xOffset, y) {
  if (xOffset < 0) return;
  const data = loresNibble(ctx.mem.main[rowAddress2 + xOffset] & 255, y);
  const pos = xOffset >> 1;
  st.colorActive[xOffset * 2] = 1;
  st.colorActive[xOffset * 2 + 1] = 1;
  if ((xOffset & 1) === 0) {
    st.words[pos] |= data | data << 4 | data << 8 | (data & 3) << 12;
  } else {
    st.words[pos] |= (data & 12) << 12 | data << 16 | data << 20 | data << 24;
  }
}
function displayDoubleLores(ctx, st, rowAddress2, xOffset, y) {
  if (xOffset < 0) return;
  const pos = xOffset >> 1;
  st.colorActive[xOffset * 2] = 1;
  st.colorActive[xOffset * 2 + 1] = 1;
  const c1 = loresNibble(ctx.mem.aux[rowAddress2 + xOffset] & 255, y);
  const c2 = loresNibble(ctx.mem.main[rowAddress2 + xOffset] & 255, y);
  if ((xOffset & 1) === 0) {
    let pat = c1 | (c1 & 7) << 4;
    pat |= c2 << 7 | (c2 & 7) << 11;
    st.words[pos] = pat;
  } else {
    let extra = (c1 & 12) << 12 | c1 << 16 | (c1 & 1) << 20;
    extra |= (c2 & 12) << 19 | c2 << 23 | (c2 & 1) << 27;
    st.words[pos] |= extra;
  }
}
function displayText(ctx, st, rowAddress2, xOffset, y) {
  if ((xOffset & 1) === 1 || xOffset < 0) return;
  const yOffset = y & 7;
  const c1 = ctx.charMap[ctx.mem.main[rowAddress2 + xOffset] & 255];
  const c2 = ctx.charMap[ctx.mem.main[rowAddress2 + xOffset + 1] & 255];
  const b1 = ctx.glyphs.glyph(c1)[yOffset];
  const b2 = ctx.glyphs.glyph(c2)[yOffset];
  showBw(st, xOffset, HGR_TO_DHGR_BW[(b1 & 255) * 256 + (b2 & 255)]);
}
function displayText80(ctx, st, rowAddress2, xOffset, y) {
  if ((xOffset & 1) === 1 || xOffset < 0) return;
  const yOffset = y & 7;
  const c1 = ctx.charMap[ctx.mem.aux[rowAddress2 + xOffset] & 255];
  const c2 = ctx.charMap[ctx.mem.main[rowAddress2 + xOffset] & 255];
  const c3 = ctx.charMap[ctx.mem.aux[rowAddress2 + xOffset + 1] & 255];
  const c4 = ctx.charMap[ctx.mem.main[rowAddress2 + xOffset + 1] & 255];
  const bits = ctx.glyphs.glyph(c1)[yOffset] & 127 | (ctx.glyphs.glyph(c2)[yOffset] & 127) << 7 | (ctx.glyphs.glyph(c3)[yOffset] & 127) << 14 | (ctx.glyphs.glyph(c4)[yOffset] & 127) << 21;
  showBw(st, xOffset, bits);
}
var WRITERS = {
  0: displayText,
  1: displayText80,
  2: displayLores,
  3: displayDoubleLores,
  4: displayHires,
  5: displayDoubleHires,
  6: displayDoubleHires
};
function rowAddressFor(mem, mode, y) {
  const page2 = mem.videoPage2;
  if (mode <= 3) {
    return textOffset(y >> 3) + (page2 ? 2048 : 1024);
  }
  return hiresOffset(y) + (page2 ? 16384 : 8192);
}
function newScanlineState() {
  return {
    words: new Int32Array(20),
    colorActive: new Uint8Array(80),
    useColor: new Uint8Array(80),
    extraHalfBit: false
  };
}
function emitScanline(activePalette, black, white, st, row, hiresMode, hiBitGating, wordHires, sFrom = 0, sTo = 20, colFrom = 0, colTo = 28) {
  const { words, colorActive, useColor } = st;
  let isBW = false;
  for (let s = sFrom; s < sTo; s++) {
    const hm = wordHires !== void 0 ? wordHires[s] === 1 : hiresMode;
    const add = s < 19 ? words[s + 1] & 7 : 0;
    const c0 = s === sFrom ? colFrom : 0;
    const c1 = s === sTo - 1 ? colTo : 28;
    const prevWord = s > 0 ? words[s - 1] : 0;
    const full = hm ? words[s] << 2 | prevWord >> 26 & 3 : words[s] << 3 | prevWord >> 25 & 7;
    const inj = add << (hm ? 9 : 10);
    let bits = c0 <= 20 ? full >>> c0 : (full >>> 21 | inj) >>> c0 - 21;
    let bc = s * 4 + (c0 / 7 | 0);
    for (let i = c0; i < c1; i++) {
      if (i % 7 === 0) {
        isBW = !colorActive[bc] || hiBitGating && !useColor[bc];
        bc++;
      }
      const argb = isBW ? (bits & 8) === 0 ? black : white : activePalette[i % 4][bits & 127];
      row[s * 28 + i] = argb;
      bits >>= 1;
      if (i === 20) bits |= inj;
    }
  }
}
function mode7NibbleARGB(pal, nib) {
  const [pr, pg, pb] = pal[nib];
  return 255 << 24 | pr << 16 | pg << 8 | pb;
}

// src/core/schedule.ts
var X2_MIN_WIDTH = 4;
var ScheduleError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ScheduleError";
  }
};
function x1Schedule(modeByScanline, charMapByScanline) {
  if (modeByScanline.length !== NATIVE_LINES) {
    throw new ScheduleError(`X1 schedule must have exactly ${NATIVE_LINES} entries, got ${modeByScanline.length}`);
  }
  for (let y = 0; y < NATIVE_LINES; y++) {
    const m = modeByScanline[y];
    if (!Number.isInteger(m) || m < 0 || m > 6) {
      throw new ScheduleError(`X1 schedule entry ${y} is not a valid scanline mode (0-6): ${m}`);
    }
  }
  const out = { kind: "x1", modeByScanline: [...modeByScanline] };
  if (charMapByScanline !== void 0) {
    if (charMapByScanline.length !== NATIVE_LINES) {
      throw new ScheduleError(
        `X1 charMapByScanline must have exactly ${NATIVE_LINES} entries, got ${charMapByScanline.length}`
      );
    }
    for (let y = 0; y < NATIVE_LINES; y++) {
      const c = charMapByScanline[y];
      if (c !== "normal" && c !== "flash" && c !== "altcharset") {
        throw new ScheduleError(`X1 charMapByScanline entry ${y} is not a CharMapId: ${String(c)}`);
      }
    }
    out.charMapByScanline = [...charMapByScanline];
  }
  return out;
}
function x2Schedule(segments) {
  for (const seg of segments) {
    if (!Number.isInteger(seg.width) || seg.width < X2_MIN_WIDTH) {
      throw new ScheduleError(
        `X2 segment at byte ${seg.startByte} is ${seg.width} bytes wide; minimum is ${X2_MIN_WIDTH} (opcode execution time)`
      );
    }
    if (!Number.isInteger(seg.startByte) || seg.startByte < 0 || seg.startByte >= 40) {
      throw new ScheduleError(`X2 segment startByte out of line range (0..39): ${seg.startByte}`);
    }
    if (!Number.isInteger(seg.mode) || seg.mode < 0 || seg.mode > 6) {
      throw new ScheduleError(`X2 segment mode out of range (0-6): ${seg.mode}`);
    }
  }
  return { kind: "x2", segments: segments.map((s) => ({ ...s })) };
}
function validateSchedule(schedule) {
  if (schedule.kind === "x1") {
    x1Schedule(schedule.modeByScanline, schedule.charMapByScanline);
  } else if (schedule.kind === "x2") {
    x2Schedule(schedule.segments);
  } else {
    throw new ScheduleError("Unknown schedule kind");
  }
}
function scheduleModeForScanline(schedule, y) {
  if (schedule.kind !== "x1") return void 0;
  return y >= 0 && y < NATIVE_LINES ? schedule.modeByScanline[y] : void 0;
}
function scheduleModeForByte(schedule, x) {
  if (schedule.kind !== "x2") return void 0;
  let mode;
  for (const seg of schedule.segments) {
    if (x >= seg.startByte && x < seg.startByte + seg.width) {
      mode = seg.mode;
    }
  }
  return mode;
}

// src/core/modes.ts
function deriveMode(mem) {
  const sw = mem.switches;
  if (sw.textOn) return sw.col80 ? 1 : 0;
  if (sw.mixed) return "mixed";
  if (sw.col80 && sw.dhires && sw.hires) return 5;
  if (sw.col80 && sw.dhires) return 3;
  if (sw.hires) return 4;
  return 2;
}
function graphicsModeFor(mem) {
  const sw = mem.switches;
  if (sw.col80 && sw.dhires && sw.hires) return 5;
  if (sw.col80 && sw.dhires) return 3;
  if (sw.hires) return 4;
  return 2;
}
function textModeFor(mem) {
  return mem.switches.col80 ? 1 : 0;
}

// src/core/yfetch.ts
var TICKS_PER_LINE = 65;
var FETCH_WINDOW = 40;
var HBLANK_TICKS = TICKS_PER_LINE - FETCH_WINDOW;
var VISIBLE_LINES = 192;
var YFetchError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "YFetchError";
  }
};
function switchDelay(key, switches) {
  switch (key) {
    case "textOn":
      return TIMING.delays.text;
    // 2
    case "mixed":
      return TIMING.delays.mixed;
    // 2
    case "page2":
      return TIMING.delays.page2;
    // 1
    case "hires":
      return TIMING.delays.hires;
    // 1
    case "store80":
      return switches.page2 ? TIMING.delays.store80WithPage2 : 0;
    // 1 when PAGE2 on
    default:
      return 0;
  }
}
var CHAR_MAP_IDS = ["normal", "flash", "altcharset"];
function validateEvents(events) {
  const switchKeys = new Set(Object.keys(defaultSwitches()));
  for (const ev of events) {
    if (!Number.isInteger(ev.scanline) || ev.scanline < 0 || ev.scanline >= VISIBLE_LINES) {
      throw new YFetchError(`scanline out of range (0..${VISIBLE_LINES - 1}): ${ev.scanline}`);
    }
    if (!Number.isInteger(ev.tick) || ev.tick < 0 || ev.tick >= TICKS_PER_LINE) {
      throw new YFetchError(`tick out of range (0..${TICKS_PER_LINE - 1}): ${ev.tick}`);
    }
    if (ev.kind === "write") {
      const { bank, address, value } = ev.payload;
      if (bank !== "main" && bank !== "aux") throw new YFetchError(`invalid bank: ${String(bank)}`);
      if (!Number.isInteger(address) || address < 0 || address > 65535) {
        throw new YFetchError(`address out of range: ${address}`);
      }
      if (!Number.isInteger(value) || value < 0 || value > 255) {
        throw new YFetchError(`value out of range: ${value}`);
      }
    } else if (ev.kind === "switch") {
      if (!switchKeys.has(ev.payload.key)) throw new YFetchError(`unknown switch key: ${ev.payload.key}`);
      if (typeof ev.payload.on !== "boolean") throw new YFetchError('switch "on" must be boolean');
    } else {
      const { charMap, bank } = ev.payload;
      if (charMap !== void 0 && !CHAR_MAP_IDS.includes(charMap)) {
        throw new YFetchError(`invalid charMap: ${String(charMap)}`);
      }
      if (bank !== void 0 && bank !== "main" && bank !== "aux") {
        throw new YFetchError(`invalid bank: ${String(bank)}`);
      }
    }
  }
}
function showBw2(words, colorActive, byteX, word) {
  const pos = byteX >> 1;
  colorActive[pos * 4] = 0;
  colorActive[pos * 4 + 1] = 0;
  colorActive[pos * 4 + 2] = 0;
  colorActive[pos * 4 + 3] = 0;
  words[pos] = word;
}
function showDhgr2(words, colorActive, byteX, word) {
  const pos = byteX >> 1;
  colorActive[pos * 4] = 1;
  colorActive[pos * 4 + 1] = 1;
  colorActive[pos * 4 + 2] = 1;
  colorActive[pos * 4 + 3] = 1;
  words[pos] = word & 268435455;
}
function loresNibble2(data, y) {
  return (y & 7) < 4 ? data & 15 : data >> 4;
}
function rowAddress(mem, mode, y) {
  const page2 = mem.videoPage2;
  if (mode <= 3) return textOffset(y >> 3) + (page2 ? 2048 : 1024);
  return hiresOffset(y) + (page2 ? 16384 : 8192);
}
function charMapTable(id) {
  return id === "normal" ? CHAR_MAP1 : id === "flash" ? CHAR_MAP2 : CHAR_MAP3;
}
function resolveLineMode(y, mem, options) {
  const sched = options.schedule;
  if (sched !== void 0 && sched.kind === "x1") return sched.modeByScanline[y];
  if (options.mode !== void 0 && options.mode !== "auto") return options.mode;
  const d = deriveMode(mem);
  if (d === "mixed") return y < 160 ? graphicsModeFor(mem) : textModeFor(mem);
  if (d === 7) throw new YFetchError("mode 7 is not supported by the Y fetch simulator");
  return d;
}
function decodeByte(ctx, words, colorActive, useColor, mode, x, ra) {
  const { mem, glyphs, y } = ctx;
  const glyphRow = y & 7;
  switch (mode) {
    case 0: {
      if (x & 1) return;
      const bank = ctx.bankOverride ?? "main";
      const src = bank === "main" ? mem.main : mem.aux;
      const c1 = ctx.charMap[src[ra + x] & 255];
      const c2 = ctx.charMap[src[ra + x + 1] & 255];
      const b1 = glyphs.glyph(c1)[glyphRow];
      const b2 = glyphs.glyph(c2)[glyphRow];
      showBw2(words, colorActive, x, HGR_TO_DHGR_BW[(b1 & 255) * 256 + (b2 & 255)]);
      return;
    }
    case 1: {
      if (x & 1) return;
      const c1 = ctx.charMap[mem.aux[ra + x] & 255];
      const c2 = ctx.charMap[mem.main[ra + x] & 255];
      const c3 = ctx.charMap[mem.aux[ra + x + 1] & 255];
      const c4 = ctx.charMap[mem.main[ra + x + 1] & 255];
      const bits = glyphs.glyph(c1)[glyphRow] & 127 | (glyphs.glyph(c2)[glyphRow] & 127) << 7 | (glyphs.glyph(c3)[glyphRow] & 127) << 14 | (glyphs.glyph(c4)[glyphRow] & 127) << 21;
      showBw2(words, colorActive, x, bits);
      return;
    }
    case 2: {
      const data = loresNibble2(mem.main[ra + x] & 255, y);
      const pos = x >> 1;
      colorActive[x * 2] = 1;
      colorActive[x * 2 + 1] = 1;
      if ((x & 1) === 0) {
        words[pos] |= data | data << 4 | data << 8 | (data & 3) << 12;
      } else {
        words[pos] |= (data & 12) << 12 | data << 16 | data << 20 | data << 24;
      }
      return;
    }
    case 3: {
      const pos = x >> 1;
      colorActive[x * 2] = 1;
      colorActive[x * 2 + 1] = 1;
      const c1 = loresNibble2(mem.aux[ra + x] & 255, y);
      const c2 = loresNibble2(mem.main[ra + x] & 255, y);
      if ((x & 1) === 0) {
        let pat = c1 | (c1 & 7) << 4;
        pat |= c2 << 7 | (c2 & 7) << 11;
        words[pos] = pat;
      } else {
        let extra = (c1 & 12) << 12 | c1 << 16 | (c1 & 1) << 20;
        extra |= (c2 & 12) << 19 | c2 << 23 | (c2 & 1) << 27;
        words[pos] |= extra;
      }
      return;
    }
    case 4: {
      if (x & 1) return;
      const b1 = mem.main[ra + x] & 255;
      const b2 = mem.main[ra + x + 1] & 255;
      const dhgrWord = HGR_TO_DHGR[(ctx.extraHalfBit && x > 0 ? b1 | 256 : b1) * 256 + b2];
      ctx.extraHalfBit = (dhgrWord & 268435456) !== 0;
      showDhgr2(words, colorActive, x, dhgrWord);
      return;
    }
    default: {
      if (x & 1) return;
      const b1 = mem.aux[ra + x] & 255;
      const b2 = mem.main[ra + x] & 255;
      const b3 = mem.aux[ra + x + 1] & 255;
      const b4 = mem.main[ra + x + 1] & 255;
      const useColOffset = x << 1;
      useColor[useColOffset] = (b1 & 128) !== 0 ? 1 : 0;
      useColor[useColOffset + 1] = (b2 & 128) !== 0 ? 1 : 0;
      useColor[useColOffset + 2] = (b3 & 128) !== 0 ? 1 : 0;
      useColor[useColOffset + 3] = (b4 & 128) !== 0 ? 1 : 0;
      const dhgrWord = b1 & 127 | (b2 & 127) << 7 | (b3 & 127) << 14 | (b4 & 127) << 21;
      showDhgr2(words, colorActive, x, dhgrWord);
      return;
    }
  }
}
function simulateYFetch(mem, events = [], options = {}) {
  validateEvents(events);
  if (options.schedule !== void 0) validateSchedule(options.schedule);
  const glyphs = options.glyphs ?? loadGlyphSource();
  const work = new AppleIIMemory(mem.main.slice(), mem.aux.slice(), { ...mem.switches });
  const eventsAt = /* @__PURE__ */ new Map();
  const pendingSwitches = [];
  for (const ev of events) {
    const abs = ev.scanline * TICKS_PER_LINE + ev.tick;
    if (ev.kind === "switch") {
      pendingSwitches.push({ dueAbs: abs + switchDelay(ev.payload.key, work.switches), key: ev.payload.key, on: ev.payload.on });
    } else {
      const bucket = eventsAt.get(abs);
      if (bucket === void 0) eventsAt.set(abs, [ev]);
      else bucket.push(ev);
    }
  }
  pendingSwitches.sort((a, b) => a.dueAbs - b.dueAbs);
  const applyDue = (absTick) => {
    while (pendingSwitches.length > 0 && pendingSwitches[0].dueAbs <= absTick) {
      const ch = pendingSwitches.shift();
      work.switches[ch.key] = ch.on;
    }
  };
  const out = [];
  for (let y = 0; y < VISIBLE_LINES; y++) {
    const lineAbs = y * TICKS_PER_LINE;
    applyDue(lineAbs);
    const lineMode = resolveLineMode(y, work, options);
    const segModes = options.schedule !== void 0 && options.schedule.kind === "x2" ? Array.from({ length: FETCH_WINDOW }, (_, x) => scheduleModeForByte(options.schedule, x)) : null;
    const wordHires = segModes !== null ? Uint8Array.from({ length: 20 }, (_, s) => {
      const m = segModes[s * 2];
      return m === 3 || m === 5 || m === 6 ? 0 : 1;
    }) : void 0;
    const words = new Int32Array(20);
    const colorActive = new Uint8Array(80);
    const useColor = new Uint8Array(80);
    let charMap = charMapTable(options.charMap ?? "normal");
    let bankOverride;
    let extraHalfBit = false;
    const ctx = { mem: work, glyphs, y, charMap, bankOverride, extraHalfBit };
    for (let tick = 0; tick < TICKS_PER_LINE; tick++) {
      applyDue(lineAbs + tick);
      if (tick < FETCH_WINDOW) {
        const mode = segModes !== null ? segModes[tick] : lineMode;
        if (mode !== void 0) {
          const ra = rowAddress(work, mode, y);
          ctx.charMap = charMap;
          ctx.bankOverride = bankOverride;
          ctx.extraHalfBit = extraHalfBit;
          decodeByte(ctx, words, colorActive, useColor, mode, tick, ra);
          extraHalfBit = ctx.extraHalfBit;
        }
      }
      const bucket = eventsAt.get(lineAbs + tick);
      if (bucket !== void 0) {
        for (const ev of bucket) {
          if (ev.kind === "write") {
            work[ev.payload.bank][ev.payload.address & 65535] = ev.payload.value & 255;
          } else if (ev.kind === "source") {
            if (ev.payload.charMap !== void 0) charMap = charMapTable(ev.payload.charMap);
            if (ev.payload.bank !== void 0) bankOverride = ev.payload.bank;
          }
        }
      }
    }
    out.push({ words, colorActive, useColor, wordHires, mode: lineMode });
  }
  return out;
}

// src/core/renderer.ts
function renderMode7(ctx, fb) {
  const pal = ctx.palette.flatPalette16RGB;
  for (let r = 0; r < 96; r++) {
    const base = 1024 + r * 80;
    for (let byteIdx = 0; byteIdx < 80; byteIdx++) {
      const b = ctx.mem.main[base + byteIdx] & 255;
      for (const [nib, k] of [
        [b >> 4 & 15, byteIdx * 2],
        [b & 15, byteIdx * 2 + 1]
      ]) {
        const x0 = mode7PixelX(k);
        const x1 = mode7PixelX(k + 1);
        const argb = mode7NibbleARGB(pal, nib);
        for (let dy = 0; dy < 4; dy++) {
          const rowOff = (r * 4 + dy) * BUFFER_WIDTH << 2;
          for (let x = x0; x < x1; x++) {
            setPixel(fb, rowOff + (x << 2), argb);
          }
        }
      }
    }
  }
}
function buildContext(mem, options) {
  const glyphs = options.glyphs ?? loadGlyphSource();
  const palette = options.palette ?? loadPaletteSource();
  const charMap = options.charMap ?? "normal";
  return {
    mem,
    glyphs,
    palette,
    charMap: charMap === "normal" ? CHAR_MAP1 : charMap === "flash" ? CHAR_MAP2 : CHAR_MAP3,
    activePalette: options.textPalette ? palette.textPaletteARGB : palette.solidPaletteARGB,
    black: palette.blackARGB,
    white: palette.whiteARGB,
    enableVideo7: true
  };
}
function renderFrame(mem, options = {}) {
  const ctx = buildContext(mem, options);
  const fb = new Uint8Array(BUFFER_WIDTH * BUFFER_HEIGHT * 4);
  const schedule = options.schedule;
  if (schedule !== void 0) validateSchedule(schedule);
  const derived = options.mode === void 0 || options.mode === "auto" ? deriveMode(mem) : options.mode;
  const monitor = options.monitor ?? "ntsc";
  if (derived === 7) {
    renderMode7(ctx, fb);
    return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data: fb };
  }
  const scanlineBase = derived === "mixed" ? 0 : derived;
  const st = newScanlineState();
  const row = new Int32Array(BUFFER_WIDTH);
  let wordHires;
  if (schedule !== void 0 && schedule.kind === "x2") {
    wordHires = new Uint8Array(20);
    for (let s = 0; s < 20; s++) {
      const m = scheduleModeForByte(schedule, s * 2);
      wordHires[s] = m === 3 || m === 5 || m === 6 ? 0 : 1;
    }
  }
  const yEvents = options.yEvents;
  let yLines;
  if (yEvents !== void 0 && yEvents.length > 0) {
    const yMode = options.mode === void 0 || options.mode === "auto" ? "auto" : options.mode;
    yLines = simulateYFetch(mem, yEvents, {
      mode: yMode,
      schedule,
      charMap: options.charMap ?? "normal",
      glyphs: ctx.glyphs
    });
  }
  for (let y = 0; y < NATIVE_LINES; y++) {
    st.words.fill(0);
    st.colorActive.fill(0);
    st.useColor.fill(0);
    st.extraHalfBit = false;
    let mode;
    let lineWordHires;
    if (yLines !== void 0) {
      const line = yLines[y];
      st.words.set(line.words);
      st.colorActive.set(line.colorActive);
      st.useColor.set(line.useColor);
      mode = line.mode;
      lineWordHires = line.wordHires;
    } else if (schedule !== void 0 && schedule.kind === "x1") {
      mode = schedule.modeByScanline[y];
    } else if (derived === "mixed") {
      mode = y < 160 ? graphicsModeFor(mem) : textModeFor(mem);
    } else {
      mode = scanlineBase;
    }
    if (yLines === void 0) {
      if (schedule !== void 0 && schedule.kind === "x1" && schedule.charMapByScanline !== void 0) {
        const cm = schedule.charMapByScanline[y];
        ctx.charMap = cm === "flash" ? CHAR_MAP2 : cm === "altcharset" ? CHAR_MAP3 : CHAR_MAP1;
      }
      const rowAddress2 = rowAddressFor(mem, mode, y);
      const writer = WRITERS[mode];
      if (schedule !== void 0 && schedule.kind === "x2") {
        for (let x = 0; x < 40; x++) {
          const segMode = scheduleModeForByte(schedule, x);
          if (segMode !== void 0) {
            WRITERS[segMode](ctx, st, rowAddressFor(mem, segMode, y), x, y);
          }
        }
      } else {
        const step = mode === 2 || mode === 3 ? 1 : 2;
        for (let x = 0; x < 40; x += step) {
          writer(ctx, st, rowAddress2, x, y);
        }
      }
    }
    const hiresMode = mode !== 3 && mode !== 5 && mode !== 6;
    const hiBitGating = ctx.enableVideo7 && monitor === "rgb" && mode === 6;
    emitScanline(
      ctx.activePalette,
      ctx.black,
      ctx.white,
      st,
      row,
      hiresMode,
      hiBitGating,
      yLines !== void 0 ? lineWordHires : wordHires
    );
    for (let dy = 0; dy < 2; dy++) {
      const rowOff = (y * 2 + dy) * BUFFER_WIDTH << 2;
      for (let x = 0; x < BUFFER_WIDTH; x++) {
        setPixel(fb, rowOff + (x << 2), row[x]);
      }
    }
  }
  return { width: BUFFER_WIDTH, height: BUFFER_HEIGHT, data: fb };
}
function getPixel(fb, x, y) {
  const off = y * fb.width + x << 2;
  return [fb.data[off], fb.data[off + 1], fb.data[off + 2], fb.data[off + 3]];
}

// src/core/color.ts
function srgbChannelToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
function srgbToOklab(r, g, b, out, off) {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  out[off] = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  out[off + 1] = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  out[off + 2] = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
}
var OKLAB_BLACK = (() => {
  const o = new Float64Array(3);
  srgbToOklab(0, 0, 0, o, 0);
  return [o[0], o[1], o[2]];
})();
var OKLAB_WHITE = (() => {
  const o = new Float64Array(3);
  srgbToOklab(255, 255, 255, o, 0);
  return [o[0], o[1], o[2]];
})();
var clamp012 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
function luma709(r, g, b) {
  return 0.212671 * r + 0.71526 * g + 0.072269 * b;
}
function rgbToHsl(r, g, b) {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const l = (mx + mn) / 2;
  const d = mx - mn;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h;
  if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h / 6, s, l];
}
function hslToRgb(h, s, l) {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const chan = (tIn) => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [chan(h + 1 / 3), chan(h), chan(h - 1 / 3)];
}
function adjustSource(pixels, adj) {
  const b = adj.brightness ?? 0;
  const k = adj.contrast ?? 0;
  const s = adj.saturation ?? 0;
  const h = adj.hue ?? 0;
  const out = new Uint8Array(pixels.length);
  if (b === 0 && k === 0 && s === 0 && h === 0) {
    out.set(pixels);
    return out;
  }
  for (let i = 0; i < pixels.length; i += 4) {
    let r = pixels[i] / 255;
    let g = pixels[i + 1] / 255;
    let bl = pixels[i + 2] / 255;
    r = clamp012(r + b);
    g = clamp012(g + b);
    bl = clamp012(bl + b);
    r = clamp012((r - 0.5) * (1 + k) + 0.5);
    g = clamp012((g - 0.5) * (1 + k) + 0.5);
    bl = clamp012((bl - 0.5) * (1 + k) + 0.5);
    const L = luma709(r, g, bl);
    r = clamp012(L + (r - L) * (1 + s));
    g = clamp012(L + (g - L) * (1 + s));
    bl = clamp012(L + (bl - L) * (1 + s));
    if (h !== 0) {
      const [hh, ss, ll] = rgbToHsl(r, g, bl);
      const hn = ((hh + h) % 1 + 1) % 1;
      [r, g, bl] = hslToRgb(hn, ss, ll);
    }
    out[i] = Math.round(r * 255);
    out[i + 1] = Math.round(g * 255);
    out[i + 2] = Math.round(bl * 255);
    out[i + 3] = pixels[i + 3];
  }
  return out;
}

// src/core/blur.ts
var BLUR_SIGMA = 4;
var BLUR_RADIUS = 3 * BLUR_SIGMA;
var LIN = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  LIN[i] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}
var invLin = (v) => v <= 31308e-7 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
var KERNEL = (() => {
  const k = new Float64Array(2 * BLUR_RADIUS + 1);
  let sum = 0;
  for (let d = -BLUR_RADIUS; d <= BLUR_RADIUS; d++) {
    const w = Math.exp(-(d * d) / (2 * BLUR_SIGMA * BLUR_SIGMA));
    k[d + BLUR_RADIUS] = w;
    sum += w;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
})();
var lab = new Float64Array(3);
var labChip = new Float64Array(3);
function blurLinearDistance(logical, w, lh, chip, wrap) {
  const tmp = new Float64Array(w * lh * 3);
  const wrapIdx = (x, n) => {
    if (!wrap || n < 2 * BLUR_RADIUS + 1) return x < 0 ? 0 : x >= n ? n - 1 : x;
    return (x % n + n) % n;
  };
  for (let y = 0; y < lh; y++) {
    const base = y * w * 3;
    for (let c = 0; c < 3; c++) {
      for (let x = 0; x < w; x++) {
        let acc = 0;
        for (let d = -BLUR_RADIUS; d <= BLUR_RADIUS; d++) {
          acc += logical[base + wrapIdx(x + d, w) * 3 + c] * KERNEL[d + BLUR_RADIUS];
        }
        tmp[base + x * 3 + c] = acc;
      }
    }
  }
  srgbToOklab(chip[0], chip[1], chip[2], labChip, 0);
  let total = 0;
  for (const fy of [0.245, 0.502, 0.759]) {
    for (const fx of [0.245, 0.502, 0.759]) {
      const sy = Math.floor(lh * fy);
      const sx = Math.floor(w * fx);
      let r = 0;
      let g = 0;
      let b = 0;
      let sum = 0;
      for (let yy = sy - BLUR_RADIUS; yy <= sy + BLUR_RADIUS; yy++) {
        const wy = wrapIdx(yy, lh);
        const k = KERNEL[yy - sy + BLUR_RADIUS];
        sum += k;
        const base = wy * w * 3;
        let accR = 0;
        let accG = 0;
        let accB = 0;
        for (let d = -BLUR_RADIUS; d <= BLUR_RADIUS; d++) {
          const xx = wrapIdx(sx + d, w);
          accR += tmp[base + xx * 3] * KERNEL[d + BLUR_RADIUS];
          accG += tmp[base + xx * 3 + 1] * KERNEL[d + BLUR_RADIUS];
          accB += tmp[base + xx * 3 + 2] * KERNEL[d + BLUR_RADIUS];
        }
        r += accR * k;
        g += accG * k;
        b += accB * k;
      }
      const rr = Math.round(Math.min(1, Math.max(0, invLin(r / sum))) * 255);
      const gg = Math.round(Math.min(1, Math.max(0, invLin(g / sum))) * 255);
      const bb = Math.round(Math.min(1, Math.max(0, invLin(b / sum))) * 255);
      srgbToOklab(rr, gg, bb, lab, 0);
      const dl = lab[0] - labChip[0];
      const da = lab[1] - labChip[1];
      const db = lab[2] - labChip[2];
      total += Math.sqrt(dl * dl + da * da + db * db);
    }
  }
  return total / 9;
}
function blurRenderedDistance(target, chip) {
  const { width: w, height: h, data } = target;
  const lh = h >> 1;
  const logical = new Float64Array(w * lh * 3);
  for (let y = 0; y < lh; y++) {
    const rowA = 2 * y * w * 4;
    const rowB = (2 * y + 1) * w * 4;
    const out = y * w * 3;
    for (let x = 0; x < w; x++) {
      const a = rowA + x * 4;
      const b = rowB + x * 4;
      logical[out + x * 3] = (LIN[data[a]] + LIN[data[b]]) / 2;
      logical[out + x * 3 + 1] = (LIN[data[a + 1]] + LIN[data[b + 1]]) / 2;
      logical[out + x * 3 + 2] = (LIN[data[a + 2]] + LIN[data[b + 2]]) / 2;
    }
  }
  return blurLinearDistance(logical, w, lh, chip, false);
}
function blurTiledDistance(rows, width, height, chip) {
  const lh = height >> 1;
  const logical = new Float64Array(width * lh * 3);
  for (let y = 0; y < lh; y++) {
    const a = 2 * y * width;
    const b = (2 * y + 1) * width;
    const out = y * width * 3;
    for (let x = 0; x < width; x++) {
      const ra = rows[a + x];
      const rb = rows[b + x];
      logical[out + x * 3] = (LIN[ra >> 16 & 255] + LIN[rb >> 16 & 255]) / 2;
      logical[out + x * 3 + 1] = (LIN[ra >> 8 & 255] + LIN[rb >> 8 & 255]) / 2;
      logical[out + x * 3 + 2] = (LIN[ra & 255] + LIN[rb & 255]) / 2;
    }
  }
  return blurLinearDistance(logical, width, lh, chip, true);
}
function blurFlatDistance(target, chip) {
  const { width: w, height: h, data } = target;
  const logical = new Float64Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const row = y * w * 4;
    const out = y * w * 3;
    for (let x = 0; x < w; x++) {
      const a = row + x * 4;
      logical[out + x * 3] = LIN[data[a]];
      logical[out + x * 3 + 1] = LIN[data[a + 1]];
      logical[out + x * 3 + 2] = LIN[data[a + 2]];
    }
  }
  return blurLinearDistance(logical, w, h, chip, false);
}

// src/core/convert.ts
function resolveTextError(o) {
  const t = {
    underWeight: o?.underWeight ?? 2,
    overWeight: o?.overWeight ?? 1,
    cellWeight: o?.cellWeight ?? 0.5,
    structuralMissPenalty: o?.structuralMissPenalty ?? 255,
    coverageGranularity: o?.coverageGranularity ?? "cell",
    diffuse: o?.diffuse ?? false,
    coverageTolerance: o?.coverageTolerance ?? 0,
    bandBalance: o?.bandBalance ?? true
  };
  const nums = [
    ["underWeight", t.underWeight],
    ["overWeight", t.overWeight],
    ["cellWeight", t.cellWeight],
    ["structuralMissPenalty", t.structuralMissPenalty],
    ["coverageTolerance", t.coverageTolerance]
  ];
  for (const [k, v] of nums) {
    if (!Number.isFinite(v) || v < 0) {
      throw new ConvertValidationError(`convertImage: textError.${k} must be a finite number >= 0, got ${v}`);
    }
  }
  if (t.coverageGranularity !== "cell" && t.coverageGranularity !== "quadrant") {
    throw new ConvertValidationError(
      `convertImage: textError.coverageGranularity must be 'cell' or 'quadrant', got ${t.coverageGranularity}`
    );
  }
  return t;
}
function textCellError(mask, moff, covLuma, pixLuma, cw, ch, t) {
  const cellPx = cw * ch;
  let pix = 0;
  let srcInk = 0;
  let rendInk = 0;
  for (let i = 0; i < cellPx; i++) {
    const m = mask[moff + i];
    const sInk = covLuma[i] < 128;
    const mInk = m < 128;
    if (sInk) srcInk++;
    if (mInk) rendInk++;
    const w = sInk !== mInk ? sInk ? t.underWeight : t.overWeight : 1;
    pix += w * Math.abs(pixLuma[i] - m);
  }
  if (rendInk === 0 && srcInk > 0) pix += t.structuralMissPenalty;
  const covErr = (n, si, ri) => Math.max(0, Math.abs(ri / n - si / n) * 255 - t.coverageTolerance);
  let cov;
  if (t.coverageGranularity === "cell") {
    cov = covErr(cellPx, srcInk, rendInk);
  } else {
    const qh = ch >> 1;
    const qw = cw >> 1;
    cov = 0;
    for (const [r0, c0] of [
      [0, 0],
      [0, qw],
      [qh, 0],
      [qh, qw]
    ]) {
      let n = 0;
      let si = 0;
      let ri = 0;
      for (let y = r0; y < Math.min(ch, r0 + qh); y++) {
        for (let x = c0; x < Math.min(cw, c0 + qw); x++) {
          const i = y * cw + x;
          n++;
          if (covLuma[i] < 128) si++;
          if (mask[moff + i] < 128) ri++;
        }
      }
      cov += covErr(n, si, ri);
    }
    cov /= 4;
  }
  return pix + t.cellWeight * cov;
}
var ALGORITHMS = [
  "nearest",
  "floydsteinberg",
  "atkinson",
  "bayer4",
  "bayer8"
];
var ConvertValidationError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "ConvertValidationError";
  }
};
var CONST_TOL = 16;
var BAYER4 = [
  0,
  8,
  2,
  10,
  12,
  4,
  14,
  6,
  3,
  11,
  1,
  9,
  15,
  7,
  13,
  5
];
var BAYER8 = [
  0,
  32,
  8,
  40,
  2,
  34,
  10,
  42,
  48,
  16,
  56,
  24,
  50,
  18,
  58,
  26,
  12,
  44,
  4,
  36,
  14,
  46,
  6,
  38,
  60,
  28,
  52,
  20,
  62,
  30,
  54,
  22,
  3,
  35,
  11,
  43,
  1,
  33,
  9,
  41,
  51,
  19,
  59,
  27,
  49,
  17,
  57,
  25,
  15,
  47,
  7,
  39,
  5,
  37,
  13,
  45,
  63,
  31,
  55,
  23,
  61,
  29,
  53,
  21
];
var DITHER_AMPLITUDE = 48;
var addAt = (arr, i, w, e0, e1, e2) => {
  const j = i * 3;
  arr[j] = clampErr(arr[j] + w * e0);
  arr[j + 1] = clampErr(arr[j + 1] + w * e1);
  arr[j + 2] = clampErr(arr[j + 2] + w * e2);
};
var DITHER_CLIP = 0.25;
var clipErr = (e0, e1, e2) => [
  e0 < -DITHER_CLIP ? -DITHER_CLIP : e0 > DITHER_CLIP ? DITHER_CLIP : e0,
  e1 < -DITHER_CLIP ? -DITHER_CLIP : e1 > DITHER_CLIP ? DITHER_CLIP : e1,
  e2 < -DITHER_CLIP ? -DITHER_CLIP : e2 > DITHER_CLIP ? DITHER_CLIP : e2
];
var clampErr = (v) => v < -DITHER_CLIP ? -DITHER_CLIP : v > DITHER_CLIP ? DITHER_CLIP : v;
var floydsteinberg = (cur, next, _nn, x, e0, e1, e2) => {
  const [c0, c1, c2] = clipErr(e0, e1, e2);
  addAt(cur, (x + 1) % BUFFER_WIDTH, 7 / 16, c0, c1, c2);
  addAt(next, x - 1, 3 / 16, c0, c1, c2);
  addAt(next, x, 5 / 16, c0, c1, c2);
  addAt(next, x + 1, 1 / 16, c0, c1, c2);
};
var atkinson = (cur, next, nn, x, e0, e1, e2) => {
  const [c0, c1, c2] = clipErr(e0, e1, e2);
  addAt(cur, x + 1, 1 / 8, c0, c1, c2);
  addAt(cur, x + 2, 1 / 8, c0, c1, c2);
  addAt(next, x - 1, 1 / 8, c0, c1, c2);
  addAt(next, x, 1 / 8, c0, c1, c2);
  addAt(next, x + 1, 1 / 8, c0, c1, c2);
  addAt(nn, x, 1 / 8, c0, c1, c2);
};
function switchesForMode(mode) {
  const base = {};
  if (mode === 0) Object.assign(base, { textOn: true });
  if (mode === 1) Object.assign(base, { textOn: true, col80: true });
  if (mode === 3) Object.assign(base, { col80: true, dhires: true });
  if (mode === 4) Object.assign(base, { hires: true });
  if (mode === 5 || mode === 6) Object.assign(base, { col80: true, dhires: true, hires: true });
  return { ...defaultSwitchState(), ...base };
}
function defaultSwitchState() {
  return new AppleIIMemory().switches;
}
function memoryFromImage(img) {
  return new AppleIIMemory(img.main, img.aux, img.switches);
}
var TEXT_GLYPH_CODES = [
  ...Array.from({ length: 96 }, (_v, i) => 32 + i),
  ...Array.from({ length: 96 }, (_v, i) => 160 + i)
];
var glyphMaskCache = /* @__PURE__ */ new Map();
function glyphMasks(glyphs, mode) {
  let byMode = glyphMaskCache.get(glyphs);
  if (!byMode) {
    byMode = /* @__PURE__ */ new Map();
    glyphMaskCache.set(glyphs, byMode);
  }
  const hit = byMode.get(mode);
  if (hit) return hit;
  const cols = mode === 0 ? 40 : 80;
  const cw = mode === 0 ? 14 : 7;
  const ch = 16;
  const masks = new Uint8Array(TEXT_GLYPH_CODES.length * ch * cw);
  for (let gi = 0; gi < TEXT_GLYPH_CODES.length; gi++) {
    const code = TEXT_GLYPH_CODES[gi];
    const mem = new AppleIIMemory();
    for (let r = 0; r < 24; r++) {
      const ra = textOffset(r) + 1024;
      for (let c = 0; c < cols; c++) {
        if (mode === 0) mem.main[ra + c] = code;
        else if (c % 2 === 0) mem.aux[ra + (c >> 1)] = code;
        else mem.main[ra + (c >> 1)] = code;
      }
    }
    Object.assign(mem.switches, switchesForMode(mode));
    const fb = renderFrame(mem, { mode });
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        const i = (y * BUFFER_WIDTH + x) * 4;
        const luma = fb.data[i] * 77 + fb.data[i + 1] * 150 + fb.data[i + 2] * 29 >> 8;
        masks[gi * ch * cw + y * cw + x] = luma;
      }
    }
  }
  byMode.set(mode, masks);
  return masks;
}
function convertText(src, mode, options) {
  const glyphs = options.glyphs ?? loadGlyphSource();
  const pal = options.palette ?? loadPaletteSource();
  const cols = mode === 0 ? 40 : 80;
  const cw = mode === 0 ? 14 : 7;
  const ch = 16;
  const nCodes = TEXT_GLYPH_CODES.length;
  const cellPx = ch * cw;
  const masks = glyphMasks(glyphs, mode);
  const mem = new AppleIIMemory();
  const srcData = src.data;
  const eff = new Int32Array(cellPx);
  const raw = new Int32Array(cellPx);
  const textPal = pal.textPaletteARGB[0];
  if (options.fgOut !== void 0 && options.fgOut.length !== cols * 24) {
    throw new ConvertValidationError(
      `convertImage: fgOut must have ${cols * 24} entries (cols*24), got ${options.fgOut.length}`
    );
  }
  const tErr = resolveTextError(options.textError);
  const F = tErr.diffuse ? new Float32Array(BUFFER_WIDTH * BUFFER_HEIGHT) : null;
  const codeInk = new Float64Array(nCodes);
  for (let gi = 0; gi < nCodes; gi++) {
    let k = 0;
    const off = gi * cellPx;
    for (let i = 0; i < cellPx; i++) if (masks[off + i] < 128) k++;
    codeInk[gi] = k / cellPx;
  }
  const srcFrac = new Float64Array(cols * 24);
  const chosen = new Int32Array(cols * 24);
  for (let r = 0; r < 24; r++) {
    for (let c = 0; c < cols; c++) {
      let bi = 0;
      let rawInk = 0;
      for (let br = 0; br < ch; br++) {
        const py = r * ch + br;
        for (let bc = 0; bc < cw; bc++, bi++) {
          const base = py * BUFFER_WIDTH + c * cw + bc << 2;
          const l = srcData[base] * 77 + srcData[base + 1] * 150 + srcData[base + 2] * 29 >> 8;
          if (l < 128) rawInk++;
          raw[bi] = l;
          eff[bi] = F === null ? l : Math.min(255, Math.max(0, l + F[py * BUFFER_WIDTH + c * cw + bc]));
        }
      }
      srcFrac[r * cols + c] = rawInk / cellPx;
      let best = 0;
      let bestErr = Infinity;
      for (let gi = 0; gi < nCodes; gi++) {
        const e = textCellError(masks, gi * cellPx, eff, raw, cw, ch, tErr);
        if (e < bestErr) {
          bestErr = e;
          best = gi;
        }
      }
      let fg = 4278190080;
      let n = 0;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      const moff = best * cellPx;
      if (F !== null) {
        let di = 0;
        for (let br = 0; br < ch; br++) {
          const py = r * ch + br;
          for (let bc = 0; bc < cw; bc++, di++) {
            const px = c * cw + bc;
            let e = eff[di] - masks[moff + di];
            if (e > 64) e = 64;
            else if (e < -64) e = -64;
            if (e === 0) continue;
            const put = (xx, yy, f) => {
              if (xx >= 0 && xx < BUFFER_WIDTH && yy < BUFFER_HEIGHT) {
                F[yy * BUFFER_WIDTH + xx] += e * f;
              }
            };
            put(px + 1, py, 7 / 16);
            put(px - 1, py + 1, 3 / 16);
            put(px, py + 1, 5 / 16);
            put(px + 1, py + 1, 1 / 16);
          }
        }
      }
      for (let i = 0; i < cellPx; i++) {
        if (masks[moff + i] < 128) {
          const base = ((r * ch + Math.floor(i / cw)) * BUFFER_WIDTH + c * cw + i % cw) * 4;
          sr += srcData[base];
          sg += srcData[base + 1];
          sb += srcData[base + 2];
          n++;
        }
      }
      if (n > 0 && options.fgOut !== void 0) {
        const mr = sr / n;
        const mg = sg / n;
        const mb = sb / n;
        let bd = Infinity;
        for (let p = 0; p < 128; p++) {
          const a = textPal[p];
          const dr = (a >> 16 & 255) - mr;
          const dg = (a >> 8 & 255) - mg;
          const db = (a & 255) - mb;
          const d = dr * dr + dg * dg + db * db;
          if (d < bd) {
            bd = d;
            fg = a;
          }
        }
      }
      if (options.fgOut !== void 0) options.fgOut[r * cols + c] = fg;
      chosen[r * cols + c] = best;
      const code = TEXT_GLYPH_CODES[best];
      const ra = textOffset(r) + 1024;
      if (mode === 0) mem.main[ra + c] = code;
      else if (c % 2 === 0) mem.aux[ra + (c >> 1)] = code;
      else mem.main[ra + (c >> 1)] = code;
    }
  }
  const GAP_EPS = 0.06;
  const gapCells = [];
  for (let r = 0; r < 24; r++) {
    for (let c = 0; c < cols; c++) {
      const f = srcFrac[r * cols + c];
      let nearest = Infinity;
      for (let gi = 0; gi < nCodes; gi++) {
        const d = Math.abs(codeInk[gi] - f);
        if (d < nearest) nearest = d;
      }
      if (nearest > GAP_EPS) gapCells.push(r * cols + c);
    }
  }
  if (tErr.bandBalance && gapCells.length >= 0.25 * (24 * cols)) {
    const bands = mode === 1 ? 2 : 1;
    for (let band = 0; band < bands; band++) {
      let bandPx = 0;
      let bandRend = 0;
      let gapRend = 0;
      const cells = [];
      for (let r = 0; r < 24; r++) {
        for (let c = 0; c < cols; c++) {
          if (c % bands !== band) continue;
          bandPx += cellPx;
          bandRend += codeInk[chosen[r * cols + c]] * cellPx;
          const i = r * cols + c;
          if (gapCells.includes(i)) {
            cells.push(i);
            gapRend += codeInk[chosen[i]] * cellPx;
          }
        }
      }
      if (cells.length === 0) continue;
      let srcBand = 0;
      for (let r = 0; r < 24; r++) {
        for (let c = 0; c < cols; c++) {
          if (c % bands === band) srcBand += srcFrac[r * cols + c];
        }
      }
      const nCells = bandPx / cellPx;
      const nonGap = nCells - cells.length;
      const nonGapRend = nonGap > 0 ? (bandRend - gapRend) / (nonGap * cellPx) : 0;
      const fNeed = Math.min(1, Math.max(0, (srcBand - nonGapRend * nonGap) / cells.length));
      const loF = [];
      const hiF = [];
      const picks = [];
      for (const i of cells) {
        const cf = srcFrac[i];
        const r = Math.floor(i / cols);
        const c = i % cols;
        const L = new Int32Array(cellPx);
        let bi = 0;
        for (let br = 0; br < ch; br++) {
          const py = r * ch + br;
          for (let bc = 0; bc < cw; bc++, bi++) {
            const base = py * BUFFER_WIDTH + c * cw + bc << 2;
            L[bi] = srcData[base] * 77 + srcData[base + 1] * 150 + srcData[base + 2] * 29 >> 8;
          }
        }
        let lo = -1;
        let loE = Infinity;
        let hi = -1;
        let hiE = Infinity;
        for (let gi = 0; gi < nCodes; gi++) {
          const e = textCellError(masks, gi * cellPx, L, L, cw, ch, tErr);
          if (codeInk[gi] <= cf && e < loE) {
            loE = e;
            lo = gi;
          }
          if (codeInk[gi] >= cf && e < hiE) {
            hiE = e;
            hi = gi;
          }
        }
        picks.push(lo, hi);
        loF.push(codeInk[lo]);
        hiF.push(codeInk[hi]);
      }
      let avgLo = 0;
      let avgHi = 0;
      for (let k = 0; k < cells.length; k++) {
        avgLo += loF[k];
        avgHi += hiF[k];
      }
      avgLo /= cells.length;
      avgHi /= cells.length;
      const f = avgHi > avgLo ? Math.min(1, Math.max(0, (fNeed - avgLo) / (avgHi - avgLo))) : 0;
      let acc = 0;
      for (let k = 0; k < cells.length; k++) {
        const i = cells[k];
        const r = Math.floor(i / cols);
        const c = i % cols;
        acc += f;
        let pick = picks[k * 2];
        if (acc >= 1) {
          acc -= 1;
          pick = picks[k * 2 + 1];
        }
        chosen[i] = pick;
        const code = TEXT_GLYPH_CODES[pick];
        const ra = textOffset(r) + 1024;
        if (mode === 0) mem.main[ra + c] = code;
        else if (c % 2 === 0) mem.aux[ra + (c >> 1)] = code;
        else mem.main[ra + (c >> 1)] = code;
        if (options.fgOut !== void 0) {
          const mo = pick * cellPx;
          let n2 = 0;
          let sr2 = 0;
          let sg2 = 0;
          let sb2 = 0;
          for (let y = 0; y < ch; y++) {
            for (let x = 0; x < cw; x++) {
              if (masks[mo + y * cw + x] < 128) {
                const base = (r * ch + y) * BUFFER_WIDTH + c * cw + x << 2;
                sr2 += srcData[base];
                sg2 += srcData[base + 1];
                sb2 += srcData[base + 2];
                n2++;
              }
            }
          }
          let fg2 = 4278190080;
          if (n2 > 0) {
            const mr = sr2 / n2;
            const mg = sg2 / n2;
            const mb = sb2 / n2;
            let bd = Infinity;
            for (let p = 0; p < 128; p++) {
              const a = textPal[p];
              const dr = (a >> 16 & 255) - mr;
              const dg = (a >> 8 & 255) - mg;
              const db = (a & 255) - mb;
              const d = dr * dr + dg * dg + db * db;
              if (d < bd) {
                bd = d;
                fg2 = a;
              }
            }
          }
          options.fgOut[r * cols + c] = fg2;
        }
      }
    }
  }
  return { main: mem.main, aux: mem.aux, switches: switchesForMode(mode) };
}
var dhgrSolCache = null;
function hsvHuePerceptual(r, g, b) {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  if (mx - mn < 1) return -1;
  let h;
  if (mx === r) h = (g - b) / (mx - mn) % 6;
  else if (mx === g) h = (b - r) / (mx - mn) + 2;
  else h = (r - g) / (mx - mn) + 4;
  h *= 60;
  if (h < 0) h += 360;
  return h;
}
function dhgrSimWindow(i, f, straddle, add) {
  const word = (f[0] | f[1] << 7 | f[2] << 14 | f[3] << 21) & 268435455;
  let bits = ((word << 3 | straddle) & 4294967295) >>> 0;
  const inj = (add & 7) << 10 >>> 0;
  for (let k = 0; k < i; k++) {
    bits = bits >>> 1;
    if (k === 20) bits = (bits | inj) >>> 0;
  }
  return bits & 127;
}
function dhgrSolveWord(pal, black, white, argb) {
  const wordOf = (f) => (f[0] | f[1] << 7 | f[2] << 14 | f[3] << 21) & 268435455;
  const straddleOf = (f) => wordOf(f) >> 25 & 7;
  const addOf = (f) => wordOf(f) & 7;
  const okCtx = (f, straddle) => {
    const add = addOf(f);
    for (let i = 0; i < 28; i++) {
      if (pal[i % 4][dhgrSimWindow(i, f, straddle, add)] !== argb) return false;
    }
    return true;
  };
  const okAll = (f) => okCtx(f, 0) && okCtx(f, straddleOf(f));
  if (process.env.CONV_DEBUG) {
    console.error("  solver called for argb", argb.toString(16), "rgb", [argb >> 16 & 255, argb >> 8 & 255, argb & 255]);
  }
  if (process.env.CONV_DEBUG && argb === (255 << 24 | 255 << 16 | 128 << 8 | 0) >>> 0) {
    for (let i = 0; i < 28; i++) {
      const base = [0, 0, 0, 0];
      const w0a = dhgrSimWindow(i, base, 0, addOf(base));
      const w0b = dhgrSimWindow(i, base, straddleOf(base), addOf(base));
      const out = [];
      for (let j = 0; j < 4; j++) {
        let touched = false;
        for (const v of [1, 2, 4, 8, 16, 32, 64]) {
          const f = base.slice();
          f[j] = v;
          if (dhgrSimWindow(i, f, 0, addOf(f)) !== w0a || dhgrSimWindow(i, f, straddleOf(f), addOf(f)) !== w0b) {
            touched = true;
            break;
          }
        }
        if (touched) out.push(j);
      }
      console.error("  col", i, "deps", out.join(","));
    }
  }
  const deps = (i) => {
    const base = [0, 0, 0, 0];
    const w0a = dhgrSimWindow(i, base, 0, addOf(base));
    const w0b = dhgrSimWindow(i, base, straddleOf(base), addOf(base));
    const out = [];
    for (let j = 0; j < 4; j++) {
      let touched = false;
      for (const v of [1, 2, 4, 8, 16, 32, 64]) {
        const f = base.slice();
        f[j] = v;
        if (dhgrSimWindow(i, f, 0, addOf(f)) !== w0a || dhgrSimWindow(i, f, straddleOf(f), addOf(f)) !== w0b) {
          touched = true;
          break;
        }
      }
      if (touched) out.push(j);
    }
    return out;
  };
  const groups = /* @__PURE__ */ new Map();
  for (let i = 0; i < 28; i++) {
    const d = deps(i);
    if (d.length > 2) break;
    const key = d.join(",");
    (groups.get(key) ?? groups.set(key, []).get(key)).push(i);
  }
  if (groups.size > 0) {
    const pairKeys = [...groups.keys()].filter((k) => k.includes(","));
    const compat = /* @__PURE__ */ new Map();
    for (const key of pairKeys) {
      const [j, k] = key.split(",").map(Number);
      const arr = new Uint32Array(256);
      for (let a = 0; a < 128; a++) {
        for (let b = 0; b < 128; b++) {
          const f = [0, 0, 0, 0];
          f[j] = a;
          f[k] = b;
          let ok = true;
          for (const i of groups.get(key)) {
            if (pal[i % 4][dhgrSimWindow(i, f, 0, addOf(f))] !== argb || pal[i % 4][dhgrSimWindow(i, f, straddleOf(f), addOf(f))] !== argb) {
              ok = false;
              break;
            }
          }
          if (ok) {
            if (b < 64) arr[a * 2] |= 1 << b;
            else arr[a * 2 + 1] |= 1 << b - 64;
          }
        }
      }
      compat.set(key, arr);
    }
    const single = /* @__PURE__ */ new Map();
    for (const key of groups.keys()) {
      if (key.includes(",")) continue;
      const j = Number(key);
      const arr = new Uint8Array(128);
      for (let a = 0; a < 128; a++) {
        const f = [0, 0, 0, 0];
        f[j] = a;
        let ok = true;
        for (const i of groups.get(key)) {
          if (pal[i % 4][dhgrSimWindow(i, f, 0, addOf(f))] !== argb || pal[i % 4][dhgrSimWindow(i, f, straddleOf(f), addOf(f))] !== argb) {
            ok = false;
            break;
          }
        }
        arr[a] = ok ? 1 : 0;
      }
      single.set(j, arr);
    }
    const bit = (key, a, b) => {
      const arr = compat.get(key);
      if (!arr) return true;
      return b < 64 ? (arr[a * 2] & 1 << b) !== 0 : (arr[a * 2 + 1] & 1 << b - 64) !== 0;
    };
    for (let f0 = 0; f0 < 128; f0++) {
      if (single.get(0) && !single.get(0)[f0]) continue;
      for (let f1 = 0; f1 < 128; f1++) {
        if (single.get(1) && !single.get(1)[f1]) continue;
        if (!bit("0,1", f0, f1)) continue;
        for (let f2 = 0; f2 < 128; f2++) {
          if (single.get(2) && !single.get(2)[f2]) continue;
          if (!bit("1,2", f1, f2)) continue;
          for (let f3 = 0; f3 < 128; f3++) {
            if (single.get(3) && !single.get(3)[f3]) continue;
            if (!bit("2,3", f2, f3)) continue;
            if (!bit("0,3", f0, f3)) continue;
            const f = [f0, f1, f2, f3];
            if (okAll(f)) {
              if (process.env.CONV_DEBUG) {
                console.error("  EXACT WORD for", argb.toString(16), "->", f.map((x) => x.toString(16).padStart(2, "0")).join(""));
              }
              return f;
            }
          }
        }
      }
    }
  }
  const desc = dhgrDescentWord(pal, black, white, argb);
  if (process.env.CONV_DEBUG && (argb === (255 << 24 | 255 << 16 | 86 << 8 | 0) >>> 0 || argb === (255 << 24 | 210 << 16 | 41 << 8 | 255) >>> 0 || argb === (255 << 24 | 160 << 16 | 168 << 8 | 255) >>> 0)) {
    console.error("  DESCENT WORD for", argb.toString(16), ":", desc.map((x) => x.toString(16).padStart(2, "0")).join(""));
  }
  return desc;
}
function dhgrDescentWord(pal, black, white, argb) {
  const src = new Float64Array(3);
  srgbToOklab(argb >> 16 & 255, argb >> 8 & 255, argb & 255, src, 0);
  const tmp = new Float64Array(3);
  const st = newScanlineState();
  const row = new Int32Array(BUFFER_WIDTH);
  const cost = (f) => {
    const w = (f[0] | f[1] << 7 | f[2] << 14 | f[3] << 21) & 268435455;
    for (let s = 0; s < 20; s++) st.words[s] = w;
    emitScanline(pal, black, white, st, row, false, false);
    let sum = 0;
    for (let i = 0; i < 28; i++) {
      const a = row[i] >>> 0;
      srgbToOklab(a >> 16 & 255, a >> 8 & 255, a & 255, tmp, 0);
      const dl = src[0] - tmp[0], da = src[1] - tmp[1], db = src[2] - tmp[2];
      sum += dl * dl + da * da + db * db;
    }
    return sum;
  };
  let best = [0, 0, 0, 0];
  let bestC = cost(best);
  for (let p = 0; p < 128; p++) {
    const f = [p, p, p, p];
    const c = cost(f);
    if (c < bestC) {
      bestC = c;
      best = f;
    }
  }
  for (const seed of [[0, 0, 0, 0], best.slice()]) {
    let f = seed;
    let c = cost(f);
    for (let pass = 0; pass < 3; pass++) {
      let improved = false;
      for (let j = 0; j < 4; j++) {
        for (let v = 0; v < 128; v++) {
          if (f[j] === v) continue;
          const g = f.slice();
          g[j] = v;
          const gc = cost(g);
          if (gc < c - 1e-9) {
            c = gc;
            f = g;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
    if (c < bestC) {
      bestC = c;
      best = f;
    }
  }
  return best;
}
function dhgrSolutionsFor(palette) {
  if (dhgrSolCache) return dhgrSolCache;
  const pal = palette.solidPaletteARGB;
  const map = /* @__PURE__ */ new Map();
  const seen = /* @__PURE__ */ new Set();
  for (let p = 0; p < 128; p++) {
    const argb = pal[0][p] >>> 0;
    if (seen.has(argb)) continue;
    seen.add(argb);
    map.set(argb, dhgrSolveWord(pal, palette.blackARGB, palette.whiteARGB, argb));
  }
  dhgrSolCache = map;
  return map;
}
function convertImage(src, options = {}) {
  const mode = options.mode ?? 4;
  if (![0, 1, 2, 3, 4, 5, 6, 7].includes(mode)) {
    throw new ConvertValidationError(`convertImage: mode ${mode} is not a graphics or text mode (0-7)`);
  }
  const algorithm = options.algorithm ?? "nearest";
  if (!ALGORITHMS.includes(algorithm)) {
    throw new Error(`convertImage: unknown algorithm ${String(algorithm)}`);
  }
  if (src.width !== BUFFER_WIDTH || src.height !== BUFFER_HEIGHT) {
    throw new Error(`convertImage: source must be ${BUFFER_WIDTH}x${BUFFER_HEIGHT}`);
  }
  const palette = options.palette ?? loadPaletteSource();
  const mem = new AppleIIMemory();
  const adjData = options.adjust ? adjustSource(src.data, options.adjust) : null;
  if (mode === 0 || mode === 1) {
    if (algorithm !== "nearest") {
      throw new ConvertValidationError(
        `convertImage: algorithm '${algorithm}' is not supported for text modes 0/1; use 'nearest'`
      );
    }
    return convertText(
      adjData ? { width: src.width, height: src.height, data: adjData } : src,
      mode,
      options
    );
  }
  const ctx = {
    mem,
    glyphs: options.glyphs ?? loadGlyphSource(),
    palette,
    charMap: CHAR_MAP1,
    activePalette: palette.solidPaletteARGB,
    black: palette.blackARGB,
    white: palette.whiteARGB,
    enableVideo7: true
  };
  const hiresMode = mode !== 3 && mode !== 5 && mode !== 6;
  const hiBitGating = mode === 6 && (options.monitor ?? "ntsc") === "rgb";
  const dhgrSol = mode === 5 || mode === 6 ? dhgrSolutionsFor(palette) : null;
  const scanMode = mode === 7 ? 4 : mode;
  const st = newScanlineState();
  const row = new Int32Array(BUFFER_WIDTH);
  const srcData = adjData ?? src.data;
  const depositWord = (y, s, carry) => {
    const ra = rowAddressFor(mem, scanMode, y);
    st.words[s] = 0;
    if (carry !== void 0) st.extraHalfBit = carry;
    const writer = WRITERS[scanMode];
    if (scanMode === 2 || scanMode === 3) {
      writer(ctx, st, ra, s * 2, y);
      writer(ctx, st, ra, s * 2 + 1, y);
    } else {
      writer(ctx, st, ra, s * 2, y);
    }
  };
  const depositLine = (y) => {
    st.words.fill(0);
    st.colorActive.fill(0);
    st.useColor.fill(0);
    st.extraHalfBit = false;
    const ra = rowAddressFor(mem, scanMode, y);
    const writer = WRITERS[scanMode];
    const step = scanMode === 2 || scanMode === 3 ? 1 : 2;
    for (let x = 0; x < 40; x += step) writer(ctx, st, ra, x, y);
  };
  const tmpCarry = newScanlineState();
  const replayCarry = (y, s) => {
    const ra = rowAddressFor(mem, scanMode, y);
    let carry = false;
    for (let i = 0; i < s; i++) {
      tmpCarry.extraHalfBit = carry;
      WRITERS[4](ctx, tmpCarry, ra, i * 2, y);
      carry = tmpCarry.extraHalfBit;
    }
    return carry;
  };
  const stepCarry = (y, w, carryIn) => {
    tmpCarry.extraHalfBit = carryIn;
    WRITERS[4](ctx, tmpCarry, rowAddressFor(mem, scanMode, y), w * 2, y);
    return tmpCarry.extraHalfBit;
  };
  const emitRange = (word, colFrom, colTo) => {
    emitScanline(
      ctx.activePalette,
      ctx.black,
      ctx.white,
      st,
      row,
      hiresMode,
      hiBitGating,
      void 0,
      word,
      word + 1,
      colFrom,
      colTo
    );
  };
  const emitRow = () => {
    for (let s = 0; s < 20; s++) emitRange(s, 0, 28);
  };
  const diffuse = algorithm === "floydsteinberg" ? floydsteinberg : algorithm === "atkinson" ? atkinson : null;
  const bayer = algorithm === "bayer4" ? BAYER4 : algorithm === "bayer8" ? BAYER8 : null;
  const bayerN = bayer === BAYER4 ? 4 : bayer === BAYER8 ? 8 : 0;
  const errCur = new Float32Array(BUFFER_WIDTH * 3);
  const errNext = new Float32Array(BUFFER_WIDTH * 3);
  const errNN = new Float32Array(BUFFER_WIDTH * 3);
  const rowBlack = new Uint8Array(BUFFER_WIDTH);
  const base = new Float32Array(BUFFER_WIDTH * 3);
  const baseLab = new Float64Array(BUFFER_WIDTH * 3);
  const labCache = /* @__PURE__ */ new Map();
  const labOf = (argb) => {
    let v = labCache.get(argb);
    if (v === void 0) {
      const o = new Float64Array(3);
      srgbToOklab(argb >> 16 & 255, argb >> 8 & 255, argb & 255, o, 0);
      v = [o[0], o[1], o[2]];
      labCache.set(argb, v);
    }
    return v;
  };
  let reps = [];
  const repsSolid = [];
  if (mode === 5 || mode === 6) {
    const pal = palette.solidPaletteARGB;
    const seen = /* @__PURE__ */ new Set();
    for (let p = 0; p < 128; p++) {
      const c = pal[0][p];
      if (!seen.has(c)) {
        seen.add(c);
        reps.push(p);
      }
    }
    if (hiBitGating) {
      const withHi = [];
      for (const r of reps) withHi.push(r, r | 128);
      reps = withHi;
    }
    for (let p = 0; p < 128; p++) {
      const c = pal[0][p];
      let tiled = 0;
      for (let g = 0; g < 4; g++) tiled |= p << g * 7;
      const solidFor = (stream, hasBit33) => {
        for (let j = 0; j < 28; j++) {
          const idx = j === 27 && hasBit33 ? (
            // stream bit 32 is lost to 32-bit shifts: rebuild window
            // positions 5-6 from the add nibble (stream bits 32-33)
            stream >>> 27 & 31 | (tiled & 7) << 5 & 96
          ) : stream >>> j & 127;
          if (pal[0][idx] !== c) return false;
        }
        return true;
      };
      const interior = tiled << 3 | tiled >> 25 & 7 | (tiled & 7) << 31;
      if (!solidFor(interior, true)) continue;
      reps.push(p);
      repsSolid.push(p);
    }
  }
  let slotCands = null;
  if (dhgrSol) {
    slotCands = [0, 1, 2, 3].map((slot) => {
      const set = new Set(reps);
      for (const f of dhgrSol.values()) set.add(f[slot]);
      return [...set];
    });
  }
  let estRep = null;
  let computeEstRep = null;
  if (mode === 5 || mode === 6) {
    const pal = palette.solidPaletteARGB;
    const repLab = repsSolid.map((r) => {
      let r0 = 0, g0 = 0, b0 = 0;
      for (let ph = 0; ph < 4; ph++) {
        const a = pal[ph][r & 127];
        r0 += a >> 16 & 255;
        g0 += a >> 8 & 255;
        b0 += a & 255;
      }
      const o = new Float64Array(3);
      srgbToOklab(r0 / 4, g0 / 4, b0 / 4, o, 0);
      return o;
    });
    estRep = new Int32Array(80);
    const est = estRep;
    computeEstRep = (base2) => {
      const yEnd = Math.min(base2 + 2, BUFFER_HEIGHT);
      const nPix = (yEnd - base2) * 7;
      for (let u = 0; u < 80; u++) {
        let sr = 0, sg = 0, sb = 0;
        for (let yy = base2; yy < yEnd; yy++) {
          for (let xx = u * 7; xx < u * 7 + 7; xx++) {
            const o2 = (yy * BUFFER_WIDTH + xx) * 4;
            sr += srcData[o2];
            sg += srcData[o2 + 1];
            sb += srcData[o2 + 2];
          }
        }
        const o = new Float64Array(3);
        srgbToOklab(sr / nPix, sg / nPix, sb / nPix, o, 0);
        let best = -1, bestD = Infinity;
        for (let r = 0; r < repLab.length; r++) {
          const dl = o[0] - repLab[r][0], da = o[1] - repLab[r][1], db = o[2] - repLab[r][2];
          const d = dl * dl + da * da + db * db;
          if (d < bestD) {
            bestD = d;
            best = r;
          }
        }
        est[u] = best >= 0 ? repsSolid[best] : 0;
      }
    };
  }
  let est4 = null;
  let computeEst4 = null;
  if (mode === 4) {
    const pal = palette.solidPaletteARGB;
    const palLab = [];
    for (let p = 0; p < 128; p++) palLab.push(labOf(pal[0][p]));
    est4 = new Int32Array(20);
    const est = est4;
    computeEst4 = (base2) => {
      const yEnd = Math.min(base2 + 2, BUFFER_HEIGHT);
      const nPix = (yEnd - base2) * 28;
      for (let u = 0; u < 20; u++) {
        let r0 = 0, g0 = 0, b0 = 0;
        for (let yy = base2; yy < yEnd; yy++) {
          for (let x = u * 28; x < u * 28 + 28; x++) {
            const o2 = (yy * BUFFER_WIDTH + x) * 4;
            r0 += srcData[o2];
            g0 += srcData[o2 + 1];
            b0 += srcData[o2 + 2];
          }
        }
        const o = new Float64Array(3);
        srgbToOklab(r0 / nPix, g0 / nPix, b0 / nPix, o, 0);
        let bi = 0, bd = Infinity;
        for (let p = 0; p < 128; p++) {
          const dl = o[0] - palLab[p][0], da = o[1] - palLab[p][1], db = o[2] - palLab[p][2];
          const d = dl * dl + da * da + db * db;
          if (d < bd) {
            bd = d;
            bi = p;
          }
        }
        est[u] = bi;
      }
    };
  }
  let est23 = null;
  let computeEst23 = null;
  if (mode === 2 || mode === 3) {
    const flat = palette.flatPalette16RGB;
    const flatLab = [];
    for (let n = 0; n < 16; n++) {
      flatLab.push(labOf(flat[n][0] << 16 | flat[n][1] << 8 | flat[n][2]));
    }
    const unitCols = mode === 2 ? 14 : 7;
    const unitCount2 = mode === 2 ? 40 : 80;
    est23 = new Int32Array(unitCount2);
    const est = est23;
    computeEst23 = (base2) => {
      const yEnd = Math.min(base2 + 2, BUFFER_HEIGHT);
      const nPix = (yEnd - base2) * unitCols;
      for (let u = 0; u < unitCount2; u++) {
        let r0 = 0, g0 = 0, b0 = 0;
        for (let yy = base2; yy < yEnd; yy++) {
          for (let xx = u * unitCols; xx < u * unitCols + unitCols; xx++) {
            const o2 = (yy * BUFFER_WIDTH + xx) * 4;
            r0 += srcData[o2];
            g0 += srcData[o2 + 1];
            b0 += srcData[o2 + 2];
          }
        }
        const o = new Float64Array(3);
        srgbToOklab(r0 / nPix, g0 / nPix, b0 / nPix, o, 0);
        let best = 0, bestD = Infinity;
        for (let n = 0; n < 16; n++) {
          const pl = flatLab[n];
          const dl = o[0] - pl[0], da = o[1] - pl[1], db = o[2] - pl[2];
          const d = dl * dl + da * da + db * db;
          if (d < bestD) {
            bestD = d;
            best = n;
          }
        }
        est[u] = best;
      }
    };
  }
  const rowExactGate = new Uint8Array(BUFFER_HEIGHT);
  const pal0 = palette.solidPaletteARGB[0];
  const argbOf = (r, g, b) => (255 << 24 | r << 16 | g << 8 | b) >>> 0;
  const exactFor = (r, g, b) => {
    const argb = argbOf(r, g, b);
    if (mode === 5 || mode === 6) {
      const sol = dhgrSol?.get(argb);
      if (!sol) return false;
      const word = ((sol[0] | sol[1] << 7 | sol[2] << 14 | sol[3] << 21) & 268435455) >>> 0;
      const pal = palette.solidPaletteARGB;
      for (const straddle of [word >> 25 & 7, 0]) {
        for (let i = 0; i < 28; i++) {
          if (pal[i % 4][dhgrSimWindow(i, sol, straddle, word & 7)] !== argb) return false;
        }
      }
      return true;
    }
    if (mode === 2 || mode === 3) {
      for (let f = 0; f < 16; f++) {
        const pat = (f | f << 4 | f << 8 | (f & 3) << 12) << 2;
        if (pal0[pat & 127] === argb) return true;
      }
      return false;
    }
    if (mode === 4) {
      return argb === argbOf(255, 255, 255) || argb === argbOf(0, 0, 0);
    }
    if (mode === 7) {
      for (const c of palette.flatPalette16RGB) {
        if (c[0] === r && c[1] === g && c[2] === b) return true;
      }
      return false;
    }
    return false;
  };
  if (diffuse) {
    for (let gy = 0; gy < BUFFER_HEIGHT; gy++) {
      let o = gy * BUFFER_WIDTH * 4;
      const r0 = srcData[o];
      const g0 = srcData[o + 1];
      const b0 = srcData[o + 2];
      let constant = true;
      for (let x = 1; x < BUFFER_WIDTH; x++) {
        o += 4;
        if (srcData[o] !== r0 || srcData[o + 1] !== g0 || srcData[o + 2] !== b0) {
          constant = false;
          break;
        }
      }
      if (!constant) continue;
      if (exactFor(r0, g0, b0)) rowExactGate[gy] = 1;
    }
  }
  for (let by = 0; by < BUFFER_HEIGHT; by++) {
    const y = mode === 7 ? by >> 2 : by >> 1;
    if (mode === 7 && (by & 3) !== 0) continue;
    if (mode !== 7 && (by & 1) === 0) depositLine(y);
    if (computeEstRep) computeEstRep(by);
    else if (computeEst4) computeEst4(by);
    else if (computeEst23) computeEst23(by);
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const srcOff = (by * BUFFER_WIDTH + x) * 4;
      const i = x * 3;
      const bias = bayer ? (bayer[by % bayerN * bayerN + (x + by) % bayerN] / (bayerN * bayerN) - 0.5) * DITHER_AMPLITUDE : 0;
      for (let ch = 0; ch < 3; ch++) {
        let v = srcData[srcOff + ch] + bias;
        base[i + ch] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
      srgbToOklab(base[i], base[i + 1], base[i + 2], baseLab, i);
      rowBlack[x] = base[i] * 77 + base[i + 1] * 150 + base[i + 2] * 29 >> 8 < 16 ? 1 : 0;
    }
    const score = (x0, x1, rowOffset = 0) => {
      let e = 0;
      for (let x = x0; x < x1; x++) {
        const pl = labOf(row[x + rowOffset]);
        const i = x * 3;
        const dl = baseLab[i] + errCur[i] - pl[0];
        const da = baseLab[i + 1] + errCur[i + 1] - pl[1];
        const db = baseLab[i + 2] + errCur[i + 2] - pl[2];
        e += Math.sqrt(dl * dl + da * da + db * db);
      }
      return e;
    };
    let bestErr = Infinity;
    let bestApply = null;
    if (mode === 7) {
      const r = by >> 2;
      const pageBase = 1024 + r * 80;
      const pal = palette.flatPalette16RGB;
      const cl = (v) => v < 0 ? 0 : v > 255 ? 255 : v;
      const lab4 = new Float64Array(4 * BUFFER_WIDTH * 3);
      const predLab7 = [];
      for (let n = 0; n < 16; n++) predLab7.push(labOf(mode7NibbleARGB(pal, n)));
      for (let k = 0; k < 160; k++) {
        const addr = pageBase + (k >> 1);
        const x0 = mode7PixelX(k);
        const x1 = mode7PixelX(k + 1);
        const keep = mem.main[addr];
        for (let yy = by; yy < by + 4; yy++) {
          const li = (yy - by) * BUFFER_WIDTH * 3;
          for (let x = x0; x < x1; x++) {
            const bias = bayer ? (bayer[yy % bayerN * bayerN + x % bayerN] / (bayerN * bayerN) - 0.5) * DITHER_AMPLITUDE : 0;
            const i = x * 3;
            const so = (yy * BUFFER_WIDTH + x) * 4;
            const cr = cl(srcData[so] + bias);
            const cg = cl(srcData[so + 1] + bias);
            const cb = cl(srcData[so + 2] + bias);
            srgbToOklab(cr, cg, cb, lab4, li + i);
          }
        }
        let blk = 0;
        let brt = 0;
        for (let yy = by; yy < by + 4; yy++) {
          for (let x = x0; x < x1; x++) {
            const o = (yy * BUFFER_WIDTH + x) * 4;
            const l = srcData[o] * 77 + srcData[o + 1] * 150 + srcData[o + 2] * 29 >> 8;
            if (l < 64) blk++;
            else if (l > 192) brt++;
          }
        }
        const guardBlack = blk > 0 && blk >= brt;
        const guardThin = blk > 0 && brt > blk && blk * 4 <= blk + brt;
        for (let n = 0; n < 16; n++) {
          const nLuma = pal[n][0] * 77 + pal[n][1] * 150 + pal[n][2] * 29 >> 8;
          if ((guardBlack || guardThin) && nLuma > 128) continue;
          const value = (k & 1) === 0 ? keep & 15 | n << 4 : keep & 240 | n;
          const pl = predLab7[n];
          let e = 0;
          for (let yy = by; yy < by + 4; yy++) {
            const carry = yy === by ? 1 : 0;
            const li = (yy - by) * BUFFER_WIDTH * 3;
            for (let x = x0; x < x1; x++) {
              const i = x * 3;
              const dl = lab4[li + i] + errCur[i] * carry - pl[0];
              const da = lab4[li + i + 1] + errCur[i + 1] * carry - pl[1];
              const db = lab4[li + i + 2] + errCur[i + 2] * carry - pl[2];
              e += Math.sqrt(dl * dl + da * da + db * db);
            }
          }
          if (e < bestErr) {
            bestErr = e;
            bestApply = () => {
              mem.main[addr] = value;
            };
          }
        }
        if (bestApply) {
          bestApply();
          bestApply = null;
          if (diffuse && rowExactGate[by] === 0) {
            const pl = predLab7[mem.main[addr] >> ((k & 1) === 0 ? 4 : 0) & 15];
            for (let x = x0; x < x1; x++) {
              const i = x * 3;
              let d0 = 0;
              let d1 = 0;
              let d2 = 0;
              for (let yy = by; yy < by + 4; yy++) {
                const li = (yy - by) * BUFFER_WIDTH * 3;
                d0 += lab4[li + i] - pl[0];
                d1 += lab4[li + i + 1] - pl[1];
                d2 += lab4[li + i + 2] - pl[2];
              }
              diffuse(errCur, errNext, errNN, x, d0 + errCur[i], d1 + errCur[i + 1], d2 + errCur[i + 2]);
            }
          }
        }
        bestErr = Infinity;
      }
    } else {
      const ra = rowAddressFor(mem, scanMode, y);
      const unitCount = mode === 2 || mode === 3 ? 40 : mode === 4 ? 20 : 80;
      const cols = mode === 2 || mode === 3 ? 14 : mode === 4 ? 28 : 7;
      for (let u = 0; u < unitCount; u++) {
        bestErr = Infinity;
        bestApply = null;
        const x0 = u * cols;
        const x1 = x0 + cols;
        const word = mode === 2 || mode === 3 ? u >> 1 : mode === 4 ? u : u >> 2;
        const colIn = mode === 4 ? 0 : (u & (mode === 2 || mode === 3 ? 1 : 3)) * cols;
        if (diffuse) {
          let black = true;
          for (let x = x0; x < x1; x++) {
            if (!rowBlack[x]) {
              black = false;
              break;
            }
          }
          if (black) {
            if (mode === 2 || mode === 3) {
              mem.main[ra + u] = 0;
              if (mode === 3) mem.aux[ra + u] = 0;
            } else if (mode === 4) {
              mem.main[ra + u * 2] = 0;
              mem.main[ra + u * 2 + 1] = 0;
            } else {
              const slot = u & 3;
              const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
              bank[ra + (u >> 2) * 2 + (slot >= 2 ? 1 : 0)] = 0;
            }
            depositWord(y, word);
            continue;
          }
        }
        const xw0 = x0 >= 3 ? x0 - 3 : 0;
        let xw1 = x1 + 3 < BUFFER_WIDTH ? x1 + 3 : BUFFER_WIDTH;
        const seedSave = [];
        if ((mode === 2 || mode === 3) && u + 1 < unitCount) {
          if (est23) {
            const n = est23[u + 1];
            const par = y & 7;
            const keep = par < 4 ? 240 : 15;
            const nib = par < 4 ? n : n << 4;
            if (mode === 3) {
              seedSave.push([mem.aux, ra + u + 1, mem.aux[ra + u + 1]]);
              seedSave.push([mem.main, ra + u + 1, mem.main[ra + u + 1]]);
              mem.aux[ra + u + 1] = mem.aux[ra + u + 1] & keep | nib;
              mem.main[ra + u + 1] = mem.main[ra + u + 1] & keep | nib;
            } else {
              seedSave.push([mem.main, ra + u + 1, mem.main[ra + u + 1]]);
              mem.main[ra + u + 1] = mem.main[ra + u + 1] & keep | nib;
            }
            depositWord(y, u + 1 >> 1);
          } else {
            xw1 = x1;
          }
        }
        let carryIn = false;
        const evalCand = (apply) => {
          apply();
          const straddleOff = mode === 2 || mode === 4 ? 2 : mode === 3 || mode === 5 || mode === 6 ? 3 : 0;
          const winEnd = colIn + straddleOff + cols;
          const over = winEnd > 28 ? winEnd - 28 : 0;
          if (xw1 > x1 && word + 1 < 20) {
            if (mode === 4) depositWord(y, word + 1, stepCarry(y, word, carryIn));
            else depositWord(y, word + 1);
          }
          emitRange(word, over > 0 ? colIn : colIn + straddleOff, winEnd > 28 ? 28 : winEnd);
          if (xw1 > x1) {
            const extra = xw1 - x1;
            if (mode === 4) {
              emitRange(word + 1, 0, straddleOff + extra);
            } else if (mode === 2 || mode === 3) {
              if ((u & 1) === 0) emitRange(word, colIn + straddleOff + cols, colIn + straddleOff + cols + extra);
              else emitRange(word + 1, 0, straddleOff + extra);
            } else if ((u & 3) < 3) {
              emitRange(word, colIn + straddleOff + cols, colIn + straddleOff + cols + extra);
            } else {
              emitRange(word + 1, 0, straddleOff + extra);
            }
          }
          const e = over > 0 ? score(xw0, x1 - over, straddleOff) + score(x1, xw1, straddleOff) : score(xw0, xw1, straddleOff);
          for (const [bank, addr, v] of seedSave) bank[addr] = v;
          return e;
        };
        if (est4 && u + 1 < 20) {
          const e4 = est4[u + 1];
          mem.main[ra + (u + 1) * 2] = e4;
          mem.main[ra + (u + 1) * 2 + 1] = e4;
        }
        if (mode === 2) {
          const parity = y & 7;
          const addr = ra + u;
          const keep = mem.main[addr];
          for (let n = 0; n < 16; n++) {
            const value = parity < 4 ? keep & 240 | n : keep & 15 | n << 4;
            const e = evalCand(() => {
              mem.main[addr] = value;
              depositWord(y, word);
            });
            if (e < bestErr) {
              bestErr = e;
              bestApply = () => {
                mem.main[addr] = value;
                depositWord(y, word);
              };
            }
          }
        } else if (mode === 3) {
          const addr = ra + u;
          const parity = y & 7;
          const keepA = mem.aux[addr];
          const keepM = mem.main[addr];
          const valA = (n) => parity < 4 ? keepA & 240 | n : keepA & 15 | n << 4;
          const valM = (n) => parity < 4 ? keepM & 240 | n : keepM & 15 | n << 4;
          let bestN1 = 0;
          for (let n = 0; n < 16; n++) {
            const e = evalCand(() => {
              mem.aux[addr] = valA(n);
              depositWord(y, word);
            });
            if (e < bestErr) {
              bestErr = e;
              bestN1 = n;
            }
          }
          let bestN2 = 0;
          let e2 = Infinity;
          for (let n = 0; n < 16; n++) {
            const e = evalCand(() => {
              mem.aux[addr] = valA(bestN1);
              mem.main[addr] = valM(n);
              depositWord(y, word);
            });
            if (e < e2) {
              e2 = e;
              bestN2 = n;
            }
          }
          mem.aux[addr] = valA(bestN1);
          mem.main[addr] = valM(bestN2);
          bestApply = () => {
            mem.aux[addr] = valA(bestN1);
            mem.main[addr] = valM(bestN2);
            depositWord(y, word);
          };
        } else if (mode === 4) {
          carryIn = replayCarry(y, u);
          const carry = carryIn;
          const addr = ra + u * 2;
          const cur2 = mem.main[addr + 1];
          const eff = (b1) => carry && u > 0 ? b1 | 256 : b1;
          const by1 = /* @__PURE__ */ new Map();
          for (let b1 = 0; b1 < 256; b1++) {
            const w = HGR_TO_DHGR[eff(b1) * 256 + cur2];
            if (!by1.has(w)) by1.set(w, b1);
          }
          let chosen1 = mem.main[addr];
          for (const [, b1] of by1) {
            const e = evalCand(() => {
              mem.main[addr] = b1;
              depositWord(y, word, carry);
            });
            if (process.env.CONV_DEBUG && y === 0 && u === 0) console.error("  b1", b1.toString(16), "err", e.toFixed(4));
            if (e < bestErr) {
              bestErr = e;
              chosen1 = b1;
            }
          }
          if (process.env.CONV_DEBUG && y === 0 && u === 0) console.error("  chosen1", chosen1.toString(16), "bestErr", bestErr.toFixed(4));
          const by2 = /* @__PURE__ */ new Map();
          for (let b2 = 0; b2 < 256; b2++) {
            const w = HGR_TO_DHGR[eff(chosen1) * 256 + b2];
            if (!by2.has(w)) by2.set(w, b2);
          }
          let bestB2 = cur2;
          let e2 = Infinity;
          for (const [, b2] of by2) {
            const e = evalCand(() => {
              mem.main[addr] = chosen1;
              mem.main[addr + 1] = b2;
              depositWord(y, word, carry);
            });
            if (e < e2) {
              e2 = e;
              bestB2 = b2;
            }
          }
          if (process.env.CONV_DEBUG && y === 0 && u === 0) console.error("  chosen2", bestB2.toString(16), "e2", e2.toFixed(4));
          bestApply = () => {
            mem.main[addr] = chosen1;
            mem.main[addr + 1] = bestB2;
            depositWord(y, word, carry);
          };
        } else {
          const slot = u & 3;
          const s = u >> 2;
          const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
          const addr = ra + s * 2 + (slot >= 2 ? 1 : 0);
          if (u + 1 < unitCount && estRep) {
            const rn = u + 1 & 3;
            const rBank = rn === 0 || rn === 2 ? mem.aux : mem.main;
            rBank[ra + (u + 1 >> 2) * 2 + (rn >= 2 ? 1 : 0)] = estRep[u + 1];
          }
          for (const r of slotCands ? slotCands[slot] : reps) {
            for (const hi of hiBitGating ? [128] : [0]) {
              const e = evalCand(() => {
                bank[addr] = r | hi;
                depositWord(y, word);
              });
              if (e < bestErr) {
                bestErr = e;
                bestApply = () => {
                  bank[addr] = r | hi;
                  depositWord(y, word);
                };
              }
            }
          }
        }
        if (bestApply) {
          bestApply();
          bestApply = null;
          if (diffuse && rowExactGate[by] === 0) {
            const AL = mode === 5 || mode === 6 ? 0.35 : 1;
            const TO = mode === 5 || mode === 6 ? 3 : 0;
            emitRange(word, colIn, colIn + cols);
            for (let x = x0; x < x1; x++) {
              const pl = labOf(row[x]);
              const i2 = x * 3;
              const te = TO > 0 ? Math.min(x + TO, BUFFER_WIDTH - 1) * 3 : i2;
              diffuse(
                errCur,
                errNext,
                errNN,
                x,
                (baseLab[i2] + errCur[te] - pl[0]) * AL,
                (baseLab[i2 + 1] + errCur[te + 1] - pl[1]) * AL,
                (baseLab[i2 + 2] + errCur[te + 2] - pl[2]) * AL
              );
            }
          }
        }
      }
      if ((mode === 5 || mode === 6) && repsSolid.length > 0) {
        depositLine(y);
        emitRow();
        let bestErr2 = score(0, BUFFER_WIDTH);
        const decidedErr = bestErr2;
        let bestW = -1;
        const tiled = [];
        for (const r of repsSolid) {
          let t = 0;
          for (let g = 0; g < 4; g++) t |= r << g * 7;
          tiled.push(t);
        }
        if (dhgrSol) {
          for (const f of dhgrSol.values()) {
            tiled.push((f[0] | f[1] << 7 | f[2] << 14 | f[3] << 21) & 268435455);
          }
        }
        for (const w of tiled) {
          for (let s = 0; s < 20; s++) st.words[s] = w;
          emitRow();
          const e = score(0, BUFFER_WIDTH);
          if (e < bestErr2) {
            bestErr2 = e;
            bestW = w;
          }
        }
        if (bestW >= 0 && bestErr2 < decidedErr * 0.75) {
          const hi = hiBitGating ? 128 : 0;
          for (let u = 0; u < unitCount; u++) {
            const slot = u & 3;
            const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
            bank[ra + (u >> 2) * 2 + (slot >= 2 ? 1 : 0)] = bestW >> slot * 7 & 127 | hi;
          }
        }
        depositLine(y);
        emitRow();
      }
    }
    if (mode !== 7 || (by & 3) === 0) {
      errCur.set(errNext);
      errNext.set(errNN);
      errNN.fill(0);
    }
  }
  if (mode >= 2 && mode <= 6 && options.constantRegionPolicy !== false) {
    const straddleOff = mode === 2 || mode === 4 ? 2 : mode === 3 || mode === 5 || mode === 6 ? 3 : 0;
    const BW = mode === 4 ? 56 : 28;
    const BH = mode === 2 || mode === 3 ? 16 : 8;
    const TOL = 0.12;
    const TOL_TEX = 0.3;
    const uPerBlock = mode === 2 || mode === 3 ? 2 : mode === 4 ? 2 : 4;
    const pxPerUnit = mode === 2 || mode === 3 ? 14 : mode === 4 ? 28 : 7;
    const TILES = [
      { S: 4, off: 1 },
      { S: 4, off: 3 },
      { S: 8, off: 2 },
      { S: 8, off: 6 }
    ];
    const clean = (c) => {
      const w = c % 28;
      return w >= 4 && w < 20;
    };
    const lin = (v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    const invLin2 = (l) => {
      const s = l <= 31308e-7 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055;
      return s * 255 < 0 ? 0 : s * 255 > 255 ? 255 : s * 255;
    };
    const labLin = (l) => {
      const o = new Float64Array(3);
      srgbToOklab(invLin2(l[0]), invLin2(l[1]), invLin2(l[2]), o, 0);
      return [o[0], o[1], o[2]];
    };
    const candColors = [];
    const candLin = [];
    const candLab = [];
    if (mode === 2 || mode === 3) {
      const raProbe = rowAddressFor(mem, scanMode, 0);
      const savedProbe = mem.main.slice(raProbe, raProbe + 40);
      const savedProbeAux = mem.aux.slice(raProbe, raProbe + 40);
      const probeRow = new Uint8Array(40);
      for (let n = 0; n < 16; n++) {
        candColors.push(n);
        probeRow.fill(n);
        mem.main.set(probeRow, raProbe);
        mem.aux.set(probeRow, raProbe);
        depositLine(0);
        emitRow();
        const argb = row[14] >>> 0;
        candLin.push([
          lin(argb >> 16 & 255),
          lin(argb >> 8 & 255),
          lin(argb & 255)
        ]);
        candLab.push(labLin(candLin[candLin.length - 1]));
      }
      mem.main.set(savedProbe, raProbe);
      mem.aux.set(savedProbeAux, raProbe);
    } else if (mode === 4) {
      const ra0 = rowAddressFor(mem, scanMode, 0);
      const savedRow = mem.main.slice(ra0, ra0 + 40);
      for (let p = 0; p < 128; p++) {
        for (let i = 0; i < 40; i++) mem.main[ra0 + i] = p;
        depositLine(0);
        emitRow();
        let flat = true;
        const c0 = row[4];
        for (let x = 0; x < BUFFER_WIDTH; x++) {
          if (clean(x) && row[x] !== c0) {
            flat = false;
            break;
          }
        }
        if (flat) {
          candColors.push(p);
          candLin.push([lin(c0 >> 16 & 255), lin(c0 >> 8 & 255), lin(c0 & 255)]);
          candLab.push(labLin(candLin[candLin.length - 1]));
        }
      }
      mem.main.set(savedRow, ra0);
    } else {
      const pal = palette.solidPaletteARGB;
      for (let r = 0; r < 128; r++) {
        let r0 = 0, g0 = 0, b0 = 0;
        for (let ph = 0; ph < 4; ph++) {
          const a = pal[ph][r & 127];
          r0 += a >> 16 & 255;
          g0 += a >> 8 & 255;
          b0 += a & 255;
        }
        candColors.push(r);
        candLin.push([lin(r0 / 4), lin(g0 / 4), lin(b0 / 4)]);
        candLab.push(labLin(candLin[candLin.length - 1]));
      }
    }
    const blockAddrs = [];
    const collectBlock = (y0, x0) => {
      blockAddrs.length = 0;
      const u0 = x0 / pxPerUnit;
      for (let by = y0; by < y0 + BH; by++) {
        const y = by >> 1;
        const ra = rowAddressFor(mem, scanMode, y);
        for (let i = 0; i < uPerBlock; i++) {
          const u = u0 + i;
          if (mode === 2 || mode === 3) {
            blockAddrs.push([mem.main, ra + u, mem.main[ra + u]]);
            if (mode === 3) blockAddrs.push([mem.aux, ra + u, mem.aux[ra + u]]);
          } else if (mode === 4) {
            blockAddrs.push([mem.main, ra + u * 2, mem.main[ra + u * 2]]);
            blockAddrs.push([mem.main, ra + u * 2 + 1, mem.main[ra + u * 2 + 1]]);
          } else {
            const slot = u & 3;
            const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
            const addr = ra + (u >> 2) * 2 + (slot >= 2 ? 1 : 0);
            blockAddrs.push([bank, addr, bank[addr]]);
          }
        }
      }
    };
    const restoreBlock = () => {
      for (const [bank, addr, v] of blockAddrs) bank[addr] = v;
    };
    const writeBlock = (y0, x0, v1, v2, cells = [0, 3], tile, pairB) => {
      const u0 = x0 / pxPerUnit;
      for (let by = y0; by < y0 + BH; by++) {
        const y = by >> 1;
        const ra = rowAddressFor(mem, scanMode, y);
        const vPar = mode === 2 || mode === 3 ? (y & 7) < 4 ? 0 : 1 : y & 1;
        for (let i = 0; i < uPerBlock; i++) {
          const u = u0 + i;
          const a1 = pairB !== void 0 && vPar === 1 ? pairB[0] : v1;
          const a2 = pairB !== void 0 && vPar === 1 ? pairB[1] : v2;
          const v = tile !== void 0 ? ((by - u) % tile.S + tile.S) % tile.S === tile.off ? a1 : a2 : cells.includes(u & 1 | vPar << 1) ? a1 : a2;
          if (mode === 2 || mode === 3) {
            const nib = vPar === 0 ? v : v << 4;
            const keep = vPar === 0 ? 240 : 15;
            mem.main[ra + u] = mem.main[ra + u] & keep | nib;
            if (mode === 3) mem.aux[ra + u] = mem.aux[ra + u] & keep | nib;
          } else if (mode === 4) {
            const vParCell = (cells.includes(u & 1 | vPar << 1) ? a1 : a2) & 127;
            const other = (cells.includes(u & 1 | vPar << 1) ? a2 : a1) & 127;
            mem.main[ra + u * 2] = vParCell;
            mem.main[ra + u * 2 + 1] = other;
          } else {
            const slot = u & 3;
            const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
            bank[ra + (u >> 2) * 2 + (slot >= 2 ? 1 : 0)] = mode === 6 ? v | 128 : v & 127;
          }
        }
      }
    };
    const writeWordBlock = (y0, x0, f, hi, rowWords, k = 1) => {
      const u0 = x0 / pxPerUnit;
      for (let by = y0; by < y0 + BH; by++) {
        const y = by >> 1;
        const wf = rowWords !== void 0 ? rowWords[(y * k % rowWords.length + rowWords.length) % rowWords.length] : f;
        const ra = rowAddressFor(mem, scanMode, y);
        for (let i = 0; i < uPerBlock; i++) {
          const slot = u0 + i & 3;
          const bank = slot === 0 || slot === 2 ? mem.aux : mem.main;
          bank[ra + (u0 + i >> 2) * 2 + (slot >= 2 ? 1 : 0)] = wf[slot] | hi;
        }
      }
    };
    const blkLab = new Float64Array(3);
    const lumas = new Float64Array(BH * BW);
    let lastBanded = false;
    let lastPhaseErr = Infinity;
    let lastMod = 0;
    let lastMeanLuma = 0;
    let lastMeanR = 0;
    let lastMeanG = 0;
    let lastMeanB = 0;
    const lastMeanLab = new Float64Array(3);
    const measureBlock = (y0, x0, srcArgb) => {
      srgbToOklab(srcArgb >> 16 & 255, srcArgb >> 8 & 255, srcArgb & 255, blkLab, 0);
      let err = 0;
      const slin = [0, 0, 0];
      let nClean = 0;
      let lumaSum = 0;
      for (let r = 0; r < BH; r++) {
        depositLine(y0 + r >> 1);
        emitRow();
        for (let c = 0; c < BW; c++) {
          const x = x0 + c;
          const pl = labOf(row[x + straddleOff]);
          const dl = blkLab[0] - pl[0], da = blkLab[1] - pl[1], db = blkLab[2] - pl[2];
          err += Math.sqrt(dl * dl + da * da + db * db);
          if (clean(c)) {
            const a = row[x + straddleOff];
            slin[0] += lin(a >> 16 & 255);
            slin[1] += lin(a >> 8 & 255);
            slin[2] += lin(a & 255);
            lumas[r * BW + c] = (a >> 16 & 255) * 77 + (a >> 8 & 255) * 150 + (a & 255) * 29 >> 8;
            lastMeanR += a >> 16 & 255;
            lastMeanG += a >> 8 & 255;
            lastMeanB += a & 255;
            nClean++;
            lumaSum += lumas[r * BW + c];
          }
        }
      }
      err /= BH * BW;
      const phaseLab = new Float64Array(3);
      srgbToOklab(
        invLin2(slin[0] / nClean),
        invLin2(slin[1] / nClean),
        invLin2(slin[2] / nClean),
        phaseLab,
        0
      );
      lastMeanLab.set(phaseLab);
      lastMeanLuma = nClean > 0 ? lumaSum / nClean : 0;
      if (nClean > 0) {
        lastMeanR /= nClean;
        lastMeanG /= nClean;
        lastMeanB /= nClean;
      } else {
        lastMeanR = 0;
        lastMeanG = 0;
        lastMeanB = 0;
      }
      lastPhaseErr = Math.sqrt(
        (phaseLab[0] - blkLab[0]) ** 2 + (phaseLab[1] - blkLab[1]) ** 2 + (phaseLab[2] - blkLab[2]) ** 2
      );
      let banded = false;
      let worst = 0;
      for (const P of [2, 4, 7, 8, 14, 28, 56]) {
        if (P > BW) continue;
        const phaseAmp = (r0, r1) => {
          const sum = new Float64Array(P);
          const cnt = new Float64Array(P);
          for (let r = r0; r < r1; r++) {
            for (let c = 0; c < BW; c++) {
              if (!clean(c)) continue;
              const f = c % P;
              sum[f] += lumas[r * BW + c];
              cnt[f]++;
            }
          }
          let mn = Infinity;
          let mx = -Infinity;
          for (let f = 0; f < P; f++) {
            const m = sum[f] / cnt[f];
            if (m < mn) mn = m;
            if (m > mx) mx = m;
          }
          return mx - mn;
        };
        const af = phaseAmp(0, BH);
        if (af > worst) worst = af;
        if (af <= 6) continue;
        const h = BH >> 1;
        if (phaseAmp(0, h) > 3 && phaseAmp(h, BH) > 3) {
          banded = true;
          break;
        }
      }
      lastMod = worst;
      lastBanded = banded;
      return err;
    };
    let isotropicCount = 0;
    let fallbackCount = 0;
    let bandedCount = 0;
    let bestDE = Infinity;
    let bestMod = Infinity;
    const isoSpecs = /* @__PURE__ */ new Set();
    const pairCache = /* @__PURE__ */ new Map();
    const chipWinners = /* @__PURE__ */ new Map();
    const chipRows = new Int32Array(BH * BW);
    const chip = [0, 0, 0];
    const chipWinner = [];
    const chipSelect = (y0, x0, src0) => {
      chip[0] = src0 >> 16 & 255;
      chip[1] = src0 >> 8 & 255;
      chip[2] = src0 & 255;
      const srcLabC = new Float64Array(3);
      srgbToOklab(chip[0], chip[1], chip[2], srcLabC, 0);
      const srcLinC = [lin(chip[0]), lin(chip[1]), lin(chip[2])];
      const renderChip = () => {
        for (let r = 0; r < BH; r++) {
          depositLine(y0 + r >> 1);
          emitRow();
          chipRows.set(row.subarray(x0 + straddleOff, x0 + straddleOff + BW), r * BW);
        }
        if (process.env.CONV_DEBUG && src0 === 16744448) {
          for (let r = 0; r < BH; r++) {
            const o = r * BW;
            const cols = [];
            for (let c = 0; c < BW; c++) cols.push((chipRows[o + c] >>> 0).toString(16).padStart(8, "0"));
            console.error("    row", r, cols.join(" "));
          }
        }
        return blurTiledDistance(chipRows, BW, BH, chip);
      };
      const phaseBand = () => {
        let sx = 0, sy = 0, n = 0;
        const hues = [];
        const tmp = new Float64Array(3);
        for (let x = 0; x < BW; x++) {
          let ar = 0, ag = 0, ab = 0;
          for (let r = 0; r < BH; r++) {
            const c = chipRows[r * BW + x];
            ar += c >> 16 & 255;
            ag += c >> 8 & 255;
            ab += c & 255;
          }
          srgbToOklab(ar / BH, ag / BH, ab / BH, tmp, 0);
          if (Math.hypot(tmp[1], tmp[2]) <= 0.05) continue;
          const h = hsvHuePerceptual(ar / BH, ag / BH, ab / BH) * Math.PI / 180;
          hues.push(h);
          sx += Math.cos(h);
          sy += Math.sin(h);
          n++;
        }
        if (n === 0) return 0;
        const R = Math.hypot(sx, sy) / n;
        const spread = Math.sqrt(Math.max(0, -2 * Math.log(Math.min(1, R))));
        let dom = Math.atan2(sy, sx);
        if (dom < 0) dom += 2 * Math.PI;
        let comp = 0;
        for (const h of hues) {
          let dh = Math.abs(h - dom - Math.PI);
          if (dh > Math.PI) dh = 2 * Math.PI - dh;
          if (dh <= 25 * Math.PI / 180) comp++;
        }
        const cf = comp / n;
        if (spread > 0.9 || cf > 0.3) return 10 + spread;
        return spread / 2 + cf;
      };
      const eps = 0.01;
      const candidates = [];
      const computeSpike = () => {
        const des = [];
        const tmp = new Float64Array(3);
        for (let x = 0; x < BW; x++) {
          let ar = 0, ag = 0, ab = 0;
          for (let r = 0; r < BH; r++) {
            const c = chipRows[r * BW + x];
            ar += c >> 16 & 255;
            ag += c >> 8 & 255;
            ab += c & 255;
          }
          srgbToOklab(ar / BH, ag / BH, ab / BH, tmp, 0);
          const dl = tmp[0] - srcLabC[0], da = tmp[1] - srcLabC[1], db = tmp[2] - srcLabC[2];
          des.push(Math.sqrt(dl * dl + da * da + db * db));
        }
        const mean = des.reduce((a, b) => a + b, 0) / des.length;
        if (process.env.CONV_DEBUG && src0 === 16744448) {
          console.error("    spike des:", des.map((d) => d.toFixed(3)).join(" "));
          console.error("    spike max", Math.max(...des).toFixed(4), "mean", mean.toFixed(4), "spike", (Math.max(...des) - mean).toFixed(4));
        }
        return Math.max(...des) - mean;
      };
      const consider = (apply, win, desc) => {
        apply();
        const blur = renderChip();
        const spike = computeSpike();
        const score = blur + phaseBand() + 10 * spike;
        measureBlock(y0, x0, src0);
        if (process.env.CONV_DEBUG && src0 === 16744448) console.error("  consider", desc, "blur", blur.toFixed(4), "spike", spike.toFixed(4), "score", score.toFixed(4));
        candidates.push({ score, err: lastPhaseErr, mod: lastMod, spike, win, desc });
      };
      const hi = hiBitGating ? 128 : 0;
      const seenWord = /* @__PURE__ */ new Set();
      for (let p = 0; p < 128; p++) {
        const dl = candLab[p][0] - srcLabC[0];
        const da = candLab[p][1] - srcLabC[1];
        const db = candLab[p][2] - srcLabC[2];
        const pred = Math.sqrt(dl * dl + da * da + db * db);
        if (process.env.CONV_DEBUG && src0 === 16744448 && pred < 0.45) {
          console.error("  cand p", p, "pred", pred.toFixed(4), "rgb", [palette.solidPaletteARGB[0][p] >> 16 & 255, palette.solidPaletteARGB[0][p] >> 8 & 255, palette.solidPaletteARGB[0][p] & 255]);
        }
        if (dl * dl + da * da + db * db > 0.45 * 0.45) continue;
        const f = dhgrSol?.get(palette.solidPaletteARGB[0][p] >>> 0);
        if (process.env.CONV_DEBUG && src0 === 16744448) {
          console.error("  p", p, "f", f ? f.map((x) => x.toString(16).padStart(2, "0")).join("") : "NONE");
        }
        if (f && !seenWord.has(f[0])) {
          seenWord.add(f[0]);
          consider(
            () => writeWordBlock(y0, x0, f, hi),
            { kind: "word", f },
            `word:${f.map((x) => x.toString(16)).join("")}`
          );
        }
        consider(
          () => writeBlock(y0, x0, p, p),
          { kind: "block", v1: p, v2: p, cells: [0, 3] },
          `flat:${p.toString(16)}`
        );
      }
      {
        const wb = [];
        const tmp = new Float64Array(3);
        for (let ph = 0; ph < 4; ph++) {
          let bb = 0;
          let bd = Infinity;
          for (let r = 0; r < 128; r++) {
            const a = palette.solidPaletteARGB[ph][r] >>> 0;
            srgbToOklab(a >> 16 & 255, a >> 8 & 255, a & 255, tmp, 0);
            const dl = tmp[0] - srcLabC[0];
            const da = tmp[1] - srcLabC[1];
            const db = tmp[2] - srcLabC[2];
            const d = dl * dl + da * da + db * db;
            if (d < bd) {
              bd = d;
              bb = r;
            }
          }
          wb.push(bb & 127);
        }
        consider(
          () => writeWordBlock(y0, x0, wb, hi),
          { kind: "word", f: wb },
          `phase:${wb.map((x) => x.toString(16)).join("")}`
        );
      }
      {
        const chipHue = hsvHuePerceptual(chip[0], chip[1], chip[2]);
        if (chipHue >= 0) {
          const pal = palette.solidPaletteARGB;
          const coneCol = [[], [], [], []].map(() => /* @__PURE__ */ new Set());
          const darkCol = [[], [], [], []].map(() => /* @__PURE__ */ new Set());
          const cone = [[], [], [], []];
          const dark = [[], [], [], []];
          const tmp = new Float64Array(3);
          for (let ph = 0; ph < 4; ph++) {
            for (let r = 0; r < 128; r++) {
              const a = pal[ph][r] >>> 0;
              const cr = a >> 16 & 255, cg = a >> 8 & 255, cb = a & 255;
              const h = hsvHuePerceptual(cr, cg, cb);
              if (h >= 0) {
                let dh = Math.abs(h - chipHue);
                if (dh > 180) dh = 360 - dh;
                if (dh <= 35) {
                  cone[ph].push(r);
                  coneCol[ph].add(a);
                }
              }
              srgbToOklab(cr, cg, cb, tmp, 0);
              if (tmp[0] < 0.45) {
                dark[ph].push(r);
                darkCol[ph].add(a);
              }
            }
          }
          const inSet = (set, v) => set.includes(v);
          const chain = (off) => {
            const idx = [];
            const walk = (i, prev) => {
              if (i === 28) {
                const straddle = idx[22] >> 6 | idx[23] >> 6 << 1 | idx[24] >> 6 << 2;
                return (idx[0] & 7) === straddle;
              }
              const ph = i & 3;
              const set = off >= 0 && i % 7 === off ? dark[ph] : cone[ph];
              const cands = [];
              if (i === 0) {
                for (const v of set) cands.push(v);
              } else if (i >= 25) {
                cands.push(prev >> 1 | (idx[0] >> 3 >> i - 25 & 1) << 6);
              } else {
                cands.push(prev >> 1, prev >> 1 | 64);
              }
              for (const n of cands) {
                if (!inSet(set, n)) continue;
                idx.push(n);
                if (walk(i + 1, n)) return true;
                idx.pop();
              }
              return false;
            };
            return walk(0, 0) ? idx : null;
          };
          const wordOf = (idx) => {
            const bit = (k) => k < 4 ? idx[0] >> 3 + k & 1 : idx[k - 3] >> 6 & 1;
            const f = [];
            for (let s = 0; s < 4; s++) {
              let v = 0;
              for (let k = 0; k < 7; k++) v |= bit(s * 7 + k) << k;
              f.push(v);
            }
            return f;
          };
          const verified = (f, off) => {
            const word = (f[0] | f[1] << 7 | f[2] << 14 | f[3] << 21) & 268435455;
            const add = word & 7;
            const straddle = word >> 25 & 7;
            for (const ctx2 of [0, straddle]) {
              for (let i = 0; i < 28; i++) {
                const a = pal[i & 3][dhgrSimWindow(i, f, ctx2, add)] >>> 0;
                const ph = i & 3;
                const set = off >= 0 && i % 7 === off ? darkCol[ph] : coneCol[ph];
                if (!set.has(a)) return false;
              }
            }
            return true;
          };
          const coneIdx = chain(-1);
          if (coneIdx) {
            const f = wordOf(coneIdx);
            if (verified(f, -1)) {
              consider(
                () => writeWordBlock(y0, x0, f, hi),
                { kind: "word", f },
                `cone:${f.map((x) => x.toString(16)).join("")}`
              );
            }
            for (const k of [1, 2, 3]) {
              const rows = [];
              for (let off = 0; off < 7; off++) {
                const idx = chain(off);
                const wf = idx ? wordOf(idx) : f;
                rows.push(verified(wf, off >= 0 ? off : -1) ? wf : f);
              }
              consider(
                () => writeWordBlock(y0, x0, rows[0], hi, rows, k),
                { kind: "rowWords", rows, k },
                `cone-dash${k}`
              );
            }
          }
        }
      }
      const predC = new Float64Array(3);
      const scored = [];
      for (let i = 0; i < candColors.length; i++) {
        let bestJ = -1;
        let bestD = Infinity;
        for (let j = 0; j < candColors.length; j++) {
          if (j === i) continue;
          const dr = (candLin[i][0] + candLin[j][0]) / 2 - srcLinC[0];
          const dg = (candLin[i][1] + candLin[j][1]) / 2 - srcLinC[1];
          const db = (candLin[i][2] + candLin[j][2]) / 2 - srcLinC[2];
          const dd = dr * dr + dg * dg + db * db;
          if (dd < bestD) {
            bestD = dd;
            bestJ = j;
          }
        }
        if (bestJ >= 0) scored.push([i, bestJ, bestD]);
      }
      scored.sort((a, b) => a[2] - b[2]);
      for (const [i, j] of scored.slice(0, 6)) {
        const v1 = candColors[i];
        const v2 = candColors[j];
        consider(
          () => writeBlock(y0, x0, v1, v2),
          { kind: "block", v1, v2, cells: [0, 3] },
          `${v1.toString(16)}+${v2.toString(16)}`
        );
        for (let off = 0; off < 8; off++) {
          const t = { S: 8, off };
          consider(
            () => writeBlock(y0, x0, v1, v2, [0, 3], t),
            { kind: "block", v1, v2, cells: [0, 3], tile: t },
            `${v1.toString(16)}+${v2.toString(16)}:8:${off}`
          );
        }
        for (let off = 0; off < 4; off++) {
          const t = { S: 4, off };
          consider(
            () => writeBlock(y0, x0, v1, v2, [0, 3], t),
            { kind: "block", v1, v2, cells: [0, 3], tile: t },
            `${v1.toString(16)}+${v2.toString(16)}:4:${off}`
          );
        }
      }
      for (const [i, j] of scored.slice(0, 2)) {
        let bk = -1;
        let bd = Infinity;
        for (let k = 0; k < candColors.length; k++) {
          if (k === i || k === j) continue;
          const ml = [
            (2 * candLin[i][0] + candLin[j][0] + candLin[k][0]) / 4,
            (2 * candLin[i][1] + candLin[j][1] + candLin[k][1]) / 4,
            (2 * candLin[i][2] + candLin[j][2] + candLin[k][2]) / 4
          ];
          srgbToOklab(invLin2(ml[0]), invLin2(ml[1]), invLin2(ml[2]), predC, 0);
          const d = (predC[0] - srcLabC[0]) ** 2 + (predC[1] - srcLabC[1]) ** 2 + (predC[2] - srcLabC[2]) ** 2;
          if (d < bd) {
            bd = d;
            bk = k;
          }
        }
        if (bk < 0) continue;
        const v1 = candColors[i];
        const v2 = candColors[j];
        consider(
          () => writeBlock(y0, x0, v1, v2, [0, 3], void 0, [v1, candColors[bk]]),
          { kind: "block", v1, v2, cells: [0, 3], pairB: [v1, candColors[bk]] },
          `parity:${v1.toString(16)}+${v2.toString(16)}+${candColors[bk].toString(16)}`
        );
      }
      const isTextured = (w) => w.kind === "rowWords" || w.kind === "block" && (w.tile !== void 0 || w.pairB !== void 0);
      if (candidates.length === 0) {
        chipWinner.length = 0;
        return;
      }
      const bestScore = Math.min(...candidates.map((c) => c.score));
      const inEps = candidates.filter((c) => c.score <= bestScore + eps);
      const srcR = src0 >> 16 & 255, srcG = src0 >> 8 & 255, srcB = src0 & 255;
      const nearWhite = srcR > 200 && srcG > 200 && srcB > 200;
      const textured = nearWhite ? [] : inEps.filter((c) => isTextured(c.win));
      const pool = textured.length > 0 ? textured : inEps;
      pool.sort(
        (a, b) => a.score - b.score || a.err - b.err || a.mod - b.mod
      );
      if (process.env.CONV_DEBUG) {
        const sorted = [...candidates].sort((a, b) => a.score - b.score);
        for (const c of sorted.slice(0, 12)) {
          console.error(`  cand ${c.desc} score=${c.score.toFixed(4)} blur=${c.err.toFixed(4)} mod=${c.mod.toFixed(2)} spike=${c.spike.toFixed(4)}`);
        }
      }
      const winner = pool[0];
      chipWinner.length = 0;
      chipWinner.push(winner.win);
      isoSpecs.add(`chip:${winner.desc}`);
    };
    for (let y0 = 0; y0 < BUFFER_HEIGHT; y0 += BH) {
      for (let x0 = 0; x0 < BUFFER_WIDTH; x0 += BW) {
        const so = (y0 * BUFFER_WIDTH + x0) * 4;
        const src0 = srcData[so] << 16 | srcData[so + 1] << 8 | srcData[so + 2];
        const srcR = src0 >> 16 & 255, srcG = src0 >> 8 & 255, srcB = src0 & 255;
        let constant = true;
        for (let r = 0; r < BH && constant; r++) {
          for (let c = 0; c < BW; c++) {
            const o = ((y0 + r) * BUFFER_WIDTH + x0 + c) * 4;
            if (Math.abs(srcData[o] - srcR) > CONST_TOL || Math.abs(srcData[o + 1] - srcG) > CONST_TOL || Math.abs(srcData[o + 2] - srcB) > CONST_TOL) {
              constant = false;
              break;
            }
          }
        }
        if (constant) {
          const halfW = Math.floor(BW / 2), halfH = Math.floor(BH / 2);
          let lR = 0, lG = 0, lB = 0, rR = 0, rG = 0, rB = 0;
          let tR = 0, tG = 0, tB = 0, bR = 0, bG = 0, bB = 0;
          for (let r = 0; r < BH; r++) {
            for (let c = 0; c < BW; c++) {
              const o = ((y0 + r) * BUFFER_WIDTH + x0 + c) * 4;
              if (c < halfW) {
                lR += srcData[o];
                lG += srcData[o + 1];
                lB += srcData[o + 2];
              } else {
                rR += srcData[o];
                rG += srcData[o + 1];
                rB += srcData[o + 2];
              }
              if (r < halfH) {
                tR += srcData[o];
                tG += srcData[o + 1];
                tB += srcData[o + 2];
              } else {
                bR += srcData[o];
                bG += srcData[o + 1];
                bB += srcData[o + 2];
              }
            }
          }
          const lRm = lR / (halfW * BH), lGm = lG / (halfW * BH), lBm = lB / (halfW * BH);
          const rRm = rR / ((BW - halfW) * BH), rGm = rG / ((BW - halfW) * BH), rBm = rB / ((BW - halfW) * BH);
          const tRm = tR / (halfH * BW), tGm = tG / (halfH * BW), tBm = tB / (halfH * BW);
          const bRm = bR / ((BH - halfH) * BW), bGm = bG / ((BH - halfH) * BW), bBm = bB / ((BH - halfH) * BW);
          const dLR = Math.max(Math.abs(lRm - rRm), Math.abs(lGm - rGm), Math.abs(lBm - rBm));
          const dTB = Math.max(Math.abs(tRm - bRm), Math.abs(tGm - bGm), Math.abs(tBm - bBm));
          if (dLR > 4 || dTB > 4) constant = false;
        }
        if (!constant) continue;
        collectBlock(y0, x0);
        const decErr = measureBlock(y0, x0, src0);
        let sumR = 0, sumG = 0, sumB = 0;
        const blockPixels = BH * BW;
        for (let r = 0; r < BH; r++) {
          for (let c = 0; c < BW; c++) {
            const o = ((y0 + r) * BUFFER_WIDTH + x0 + c) * 4;
            sumR += srcData[o];
            sumG += srcData[o + 1];
            sumB += srcData[o + 2];
          }
        }
        const q = (v) => Math.min(255, Math.round(v / CONST_TOL) * CONST_TOL);
        const mean0 = (q(sumR / blockPixels) << 16 | q(sumG / blockPixels) << 8 | q(sumB / blockPixels)) >>> 0;
        if (mode === 5 || mode === 6) {
          let cw = chipWinners.get(mean0);
          if (!cw) {
            chipSelect(y0, x0, mean0);
            cw = chipWinner[0];
            chipWinners.set(mean0, cw);
          }
          if (cw.kind === "word") writeWordBlock(y0, x0, cw.f, hiBitGating ? 128 : 0);
          else if (cw.kind === "rowWords") writeWordBlock(y0, x0, cw.rows[0], hiBitGating ? 128 : 0, cw.rows, cw.k);
          else writeBlock(y0, x0, cw.v1, cw.v2, cw.cells, cw.tile, cw.pairB);
          continue;
        }
        const srcLab = new Float64Array(3);
        srgbToOklab(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255, srcLab, 0);
        const huePer = hsvHuePerceptual;
        const srcHuePer = huePer(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255);
        const perHueDist = (r, g, b) => {
          const h = huePer(r, g, b);
          if (h < 0 || srcHuePer < 0) return 180;
          let dh = Math.abs(h - srcHuePer);
          if (dh > 180) dh = 360 - dh;
          return dh;
        };
        const searchedDh = perHueDist(lastMeanR, lastMeanG, lastMeanB);
        const srcLuma = (src0 >> 16 & 255) * 77 + (src0 >> 8 & 255) * 150 + (src0 & 255) * 29 >> 8;
        if (decErr <= 0.35 && !lastBanded) {
          const achromatic = lastMeanLab[1] * lastMeanLab[1] + lastMeanLab[2] * lastMeanLab[2] < 1e-8 || srcLab[1] * srcLab[1] + srcLab[2] * srcLab[2] < 1e-8;
          let dh = Math.abs(
            Math.atan2(lastMeanLab[2], lastMeanLab[1]) - Math.atan2(srcLab[2], srcLab[1])
          );
          if (dh > Math.PI) dh = 2 * Math.PI - dh;
          if (achromatic || dh <= 30 * Math.PI / 180) {
            restoreBlock();
            continue;
          }
        }
        const srcLin = [lin(src0 >> 16 & 255), lin(src0 >> 8 & 255), lin(src0 & 255)];
        const srcSat = Math.max(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255) - Math.min(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255);
        const predLab = new Float64Array(3);
        const pairKey = (src0 >> 19 & 31) << 10 | (src0 >> 11 & 31) << 5 | src0 >> 3 & 31;
        let pairs = pairCache.get(pairKey);
        if (!pairs) {
          pairs = [];
          for (let i = 0; i < candColors.length; i++) {
            let bestJ = -1;
            let bestD = Infinity;
            for (let j = 0; j < candColors.length; j++) {
              if (j === i) continue;
              const dr = (candLin[i][0] + candLin[j][0]) / 2 - srcLin[0];
              const dg = (candLin[i][1] + candLin[j][1]) / 2 - srcLin[1];
              const db = (candLin[i][2] + candLin[j][2]) / 2 - srcLin[2];
              const dd = dr * dr + dg * dg + db * db;
              if (dd < bestD) {
                bestD = dd;
                bestJ = j;
              }
            }
            if (bestJ < 0) continue;
            srgbToOklab(
              invLin2((candLin[i][0] + candLin[bestJ][0]) / 2),
              invLin2((candLin[i][1] + candLin[bestJ][1]) / 2),
              invLin2((candLin[i][2] + candLin[bestJ][2]) / 2),
              predLab,
              0
            );
            const dl = predLab[0] - srcLab[0];
            const da = predLab[1] - srcLab[1];
            const db2 = predLab[2] - srcLab[2];
            pairs.push([i, bestJ, Math.sqrt(dl * dl + da * da + db2 * db2)]);
          }
          pairs.sort((a, b) => a[2] - b[2]);
          pairCache.set(pairKey, pairs);
        }
        let bestErr = Infinity;
        let bestV1 = -1, bestV2 = -1;
        let bestTile;
        let bestFlat = false;
        let blockBestDE = Infinity;
        let blockBestMod = Infinity;
        let fbMod = Infinity;
        let fbV1 = -1, fbV2 = -1;
        let fbTile;
        let fbFlat = false;
        let fbDE = Infinity;
        const tmpLab = new Float64Array(3);
        const hueFails = (a, b, bl, sat) => {
          if (sat <= 60) return false;
          srgbToOklab(
            invLin2((a[0] + b[0]) / 2),
            invLin2((a[1] + b[1]) / 2),
            invLin2((a[2] + b[2]) / 2),
            tmpLab,
            0
          );
          if (tmpLab[1] * tmpLab[1] + tmpLab[2] * tmpLab[2] < 1e-8) return true;
          let dh = Math.abs(Math.atan2(tmpLab[2], tmpLab[1]) - Math.atan2(bl[2], bl[1]));
          if (dh > Math.PI) dh = 2 * Math.PI - dh;
          return dh > 30 * Math.PI / 180;
        };
        const consider = (v1, v2, tile, flat) => {
          if (lastBanded) return;
          {
            const ci = candColors.indexOf(v1);
            const cj = flat ? ci : candColors.indexOf(v2);
            if (ci >= 0 && cj >= 0 && srcSat > 60) {
              const n = flat ? 1 : 2;
              srgbToOklab(
                invLin2((candLin[ci][0] + (flat ? 0 : candLin[cj][0])) / n),
                invLin2((candLin[ci][1] + (flat ? 0 : candLin[cj][1])) / n),
                invLin2((candLin[ci][2] + (flat ? 0 : candLin[cj][2])) / n),
                tmpLab,
                0
              );
              if (tmpLab[1] * tmpLab[1] + tmpLab[2] * tmpLab[2] < 1e-8) return;
              let dh = Math.abs(Math.atan2(tmpLab[2], tmpLab[1]) - Math.atan2(srcLab[2], srcLab[1]));
              if (dh > Math.PI) dh = 2 * Math.PI - dh;
              if (dh > 30 * Math.PI / 180) return;
            }
          }
          if (lastMod < fbMod - 1 || lastMod <= fbMod + 1 && lastPhaseErr < fbDE) {
            fbMod = lastMod;
            fbDE = lastPhaseErr;
            fbV1 = v1;
            fbV2 = v2;
            fbTile = tile;
            fbFlat = flat;
          }
        };
        let bestWord = null;
        let bwDh = Infinity;
        if (dhgrSol) {
          const srcL = new Float64Array(3);
          srgbToOklab(src0 >> 16 & 255, src0 >> 8 & 255, src0 & 255, srcL, 0);
          let bi = -1, bd = Infinity;
          for (let p = 0; p < 128; p++) {
            const a = palette.solidPaletteARGB[0][p] >>> 0;
            const al = labOf(a);
            const dl = al[0] - srcL[0], da = al[1] - srcL[1], db = al[2] - srcL[2];
            const d = dl * dl + da * da + db * db;
            if (d < bd) {
              bd = d;
              bi = a;
            }
          }
          const f = bi >= 0 ? dhgrSol.get(bi) : void 0;
          if (f) {
            writeWordBlock(y0, x0, f, hiBitGating ? 128 : 0);
            measureBlock(y0, x0, src0);
            blockBestDE = Math.min(blockBestDE, lastPhaseErr);
            if (lastPhaseErr <= TOL) blockBestMod = Math.min(blockBestMod, lastMod);
            if (!lastBanded && lastPhaseErr <= TOL) {
              bestWord = f;
              bwDh = perHueDist(lastMeanR, lastMeanG, lastMeanB);
            }
          }
        }
        for (let i = 0; i < candColors.length; i++) {
          const cl = candLab[i];
          const pdl = cl[0] - srcLab[0], pda = cl[1] - srcLab[1], pdb = cl[2] - srcLab[2];
          if (pdl * pdl + pda * pda + pdb * pdb > 0.15 * 0.15) continue;
          writeBlock(y0, x0, candColors[i], candColors[i], void 0, { S: 1, off: 0 });
          const e = measureBlock(y0, x0, src0);
          blockBestDE = Math.min(blockBestDE, lastPhaseErr);
          if (lastPhaseErr <= TOL) blockBestMod = Math.min(blockBestMod, lastMod);
          consider(candColors[i], candColors[i], void 0, true);
          if (bestWord || lastBanded || lastPhaseErr > TOL) continue;
          if (e < bestErr) {
            bestErr = e;
            bestV1 = candColors[i];
            bestV2 = candColors[i];
            bestFlat = true;
            bestTile = void 0;
          }
          if (bestFlat && bestErr <= 0.06) break;
        }
        if (bestFlat && bestErr <= decErr + 0.02) continue;
        for (const [i, j] of pairs.slice(0, 3)) {
          writeBlock(y0, x0, candColors[i], candColors[j]);
          const e = measureBlock(y0, x0, src0);
          blockBestDE = Math.min(blockBestDE, lastPhaseErr);
          if (lastPhaseErr <= TOL) blockBestMod = Math.min(blockBestMod, lastMod);
          consider(candColors[i], candColors[j], void 0, false);
          if (lastBanded || lastPhaseErr > TOL) continue;
          if (hueFails(candLin[i], candLin[j], srcLab, srcSat)) continue;
          if (e < bestErr) {
            bestErr = e;
            bestV1 = candColors[i];
            bestV2 = candColors[j];
          }
        }
        if (bestV1 < 0) {
          for (const [i, j] of pairs.slice(0, 3)) {
            for (const tile of TILES) {
              writeBlock(y0, x0, candColors[i], candColors[j], void 0, tile);
              const e = measureBlock(y0, x0, src0);
              blockBestDE = Math.min(blockBestDE, lastPhaseErr);
              if (lastPhaseErr <= TOL) blockBestMod = Math.min(blockBestMod, lastMod);
              consider(candColors[i], candColors[j], tile, false);
              if (lastBanded || lastPhaseErr > TOL) continue;
              if (hueFails(candLin[i], candLin[j], srcLab, srcSat)) continue;
              if (e < bestErr) {
                bestErr = e;
                bestV1 = candColors[i];
                bestV2 = candColors[j];
                bestTile = tile;
              }
            }
          }
        }
        let texA = null;
        let texBk = -1;
        if (bestV1 < 0 && fbV1 < 0 && pairs.length > 0) {
          const [ti, tj] = pairs[0];
          let bk = -1, bd = Infinity;
          for (let k = 0; k < candColors.length; k++) {
            if (k === ti || k === tj) continue;
            const ml = [
              (2 * candLin[ti][0] + candLin[tj][0] + candLin[k][0]) / 4,
              (2 * candLin[ti][1] + candLin[tj][1] + candLin[k][1]) / 4,
              (2 * candLin[ti][2] + candLin[tj][2] + candLin[k][2]) / 4
            ];
            srgbToOklab(invLin2(ml[0]), invLin2(ml[1]), invLin2(ml[2]), predLab, 0);
            const dl = predLab[0] - srcLab[0];
            const da = predLab[1] - srcLab[1];
            const db2 = predLab[2] - srcLab[2];
            const d = Math.sqrt(dl * dl + da * da + db2 * db2);
            if (d < bd) {
              bd = d;
              bk = k;
            }
          }
          if (bk >= 0) {
            writeBlock(
              y0,
              x0,
              candColors[ti],
              candColors[tj],
              void 0,
              void 0,
              [candColors[ti], candColors[bk]]
            );
            const e = measureBlock(y0, x0, src0);
            blockBestDE = Math.min(blockBestDE, lastPhaseErr);
            let hueOk = srcSat <= 60;
            if (!hueOk) {
              const ml = [
                (2 * candLin[ti][0] + candLin[tj][0] + candLin[bk][0]) / 4,
                (2 * candLin[ti][1] + candLin[tj][1] + candLin[bk][1]) / 4,
                (2 * candLin[ti][2] + candLin[tj][2] + candLin[bk][2]) / 4
              ];
              srgbToOklab(invLin2(ml[0]), invLin2(ml[1]), invLin2(ml[2]), predLab, 0);
              const achro = predLab[1] * predLab[1] + predLab[2] * predLab[2] < 1e-8;
              let dh = achro ? Math.PI : Math.abs(Math.atan2(predLab[2], predLab[1]) - Math.atan2(srcLab[2], srcLab[1]));
              if (dh > Math.PI) dh = 2 * Math.PI - dh;
              hueOk = dh <= 30 * Math.PI / 180;
            }
            if (!lastBanded && lastMod <= 6 && hueOk && lastPhaseErr <= TOL_TEX) {
              texA = [ti, tj];
              texBk = bk;
            }
          }
        }
        let hueI = -1;
        let hueJ = -1;
        let hueBk = -1;
        let hueTile;
        let hueDh = Infinity;
        let hueE = Infinity;
        let hueLuma = Infinity;
        let hueWord;
        if (srcSat > 60 && searchedDh > 30) {
          const considerHue = (i, j, tile, bk, word) => {
            if (word) writeWordBlock(y0, x0, word, hiBitGating ? 128 : 0);
            else writeBlock(
              y0,
              x0,
              candColors[i],
              candColors[j],
              void 0,
              tile,
              bk >= 0 ? [candColors[i], candColors[bk]] : void 0
            );
            measureBlock(y0, x0, src0);
            const hp = huePer(lastMeanR, lastMeanG, lastMeanB);
            const skip = lastBanded || lastMod > 6 || lastPhaseErr > 0.4 || hp < 0;
            if (skip) return;
            const dh = perHueDist(lastMeanR, lastMeanG, lastMeanB);
            const luma = Math.abs(lastMeanLuma - srcLuma);
            const better = dh < hueDh - 1e-9 || Math.abs(dh - hueDh) <= 1e-9 && hueE > lastPhaseErr || Math.abs(dh - hueDh) <= 1e-9 && Math.abs(hueE - lastPhaseErr) <= 1e-9 && hueLuma > luma;
            if (better) {
              hueI = i;
              hueJ = j;
              hueBk = bk;
              hueTile = tile;
              hueWord = word;
              hueDh = dh;
              hueE = lastPhaseErr;
              hueLuma = luma;
            }
          };
          const uni = [];
          for (let i = 0; i < candColors.length; i++) {
            let r = 0, g = 0, b = 0;
            for (let ph = 0; ph < 4; ph++) {
              const a = palette.solidPaletteARGB[ph][i];
              r += a >> 16 & 255;
              g += a >> 8 & 255;
              b += a & 255;
            }
            uni.push([i, perHueDist(r / 4, g / 4, b / 4)]);
          }
          uni.sort((a, b) => a[1] - b[1]);
          for (const [i] of uni.slice(0, 8)) {
            if (dhgrSol) {
              considerHue(i, i, void 0, -1, new Array(8).fill(candColors[i]));
            } else {
              considerHue(i, i, { S: 1, off: 0 }, -1);
            }
          }
          if (!dhgrSol) {
            for (const [i, j] of pairs.slice(0, 3)) {
              considerHue(i, j, void 0, -1);
              for (const tile of TILES) considerHue(i, j, tile, -1);
            }
            for (const [i, j] of pairs.slice(0, 3)) {
              const bks = [];
              for (let k = 0; k < candColors.length; k++) {
                if (k === i || k === j) continue;
                const ml = [
                  (2 * candLin[i][0] + candLin[j][0] + candLin[k][0]) / 4,
                  (2 * candLin[i][1] + candLin[j][1] + candLin[k][1]) / 4,
                  (2 * candLin[i][2] + candLin[j][2] + candLin[k][2]) / 4
                ];
                srgbToOklab(invLin2(ml[0]), invLin2(ml[1]), invLin2(ml[2]), predLab, 0);
                const dl = predLab[0] - srcLab[0], da = predLab[1] - srcLab[1], db = predLab[2] - srcLab[2];
                bks.push([k, Math.sqrt(dl * dl + da * da + db * db)]);
              }
              bks.sort((a, b) => a[1] - b[1]);
              for (const [k] of bks.slice(0, 6)) considerHue(i, j, void 0, k);
            }
          }
        }
        const hueOptAdopt = hueI >= 0 && (hueDh <= 30 || hueDh < searchedDh && hueE <= 0.4);
        if (blockBestDE < bestDE) bestDE = blockBestDE;
        if (blockBestMod < bestMod) bestMod = blockBestMod;
        if (bestWord && (bwDh <= 30 || !hueOptAdopt)) {
          writeWordBlock(y0, x0, bestWord, hiBitGating ? 128 : 0);
          isoSpecs.add(`word:${bestWord.map((x) => x.toString(16)).join("")}`);
          isotropicCount++;
        } else if (hueOptAdopt) {
          if (hueWord) {
            writeWordBlock(y0, x0, hueWord, hiBitGating ? 128 : 0);
            isoSpecs.add(`hueoptword:${hueWord.map((x) => x.toString(16)).join("")}`);
          } else {
            writeBlock(
              y0,
              x0,
              candColors[hueI],
              candColors[hueJ],
              void 0,
              hueTile,
              hueBk >= 0 ? [candColors[hueI], candColors[hueBk]] : void 0
            );
            isoSpecs.add(`hueopt:${candColors[hueI].toString(16)}+${candColors[hueJ].toString(16)}` + (hueBk >= 0 ? `+${candColors[hueBk].toString(16)}` : "") + (hueTile ? `:${hueTile.S}:${hueTile.off}` : ""));
          }
          isotropicCount++;
        } else if (bestWord) {
          writeWordBlock(y0, x0, bestWord, hiBitGating ? 128 : 0);
          isoSpecs.add(`word:${bestWord.map((x) => x.toString(16)).join("")}`);
          isotropicCount++;
        } else if (bestV1 >= 0) {
          writeBlock(y0, x0, bestV1, bestV2, void 0, bestTile);
          isoSpecs.add(bestFlat ? `flat:${bestV1.toString(16)}` : bestTile !== void 0 ? `ordered${bestTile.S}:${bestV1.toString(16)}+${bestV2.toString(16)}` : `checker1:${bestV1.toString(16)}+${bestV2.toString(16)}`);
          isotropicCount++;
        } else if (texA) {
          writeBlock(
            y0,
            x0,
            candColors[texA[0]],
            candColors[texA[1]],
            void 0,
            void 0,
            [candColors[texA[0]], candColors[texBk]]
          );
          isoSpecs.add(`parity:${candColors[texA[0]].toString(16)}+${candColors[texA[1]].toString(16)}+${candColors[texBk].toString(16)}`);
          isotropicCount++;
        } else if (fbV1 >= 0) {
          writeBlock(y0, x0, fbV1, fbV2, void 0, fbTile);
          isoSpecs.add(`fallback:${fbFlat ? fbV1.toString(16) : `${fbV1.toString(16)}+${fbV2.toString(16)}`}`);
          fallbackCount++;
        } else {
          let huR = -1;
          let huD = Infinity;
          for (let i = 0; i < candColors.length; i++) {
            const cl = candLab[i];
            const dl = cl[0] - srcLab[0], da = cl[1] - srcLab[1], db = cl[2] - srcLab[2];
            const d = Math.sqrt(dl * dl + da * da + db * db);
            if (d > TOL_TEX || d >= huD) continue;
            const achro = cl[1] * cl[1] + cl[2] * cl[2] < 1e-8;
            let dh = achro ? Math.PI : Math.abs(Math.atan2(cl[2], cl[1]) - Math.atan2(srcLab[2], srcLab[1]));
            if (dh > Math.PI) dh = 2 * Math.PI - dh;
            if (dh > 30 * Math.PI / 180) continue;
            huD = d;
            huR = i;
          }
          if (huR >= 0 && huD < decErr) {
            writeBlock(y0, x0, candColors[huR], candColors[huR], void 0, { S: 1, off: 0 });
            isoSpecs.add(`uniform-hue:${candColors[huR].toString(16)}`);
          } else {
            restoreBlock();
          }
          bandedCount++;
        }
      }
    }
    if (options.policyOut) {
      options.policyOut.isotropic = isotropicCount;
      options.policyOut.banded = bandedCount;
      options.policyOut.fallback = fallbackCount;
      if (isoSpecs.size > 0) options.policyOut.isoSpec = Array.from(isoSpecs).join(",");
      if (bestDE < Infinity) options.policyOut.isoBestDE = bestDE;
      if (bestMod < Infinity) options.policyOut.isoBestMod = bestMod;
    }
  }
  return { main: mem.main, aux: mem.aux, switches: switchesForMode(mode) };
}
function convertErrorOf(src, img, options = {}) {
  const fb = renderFrame(memoryFromImage(img), {
    mode: options.mode,
    monitor: options.monitor ?? "ntsc",
    glyphs: options.glyphs
  });
  const data = fb.data;
  const perRow = new Array(BUFFER_HEIGHT);
  let sum = 0;
  let max = 0;
  for (let by = 0; by < BUFFER_HEIGHT; by++) {
    let rowSum = 0;
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const f = (by * BUFFER_WIDTH + x) * 4;
      let e = 0;
      for (let ch = 0; ch < 3; ch++) {
        const d = Math.abs(src.data[f + ch] - data[f + ch]);
        e += d;
        if (d > max) max = d;
      }
      rowSum += e / 3;
    }
    perRow[by] = rowSum / BUFFER_WIDTH;
    sum += rowSum;
  }
  let textMean;
  if (img.switches.textOn) {
    const tm = img.switches.col80 ? 1 : 0;
    const cols = tm === 1 ? 80 : 40;
    const cw = tm === 1 ? 7 : 14;
    const cellPx = 16 * cw;
    const tErr = resolveTextError(options.textError);
    const rendCell = new Uint8Array(cellPx);
    const srcCell = new Int32Array(cellPx);
    let tsum = 0;
    for (let r = 0; r < 24; r++) {
      for (let c = 0; c < cols; c++) {
        for (let y = 0; y < 16; y++) {
          for (let x = 0; x < cw; x++) {
            const i = ((r * 16 + y) * BUFFER_WIDTH + c * cw + x) * 4;
            rendCell[y * cw + x] = data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29 >> 8;
            srcCell[y * cw + x] = src.data[i] * 77 + src.data[i + 1] * 150 + src.data[i + 2] * 29 >> 8;
          }
        }
        tsum += textCellError(rendCell, 0, srcCell, srcCell, cw, 16, tErr);
      }
    }
    textMean = tsum / (cols * 24);
  }
  return { mean: sum / (BUFFER_WIDTH * BUFFER_HEIGHT), max, perRow, textMean };
}

// src/core/timeline.ts
var Z_PLAYBACK_FPS = 30;
function applyFrame(mem, frame) {
  if (frame.image !== void 0) {
    const image = frame.image;
    mem.main.set(image.main);
    mem.aux.set(image.aux);
    mem.switches = { ...image.switches };
    return;
  }
  if (frame.patch !== void 0) {
    for (const p of frame.patch) {
      mem.applyPatch(p.bank, p.address, p.value);
    }
  }
  if (frame.switches !== void 0) {
    mem.switches = { ...mem.switches, ...frame.switches };
  }
}
function renderTimeline(timeline, options = {}) {
  const mem = new AppleIIMemory();
  const out = [];
  for (const frame of timeline.frames) {
    applyFrame(mem, frame);
    out.push(
      renderFrame(mem, {
        ...options,
        ...frame.schedule !== void 0 ? { schedule: frame.schedule } : {},
        ...frame.charMap !== void 0 ? { charMap: frame.charMap } : {},
        ...frame.yEvents !== void 0 ? { yEvents: frame.yEvents } : {}
      })
    );
  }
  return out;
}

// src/core/optimize.ts
var OptimizeError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "OptimizeError";
  }
};
function checkCandidates(candidates) {
  const list = candidates ?? DEFAULT_CANDIDATES;
  if (list.length === 0) throw new OptimizeError("candidateModes must not be empty");
  for (const m of list) {
    if (![0, 1, 2, 3, 4, 5, 6].includes(m)) {
      throw new OptimizeError(`candidateModes entry ${m} is not a convertible scanline mode (0-6)`);
    }
  }
  return [...list];
}
var DEFAULT_CANDIDATES = [2, 4, 5, 6];
function diffTo(src, fb) {
  const perRow = new Array(BUFFER_HEIGHT);
  let sum = 0;
  let max = 0;
  for (let by = 0; by < BUFFER_HEIGHT; by++) {
    let rowSum = 0;
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      const f = (by * BUFFER_WIDTH + x) * 4;
      let e = 0;
      for (let ch = 0; ch < 3; ch++) {
        const d = Math.abs(src.data[f + ch] - fb.data[f + ch]);
        e += d;
        if (d > max) max = d;
      }
      rowSum += e / 3;
    }
    perRow[by] = rowSum / BUFFER_WIDTH;
    sum += rowSum;
  }
  return { mean: sum / (BUFFER_WIDTH * BUFFER_HEIGHT), max, perRow };
}
function colErrorByScanline(src, fb) {
  const out = new Float32Array(NATIVE_LINES * BUFFER_WIDTH);
  for (let y = 0; y < NATIVE_LINES; y++) {
    for (let x = 0; x < BUFFER_WIDTH; x++) {
      let e = 0;
      for (const dy of [0, 1]) {
        const f = ((y * 2 + dy) * BUFFER_WIDTH + x) * 4;
        for (let ch = 0; ch < 3; ch++) e += Math.abs(src.data[f + ch] - fb.data[f + ch]);
      }
      out[y * BUFFER_WIDTH + x] = e / 6;
    }
  }
  return out;
}
function optimizeX1(src, opts = {}) {
  const candidates = checkCandidates(opts.candidateModes);
  const perRow = {};
  const images = {};
  for (const m of candidates) {
    const img = convertImage(src, { mode: m, glyphs: opts.glyphs });
    images[m] = img;
    perRow[m] = convertErrorOf(src, img, { mode: m }).perRow;
  }
  const modeByScanline = [];
  for (let y = 0; y < NATIVE_LINES; y++) {
    let best = candidates[0];
    let bestErr = perRow[candidates[0]][2 * y] + perRow[candidates[0]][2 * y + 1];
    for (const m of candidates.slice(1)) {
      const e = perRow[m][2 * y] + perRow[m][2 * y + 1];
      if (e < bestErr) {
        bestErr = e;
        best = m;
      }
    }
    modeByScanline.push(best);
  }
  const mem = new AppleIIMemory();
  let writes = 0;
  for (let y = 0; y < NATIVE_LINES; y++) {
    const m = modeByScanline[y];
    const img = images[m];
    const ra = rowAddressFor(mem, m, y);
    mem.main.set(img.main.subarray(ra, ra + 40), ra);
    writes += 40;
    if (m === 1 || m === 3 || m === 5 || m === 6) {
      mem.aux.set(img.aux.subarray(ra, ra + 40), ra);
      writes += 40;
    }
  }
  const image = { main: mem.main, aux: mem.aux, switches: defaultSwitches() };
  const fb = renderFrame(memoryFromImage(image), { schedule: { kind: "x1", modeByScanline } });
  return {
    result: { kind: "x1", modeByScanline },
    image,
    error: diffTo(src, fb),
    cost: { writes }
  };
}
function optimizeX2(src, opts = {}) {
  const candidates = checkCandidates(opts.candidateModes);
  const cap = opts.maxSegmentsPerScanline ?? 10;
  if (!Number.isInteger(cap) || cap < 1 || cap > 40 / X2_MIN_WIDTH) {
    throw new OptimizeError(
      `maxSegmentsPerScanline must be an integer in 1..${40 / X2_MIN_WIDTH}, got ${cap}`
    );
  }
  const prefix = {};
  const images = {};
  for (const m of candidates) {
    const img = convertImage(src, { mode: m, glyphs: opts.glyphs });
    images[m] = img;
    const ce = colErrorByScanline(src, renderFrame(memoryFromImage(img), { mode: m }));
    const pre = [];
    for (let y = 0; y < NATIVE_LINES; y++) {
      const p = new Float64Array(BUFFER_WIDTH + 1);
      for (let x = 0; x < BUFFER_WIDTH; x++) p[x + 1] = p[x] + ce[y * BUFFER_WIDTH + x];
      pre.push(p);
    }
    prefix[m] = pre;
  }
  const span = (m, p, q) => {
    if (m === 0) return [14 * p, 14 * q];
    if (m === 1) return [7 * p, 7 * q];
    if (m === 2 || m === 3) return [14 * p, 14 * q];
    return [28 * (p >> 1), 28 * ((q - 1 >> 1) + 1)];
  };
  const segCost = (m, p, q) => {
    const [c0, c1] = span(m, p, q);
    let e = 0;
    for (let y = 0; y < NATIVE_LINES; y++) e += prefix[m][y][c1] - prefix[m][y][c0];
    return e;
  };
  const N = 40;
  const dpCost = Array.from(
    { length: cap + 1 },
    () => new Float64Array(N + 1).fill(Infinity)
  );
  const dpBack = Array.from(
    { length: cap + 1 },
    () => new Array(N + 1)
  );
  dpCost[0][0] = 0;
  for (let k2 = 0; k2 < cap; k2++) {
    for (let p = 0; p < N; p++) {
      if (dpCost[k2][p] === Infinity) continue;
      for (let q = p + X2_MIN_WIDTH; q <= N; q += 2) {
        for (const m of candidates) {
          const c = dpCost[k2][p] + segCost(m, p, q);
          if (c < dpCost[k2 + 1][q]) {
            dpCost[k2 + 1][q] = c;
            dpBack[k2 + 1][q] = { startByte: p, width: q - p, mode: m };
          }
        }
      }
    }
  }
  let bestK = -1;
  let bestC = Infinity;
  for (let k2 = 1; k2 <= cap; k2++) {
    if (dpCost[k2][N] < bestC) {
      bestC = dpCost[k2][N];
      bestK = k2;
    }
  }
  if (bestK < 0) throw new OptimizeError("X2 DP failed (unreachable)");
  const segments = [];
  let pos = N;
  let k = bestK;
  while (k > 0) {
    const seg = dpBack[k][pos];
    segments.push(seg);
    pos = seg.startByte;
    k--;
  }
  segments.reverse();
  const mem = new AppleIIMemory();
  let writes = 0;
  for (let y = 0; y < NATIVE_LINES; y++) {
    for (const seg of segments) {
      const m = seg.mode;
      const img = images[m];
      const ra = rowAddressFor(mem, m, y);
      const from = seg.startByte;
      const to = seg.startByte + seg.width;
      mem.main.set(img.main.subarray(ra + from, ra + to), ra + from);
      writes += seg.width;
      if (m === 1 || m === 3 || m === 5 || m === 6) {
        mem.aux.set(img.aux.subarray(ra + from, ra + to), ra + from);
        writes += seg.width;
      }
    }
  }
  const image = { main: mem.main, aux: mem.aux, switches: defaultSwitches() };
  const fb = renderFrame(memoryFromImage(image), { schedule: { kind: "x2", segments } });
  return {
    result: { kind: "x2", segments },
    image,
    error: diffTo(src, fb),
    cost: { writes, segments: segments.length }
  };
}
function buildCellTables(baseMode) {
  const palette = loadPaletteSource();
  const ctx = {
    mem: new AppleIIMemory(),
    glyphs: loadGlyphSource(),
    palette,
    charMap: CHAR_MAP1,
    activePalette: palette.solidPaletteARGB,
    black: palette.blackARGB,
    white: palette.whiteARGB,
    enableVideo7: true
  };
  const tables = [[], []];
  const n = baseMode === 3 ? 256 : 16;
  for (let par = 0; par < 2; par++) {
    const y = par === 0 ? 0 : 4;
    const table = [];
    for (let idx = 0; idx < n; idx++) {
      const st = newScanlineState();
      const row = new Int32Array(BUFFER_WIDTH);
      const ra = 1024;
      if (baseMode === 3) {
        const c1 = idx >> 4;
        const c2 = idx & 15;
        ctx.mem.aux[ra] = par === 0 ? c1 : c1 << 4;
        ctx.mem.main[ra] = par === 0 ? c2 : c2 << 4;
        displayDoubleLores(ctx, st, ra, 0, y);
        displayDoubleLores(ctx, st, ra, 1, y);
      } else {
        ctx.mem.main[ra] = par === 0 ? idx : idx << 4;
        displayLores(ctx, st, ra, 0, y);
        displayLores(ctx, st, ra, 1, y);
      }
      emitScanline(ctx.activePalette, ctx.black, ctx.white, st, row, true, false, void 0, 0, 1, 0, 14);
      table.push(Int32Array.from(row.slice(0, 14)));
    }
    tables[par] = table;
  }
  return tables;
}
function optimizeY(src, opts = {}) {
  const baseMode = opts.baseMode ?? 3;
  if (baseMode !== 2 && baseMode !== 3) {
    throw new OptimizeError(`optimizeY baseMode must be 2 or 3, got ${baseMode}`);
  }
  const maxEvents = opts.maxEvents ?? 384;
  if (!Number.isInteger(maxEvents) || maxEvents < 0) {
    throw new OptimizeError(`maxEvents must be a non-negative integer, got ${maxEvents}`);
  }
  const base = convertImage(src, { mode: baseMode });
  const image = {
    main: base.main.slice(),
    aux: base.aux.slice(),
    switches: { ...base.switches }
  };
  const baseFb = renderFrame(memoryFromImage(base), { mode: baseMode });
  const baseColErr = colErrorByScanline(src, baseFb);
  const baseErr = diffTo(src, baseFb);
  const tables = buildCellTables(baseMode);
  const n = baseMode === 3 ? 256 : 16;
  const aCount = baseMode === 3 ? 16 : 1;
  const page2Off = 2048;
  const rowBenefit = new Float64Array(24);
  for (let r = 0; r < 24; r++) {
    const ra2 = 1024 + r * 40 + page2Off;
    for (let c = 20; c < 40; c++) {
      const errPar = [
        new Float64Array(n),
        new Float64Array(n)
      ];
      for (let l = 0; l < 8; l++) {
        const y = r * 8 + l;
        const par = (y & 7) < 4 ? 0 : 1;
        const table = tables[par];
        const e = errPar[par];
        for (let idx = 0; idx < n; idx++) {
          const pred = table[idx];
          let sum = 0;
          for (let col = 0; col < 14; col++) {
            const f = (y * 2 * BUFFER_WIDTH + 14 * c + col) * 4;
            const f2 = f + (BUFFER_WIDTH << 2);
            for (let ch = 0; ch < 3; ch++) {
              sum += Math.abs(src.data[f + ch] - (pred[col] >> 16 - ch * 8 & 255));
              sum += Math.abs(src.data[f2 + ch] - (pred[col] >> 16 - ch * 8 & 255));
            }
          }
          e[idx] += sum;
        }
      }
      let bestA = 0;
      let bestM0 = 0;
      let bestM1 = 0;
      let bestE = Infinity;
      for (let a = 0; a < aCount; a++) {
        let e0 = Infinity;
        let e1 = Infinity;
        let m0 = 0;
        let m1 = 0;
        for (let m = 0; m < 16; m++) {
          const idx = baseMode === 3 ? a * 16 + m : m;
          if (errPar[0][idx] < e0) {
            e0 = errPar[0][idx];
            m0 = m;
          }
          if (errPar[1][idx] < e1) {
            e1 = errPar[1][idx];
            m1 = m;
          }
        }
        if (e0 + e1 < bestE) {
          bestE = e0 + e1;
          bestA = a;
          bestM0 = m0;
          bestM1 = m1;
        }
      }
      image.main[ra2 + c] = bestM1 << 4 | bestM0;
      if (baseMode === 3) image.aux[ra2 + c] = bestA << 4 | bestA;
    }
    let b = 0;
    for (let l = 0; l < 8; l++) {
      const y = r * 8 + l;
      for (let x = 280; x < BUFFER_WIDTH; x++) b += baseColErr[y * BUFFER_WIDTH + x];
    }
    rowBenefit[r] = b;
  }
  const budgetRows = Math.min(Math.floor(maxEvents / 16), 24);
  const useRow = new Uint8Array(24);
  const rowOrder = Array.from({ length: 24 }, (_, r) => r).sort(
    (a, b) => rowBenefit[b] - rowBenefit[a]
  );
  for (let i = 0; i < budgetRows; i++) useRow[rowOrder[i]] = 1;
  const events = [];
  for (let r = 0; r < 24; r++) {
    if (!useRow[r]) continue;
    for (let l = 0; l < 8; l++) {
      const y = r * 8 + l;
      events.push({ scanline: y, tick: 19, kind: "switch", payload: { key: "page2", on: true } });
      events.push({ scanline: y, tick: 63, kind: "switch", payload: { key: "page2", on: false } });
    }
  }
  const fb = renderFrame(memoryFromImage(image), { yEvents: events });
  const composed = diffTo(src, fb);
  if (events.length > 0 && composed.mean > baseErr.mean) {
    return {
      result: [],
      image: { main: base.main.slice(), aux: base.aux.slice(), switches: { ...base.switches } },
      error: baseErr,
      cost: { writes: 0, events: 0 }
    };
  }
  return {
    result: events,
    image,
    error: composed,
    cost: { writes: 0, events: events.length }
  };
}
var Z_VARIANTS = [
  // Cheap conversions first (DHGR/lo-res); mode 4 (slowest search) last.
  { mode: 5, algorithm: "nearest" },
  { mode: 5, algorithm: "floydsteinberg" },
  { mode: 6, algorithm: "nearest" },
  { mode: 2, algorithm: "nearest" },
  { mode: 4, algorithm: "nearest" },
  { mode: 4, algorithm: "floydsteinberg" },
  { mode: 6, algorithm: "nearest", monitor: "rgb" },
  { mode: 3, algorithm: "nearest" }
];
function optimizeZ(src, opts = {}) {
  const frames = opts.frames ?? 4;
  const variantCount = Math.min(opts.candidateVariants ?? 4, Z_VARIANTS.length);
  if (!Number.isInteger(frames) || frames < 1) {
    throw new OptimizeError(`frames must be a positive integer, got ${frames}`);
  }
  if (!Number.isInteger(variantCount) || variantCount < 1) {
    throw new OptimizeError(`candidateVariants must be a positive integer, got ${variantCount}`);
  }
  if (frames > variantCount) {
    throw new OptimizeError(`frames (${frames}) cannot exceed candidateVariants (${variantCount})`);
  }
  const variants = Z_VARIANTS.slice(0, variantCount);
  const px = BUFFER_WIDTH * BUFFER_HEIGHT;
  const images = [];
  const fbs = [];
  for (const v of variants) {
    const img = convertImage(src, {
      mode: v.mode,
      algorithm: v.algorithm,
      monitor: v.monitor
    });
    images.push(img);
    fbs.push(renderFrame(memoryFromImage(img), { mode: v.mode, monitor: v.monitor }));
  }
  const sum = new Float64Array(px * 3);
  const chosen = [];
  for (let k = 0; k < frames; k++) {
    let bestV = -1;
    let bestE = Infinity;
    for (let v = 0; v < variants.length; v++) {
      if (chosen.includes(v)) continue;
      const vd2 = fbs[v].data;
      const sd = src.data;
      let e = 0;
      for (let p = 0; p < px; p++) {
        const f = p * 4;
        const i = p * 3;
        e += Math.abs((sum[i] + vd2[f]) / (k + 1) - sd[f]);
        e += Math.abs((sum[i + 1] + vd2[f + 1]) / (k + 1) - sd[f + 1]);
        e += Math.abs((sum[i + 2] + vd2[f + 2]) / (k + 1) - sd[f + 2]);
      }
      if (e < bestE) {
        bestE = e;
        bestV = v;
      }
    }
    chosen.push(bestV);
    const vd = fbs[bestV].data;
    for (let p = 0; p < px; p++) {
      const f = p * 4;
      const i = p * 3;
      sum[i] += vd[f];
      sum[i + 1] += vd[f + 1];
      sum[i + 2] += vd[f + 2];
    }
  }
  const timeline = {
    fps: 30,
    frames: chosen.map((v) => ({ image: images[v] }))
  };
  const rendered = renderTimeline(timeline);
  const meanFb = {
    width: BUFFER_WIDTH,
    height: BUFFER_HEIGHT,
    data: new Uint8Array(px * 4)
  };
  for (let p = 0; p < px; p++) {
    const f = p * 4;
    for (let ch = 0; ch < 3; ch++) {
      let acc = 0;
      for (const fb of rendered) acc += fb.data[f + ch];
      meanFb.data[f + ch] = Math.round(acc / rendered.length);
    }
    meanFb.data[f + 3] = 255;
  }
  return {
    result: timeline,
    error: diffTo(src, meanFb),
    cost: { writes: 0, frames: chosen.length }
  };
}
export {
  AppleIIMemory,
  BLUR_RADIUS,
  BLUR_SIGMA,
  BUFFER_HEIGHT,
  BUFFER_WIDTH,
  CHAR_MAP1,
  CHAR_MAP2,
  CHAR_MAP3,
  ConvertValidationError,
  FETCH_WINDOW,
  HBLANK_TICKS,
  MEM_SIZE,
  MODE_GEOMETRY,
  NATIVE_LINES,
  OptimizeError,
  PROVISIONAL_FLAT16,
  PROVISIONAL_GLYPH_BYTES,
  PROVISIONAL_YIQ,
  SOFT_SWITCHES,
  ScheduleError,
  TICKS_PER_LINE,
  TIMING,
  VISIBLE_LINES,
  X2_MIN_WIDTH,
  YFetchError,
  Z_PLAYBACK_FPS,
  adjustSource,
  blurFlatDistance,
  blurRenderedDistance,
  blurTiledDistance,
  buildNtscPalettes,
  byteDoubler,
  convertErrorOf,
  convertImage,
  defaultSwitches,
  deriveMode,
  getPixel,
  glyphSourceFromJson,
  hiresOffset,
  hsvHuePerceptual,
  loadGlyphSource,
  loadPaletteSource,
  memoryFromImage,
  mode7PixelX,
  optimizeX1,
  optimizeX2,
  optimizeY,
  optimizeZ,
  paletteSourceFromJson,
  provisionalGlyphSource,
  provisionalPaletteSource,
  renderFrame,
  renderTimeline,
  scheduleModeForByte,
  scheduleModeForScanline,
  setPixel,
  simulateYFetch,
  textOffset,
  usingRealGlyphs,
  usingRealPalettes,
  validateSchedule,
  x1Schedule,
  x2Schedule,
  yiqToRgb
};
