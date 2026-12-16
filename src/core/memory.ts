/**
 * 64KiB Apple //e memory model with soft-switch dispatch.
 *
 * Soft-switch table follows docs/JACE_NOTES.md §a (jace SoftSwitches.java).
 * Trigger semantics: TEXT/MIXED/PAGE2/HIRES/DHIRES fire on ANY access (read
 * or write toggles them); 80STORE/RAMRD/RAMWRT/AUXZP/80COL/ALTCH fire on
 * write only. Status reads ($C010-$C01F, $C07F) return 0x80 * state.
 *
 * Video-relevant CPU-side bank routing (jace RAM128k.java, JACE_NOTES §a):
 *  - $0000-$01FF: ALTZP ? aux : main
 *  - $0200-$BFFF: RAMRD ? aux : main (read), RAMWRT ? aux : main (write)
 *  - $0400-$07FF: 80STORE ? (PAGE2 ? aux : main) : main
 *  - $2000-$3FFF: (80STORE && HIRES) ? (PAGE2 ? aux : main) : main
 *  - page-2 ranges ($0800-$0BFF, $4000-$5FFF) are never remapped.
 * The video scanner itself always reads physical main/aux directly (see
 * readVideo* helpers); CPU-side remapping does not affect rendering.
 */

import type { SoftSwitchState, MemoryImage } from './types.ts';

export const MEM_SIZE = 0x10000;

interface SwitchDef {
  off: number;
  on: number;
  key: keyof SoftSwitchState;
  /** 'write' = toggle on write only; 'any' = read or write toggles. */
  trigger: 'write' | 'any';
  /** Status read address, if any. */
  status?: number;
}

export const SOFT_SWITCHES: readonly SwitchDef[] = [
  { off: 0xc000, on: 0xc001, key: 'store80', trigger: 'write', status: 0xc018 },
  { off: 0xc002, on: 0xc003, key: 'ramReadAux', trigger: 'write', status: 0xc013 },
  { off: 0xc004, on: 0xc005, key: 'ramWriteAux', trigger: 'write', status: 0xc014 },
  { off: 0xc006, on: 0xc007, key: 'cxrom', trigger: 'write', status: 0xc015 },
  { off: 0xc008, on: 0xc009, key: 'altZp', trigger: 'write', status: 0xc016 },
  { off: 0xc00a, on: 0xc00b, key: 'slotC3Rom', trigger: 'write', status: 0xc017 },
  { off: 0xc00c, on: 0xc00d, key: 'col80', trigger: 'write', status: 0xc01f },
  { off: 0xc00e, on: 0xc00f, key: 'altCharset', trigger: 'write', status: 0xc01e },
  { off: 0xc050, on: 0xc051, key: 'textOn', trigger: 'any', status: 0xc01a },
  { off: 0xc052, on: 0xc053, key: 'mixed', trigger: 'any', status: 0xc01b },
  { off: 0xc054, on: 0xc055, key: 'page2', trigger: 'any', status: 0xc01c },
  { off: 0xc056, on: 0xc057, key: 'hires', trigger: 'any', status: 0xc01d },
  // DHIRES and AN3 share the $C05E/$C05F alias on the Apple IIe hardware.
  { off: 0xc05f, on: 0xc05e, key: 'dhires', trigger: 'any', status: 0xc07f },
  { off: 0xc05f, on: 0xc05e, key: 'an3', trigger: 'any' },
  // IOUDIS: $C07E enables, $C07F disables. Reads have different status meanings:
  // $C07E reports IOUDIS; $C07F reports DHIRES.
  { off: 0xc07f, on: 0xc07e, key: 'ioudis', trigger: 'write', status: 0xc07e },
] as const;

/** Default post-reset soft-switch state (jace Apple2e.java reset behavior:
 *  all off except nothing special; TEXT off, graphics selected). */
export function defaultSwitches(): SoftSwitchState {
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
    dhires: false,
    an3: false,
    ioudis: false,
  };
}

export class AppleIIMemory {
  readonly main: Uint8Array;
  readonly aux: Uint8Array;
  switches: SoftSwitchState;

  constructor(main?: Uint8Array, aux?: Uint8Array, switches?: Partial<SoftSwitchState>) {
    this.main = main ?? new Uint8Array(MEM_SIZE);
    this.aux = aux ?? new Uint8Array(MEM_SIZE);
    this.switches = { ...defaultSwitches(), ...switches };
  }

  // ---- video page selection ------------------------------------------------

  /** PAGE2 && !80STORE selects the displayed page (jace configureVideoMode). */
  get videoPage2(): boolean {
    return this.switches.page2 && !this.switches.store80;
  }

