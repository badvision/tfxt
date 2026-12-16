import { describe, it, expect } from 'vitest';
import { AppleIIMemory, defaultSwitches } from '../memory.ts';

describe('memory / soft-switch dispatch', () => {
  it('defaults: all switches off, reads/writes hit main', () => {
    const mem = new AppleIIMemory();
    expect(mem.switches).toEqual(defaultSwitches());
    mem.write(0x0400, 0x42);
    expect(mem.read(0x0400)).toBe(0x42);
    expect(mem.main[0x0400]).toBe(0x42);
  });

  it('80STORE + PAGE2 routes $0400-$07FF reads/writes to aux', () => {
    const mem = new AppleIIMemory();
    mem.switches.store80 = true;
    mem.switches.page2 = true;
    mem.write(0x0400, 0x11);
    expect(mem.aux[0x0400]).toBe(0x11);
    expect(mem.main[0x0400]).toBe(0x00);
    expect(mem.read(0x0400)).toBe(0x11);
    // 80STORE off -> back to main
    mem.switches.store80 = false;
    mem.write(0x0400, 0x22);
    expect(mem.main[0x0400]).toBe(0x22);
    expect(mem.read(0x0400)).toBe(0x22);
  });

  it('80STORE remaps $2000-$3FFF only when HIRES is on', () => {
    const mem = new AppleIIMemory();
    mem.switches.store80 = true;
    mem.switches.page2 = true;
    mem.write(0x2000, 0x33); // HIRES off -> main
    expect(mem.main[0x2000]).toBe(0x33);
    mem.switches.hires = true;
    mem.write(0x2000, 0x44); // HIRES on -> aux
    expect(mem.aux[0x2000]).toBe(0x44);
    expect(mem.main[0x2000]).toBe(0x33);
  });

  it('page-2 ranges ($0800-$0BFF) are never remapped', () => {
    const mem = new AppleIIMemory();
    mem.switches.store80 = true;
    mem.switches.page2 = true;
    mem.write(0x0800, 0x55);
    expect(mem.main[0x0800]).toBe(0x55);
    expect(mem.read(0x0800)).toBe(0x55);
  });

  it('RAMRD/RAMWRT route $0200-$BFFF', () => {
    const mem = new AppleIIMemory();
    mem.switches.ramReadAux = true;
    mem.switches.ramWriteAux = true;
    mem.write(0x0300, 0x66);
    expect(mem.aux[0x0300]).toBe(0x66);
    expect(mem.read(0x0300)).toBe(0x66);
  });

  it('ALTZP routes $0000-$01FF', () => {
    const mem = new AppleIIMemory();
    mem.switches.altZp = true;
    mem.write(0x0080, 0x77);
    expect(mem.aux[0x0080]).toBe(0x77);
    expect(mem.read(0x0080)).toBe(0x77);
  });

  it('video page selection: PAGE2 && !80STORE', () => {
    const mem = new AppleIIMemory();
    expect(mem.videoPage2).toBe(false);
    mem.switches.page2 = true;
    expect(mem.videoPage2).toBe(true);
    mem.switches.store80 = true;
    expect(mem.videoPage2).toBe(false);
  });

  it('ANY-trigger switches toggle on read as well as write', () => {
    const mem = new AppleIIMemory();
    // PAGE2 ($C054 off / $C055 on): write on
    mem.write(0xc055, 0);
    expect(mem.switches.page2).toBe(true);
    // read of the off address toggles it off (ANY trigger)
    mem.read(0xc054);
    expect(mem.switches.page2).toBe(false);
    // TEXT ($C050/$C051)
    mem.write(0xc051, 0);
    expect(mem.switches.textOn).toBe(true);
    mem.read(0xc050);
    expect(mem.switches.textOn).toBe(false);
  });

  it('WRITE-only switches do not toggle on read', () => {
    const mem = new AppleIIMemory();
    mem.write(0xc001, 0); // 80STORE on
    expect(mem.switches.store80).toBe(true);
    mem.read(0xc000); // read must NOT toggle
    expect(mem.switches.store80).toBe(true);
    mem.write(0xc000, 0);
    expect(mem.switches.store80).toBe(false);
  });

  it('AN3 aliases DHIRES at $C05E/$C05F', () => {
    const mem = new AppleIIMemory();
    mem.write(0xc05e, 0);
    expect(mem.switches.dhires).toBe(true);
    expect(mem.switches.an3).toBe(true);
    mem.write(0xc05f, 0);
    expect(mem.switches.dhires).toBe(false);
    expect(mem.switches.an3).toBe(false);
  });

  it('IOUDIS uses $C07E on and $C07F off while status reads stay distinct', () => {
    const mem = new AppleIIMemory();
    mem.write(0xc07e, 0);
    expect(mem.switches.ioudis).toBe(true);
    expect(mem.read(0xc07e)).toBe(0x80);
    mem.write(0xc07f, 0);
    expect(mem.switches.ioudis).toBe(false);
    expect(mem.read(0xc07e)).toBe(0x00);
    mem.write(0xc05e, 0);
    expect(mem.read(0xc07f)).toBe(0x80);
  });

  it('DHIRES uses inverted pair: $C05E on, $C05F off', () => {
    const mem = new AppleIIMemory();
    mem.write(0xc05e, 0);
    expect(mem.switches.dhires).toBe(true);
    mem.write(0xc05f, 0);
    expect(mem.switches.dhires).toBe(false);
  });

  it('status reads return 0x80 * state', () => {
    const mem = new AppleIIMemory();
    expect(mem.read(0xc01c)).toBe(0x00); // PAGE2 status
    mem.switches.page2 = true;
    expect(mem.read(0xc01c)).toBe(0x80);
    expect(mem.read(0xc01d)).toBe(0x00); // HIRES status
    mem.switches.hires = true;
    expect(mem.read(0xc01d)).toBe(0x80);
    mem.switches.dhires = true;
    expect(mem.read(0xc07f)).toBe(0x80); // DHIRES status
  });

  it('video reads bypass CPU-side remapping (physical banks)', () => {
    const mem = new AppleIIMemory();
    mem.main[0x2000] = 0xaa;
    mem.aux[0x2000] = 0xbb;
    mem.switches.store80 = true;
    mem.switches.page2 = true;
    mem.switches.hires = true;
    // CPU read goes to aux, video read of main still sees 0xaa
    expect(mem.read(0x2000)).toBe(0xbb);
    expect(mem.readVideo('main', 0x2000)).toBe(0xaa);
    expect(mem.readVideo('aux', 0x2000)).toBe(0xbb);
  });

  it('snapshot/fromSnapshot round-trips state and memory', () => {
    const mem = new AppleIIMemory();
    mem.write(0x0400, 0x99);
    mem.switches.hires = true;
    const snap = mem.snapshot();
    const mem2 = AppleIIMemory.fromSnapshot(snap);
    expect(mem2.read(0x0400)).toBe(0x99);
    expect(mem2.switches.hires).toBe(true);
    // snapshot is a copy
    mem.write(0x0400, 0x00);
    expect(mem2.read(0x0400)).toBe(0x99);
  });
});