  /** jace dhgrMode = 80COL && DHIRES && HIRES. */
  get dhgrActive(): boolean {
    return this.switches.col80 && this.switches.dhires && this.switches.hires;
  }

  // ---- physical (video-side) access ----------------------------------------

  readVideo(bank: 'main' | 'aux', addr: number): number {
    return (bank === 'main' ? this.main : this.aux)[addr & 0xffff];
  }

  // ---- CPU-side dispatch ----------------------------------------------------

  /** CPU read with soft-switch bank dispatch. Soft-switch region reads return
   *  status (0x80*state) for defined status addresses, toggle ANY-trigger
   *  switches, and return 0 elsewhere. */
  read(addr: number): number {
    addr &= 0xffff;
    if (addr >= 0xc000 && addr <= 0xc07f) {
      return this.accessSwitch(addr, false);
    }
    return this.dispatchRead(addr);
  }

  private dispatchRead(addr: number): number {
    if (addr <= 0x01ff) {
      return (this.switches.altZp ? this.aux : this.main)[addr];
    }
    if (addr >= 0x0200 && addr <= 0x03ff) {
      return (this.switches.ramReadAux ? this.aux : this.main)[addr];
    }
    if (addr >= 0x0400 && addr <= 0x07ff) {
      const bank = this.switches.store80 && this.switches.page2 ? 'aux' : 'main';
      return this[bank][addr];
    }
    if (addr >= 0x0800 && addr <= 0x0bff) {
      return this.main[addr]; // page-2 range never remapped
    }
    if (addr >= 0x2000 && addr <= 0x3fff) {
      const bank = this.switches.store80 && this.switches.hires && this.switches.page2 ? 'aux' : 'main';
      return this[bank][addr];
    }
    return this.main[addr];
  }

  write(addr: number, value: number): void {
    addr &= 0xffff;
    if (addr >= 0xc000 && addr <= 0xc07f) {
      this.accessSwitch(addr, true);
      return;
    }
    this.dispatchWrite(addr, value & 0xff);
  }

  private dispatchWrite(addr: number, value: number): void {
    if (addr <= 0x01ff) {
      (this.switches.altZp ? this.aux : this.main)[addr] = value;
      return;
    }
    if (addr >= 0x0200 && addr <= 0x03ff) {
      (this.switches.ramWriteAux ? this.aux : this.main)[addr] = value;
      return;
    }
    if (addr >= 0x0400 && addr <= 0x07ff) {
      const bank = this.switches.store80 && this.switches.page2 ? 'aux' : 'main';
      this[bank][addr] = value;
      return;
    }
    if (addr >= 0x0800 && addr <= 0x0bff) {
      this.main[addr] = value;
      return;
    }
    if (addr >= 0x2000 && addr <= 0x3fff) {
      const bank = this.switches.store80 && this.switches.hires && this.switches.page2 ? 'aux' : 'main';
      this[bank][addr] = value;
      return;
    }
    this.main[addr] = value;
  }

  /** Access a soft-switch address. Returns the value a read would produce
   *  (0x80 * state for defined switches, 0 for undefined I/O space). */
  accessSwitch(addr: number, isWrite: boolean): number {
    let statusRead: number | undefined;
    for (const def of SOFT_SWITCHES) {
      if (addr === def.off || addr === def.on) {
        if (isWrite || def.trigger === 'any') {
          this.switches[def.key] = addr === def.on;
        }
        if (def.status !== undefined && def.status === addr) statusRead = this.readStatus(def.status);
      }
    }
    if (statusRead !== undefined) return statusRead;
    // $C07F is an IOUDIS off write and the DHIRES status read address.
    if (addr === 0xc07f && !isWrite) return this.switches.dhires ? 0x80 : 0;
    if (addr === 0xc07e && !isWrite) return this.switches.ioudis ? 0x80 : 0;
    return this.readStatus(addr);
  }

  readStatus(addr: number): number {
    for (const def of SOFT_SWITCHES) {
      if (def.status === addr) {
        return this.switches[def.key] ? 0x80 : 0;
      }
    }
    return 0;
  }

  // ---- snapshots (Z timeline) ------------------------------------------------

  snapshot(): MemoryImage {
    return {
      main: this.main.slice(),
      aux: this.aux.slice(),
      switches: { ...this.switches },
    };
  }

  static fromSnapshot(image: MemoryImage): AppleIIMemory {
    return new AppleIIMemory(image.main.slice(), image.aux.slice(), image.switches);
  }

  /** Apply a sparse patch in place (used by timeline playback). */
  applyPatch(bank: 'main' | 'aux', address: number, value: number): void {
    this[bank][address & 0xffff] = value & 0xff;
  }
}