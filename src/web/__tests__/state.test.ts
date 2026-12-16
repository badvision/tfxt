import { afterEach, describe, expect, it } from 'vitest';
import { HYBRID_X_SCANLINES, interleaveSubscreenBands, state, xRenderSchedule } from '../state.ts';
import { switchesForScanlineMode } from '../../core/modes.ts';

const originalSubmodes = state.submodes.map((sub) => ({ ...sub }));
const originalHybridX = [...state.hybridX];
const originalMode = state.mode;
const originalConvertMode = state.convertMode;
const originalSchedule = state.schedule;
const originalScheduleEnabled = state.scheduleEnabled;

afterEach(() => {
  state.submodes.splice(0, state.submodes.length, ...originalSubmodes.map((sub) => ({ ...sub })));
  state.hybridX.splice(0, state.hybridX.length, ...originalHybridX);
  state.mode = originalMode;
  state.convertMode = originalConvertMode;
  state.schedule = originalSchedule;
  state.scheduleEnabled = originalScheduleEnabled;
});

describe('xRenderSchedule live X schedule defaults', () => {
  it('interleave alternates every native scanline across three sub-screens', () => {
    state.submodes.splice(0, state.submodes.length,
      { id: 'A', mode: 3, color: '#ff0000' },
      { id: 'B', mode: 4, color: '#00ff00' },
      { id: 'C', mode: 5, color: '#0000ff' },
    );

    interleaveSubscreenBands();

    expect(state.hybridX.slice(0, 16)).toEqual([0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, 0]);
    expect(state.hybridX).toHaveLength(192);
    for (let s = 0; s < HYBRID_X_SCANLINES; s++) {
      expect(state.hybridX[s], `native scanline ${s}`).toBe(s % 3);
    }

    state.mode = 'x1';
    const schedule = xRenderSchedule();
    if (schedule?.kind !== 'x1') throw new Error('expected X1 schedule');
    expect(schedule.modeByScanline.slice(0, 16)).toEqual([3, 4, 5, 3, 4, 5, 3, 4, 5, 3, 4, 5, 3, 4, 5, 3]);
  });

  it('X1 A/B interleave alternates every native scanline', () => {
    state.mode = 'x1';
    state.convertMode = 5;
    state.submodes.splice(0, state.submodes.length,
      { id: 'A', mode: 3, color: '#ff0000' },
      { id: 'B', mode: 4, color: '#00ff00' },
    );

    interleaveSubscreenBands();

    expect(state.hybridX.slice(0, 16)).toEqual([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]);
    expect(state.hybridX).toHaveLength(192);
    for (let s = 0; s < HYBRID_X_SCANLINES; s++) {
      expect(state.hybridX[s], `native scanline ${s}`).toBe(s % 2);
    }

    const schedule = xRenderSchedule();
    if (schedule?.kind !== 'x1') throw new Error('expected X1 schedule');
    expect(schedule.modeByScanline.slice(0, 16)).toEqual([3, 4, 3, 4, 3, 4, 3, 4, 3, 4, 3, 4, 3, 4, 3, 4]);
  });

  it('unassigned X1 lines default to sub-screen A mode 3 despite convert mode 5', () => {
    state.mode = 'x1';
    state.convertMode = 5;
    state.submodes.splice(0, state.submodes.length,
      { id: 'A', mode: 3, color: '#ff0000' },
      { id: 'B', mode: 4, color: '#00ff00' },
    );
    state.hybridX.fill(-1);

    const schedule = xRenderSchedule();
    expect(schedule?.kind).toBe('x1');
    if (schedule?.kind !== 'x1') throw new Error('expected X1 schedule');
    expect(schedule.modeByScanline).toHaveLength(HYBRID_X_SCANLINES);
    expect(schedule.modeByScanline.every((mode) => mode === 3)).toBe(true);
  });

  it('unassigned X1 lines default to sub-screen A mode 4 with clean HGR pins', () => {
    state.mode = 'x1';
    state.convertMode = 5;
    state.submodes.splice(0, state.submodes.length,
      { id: 'A', mode: 4, color: '#ff0000' },
      { id: 'B', mode: 3, color: '#00ff00' },
    );
    state.hybridX.fill(-1);

    const schedule = xRenderSchedule();
    if (schedule?.kind !== 'x1') throw new Error('expected X1 schedule');
    expect(schedule.modeByScanline.every((mode) => mode === 4)).toBe(true);

    const stale = { ...state.mem.switches, col80: true, dhires: true, an3: true, ioudis: true, hires: true, store80: true };
    const hgr = switchesForScanlineMode(stale, 4);
    expect(hgr).toMatchObject({ col80: false, dhires: false, an3: false, ioudis: false, hires: true, store80: false });
  });

  it('both submode slots mode 3 schedule every line mode 3', () => {
    state.mode = 'x1';
    state.convertMode = 5;
    state.submodes.splice(0, state.submodes.length,
      { id: 'A', mode: 3, color: '#ff0000' },
      { id: 'B', mode: 3, color: '#00ff00' },
    );
    state.hybridX.fill(0);
    for (let s = 96; s < HYBRID_X_SCANLINES; s++) state.hybridX[s] = 1;

    const schedule = xRenderSchedule();
    if (schedule?.kind !== 'x1') throw new Error('expected X1 schedule');
    expect(schedule.modeByScanline.every((mode) => mode === 3)).toBe(true);
  });

  it('both submode slots mode 4 schedule every line mode 4', () => {
    state.mode = 'x1';
    state.convertMode = 5;
    state.submodes.splice(0, state.submodes.length,
      { id: 'A', mode: 4, color: '#ff0000' },
      { id: 'B', mode: 4, color: '#00ff00' },
    );
    state.hybridX.fill(0);
    for (let s = 96; s < HYBRID_X_SCANLINES; s++) state.hybridX[s] = 1;

    const schedule = xRenderSchedule();
    if (schedule?.kind !== 'x1') throw new Error('expected X1 schedule');
    expect(schedule.modeByScanline.every((mode) => mode === 4)).toBe(true);
  });

  it('out-of-range and cleared X1 slots default to sub-screen A', () => {
    state.mode = 'x1';
    state.convertMode = 5;
    state.submodes.splice(0, state.submodes.length, { id: 'A', mode: 3, color: '#ff0000' });
    state.hybridX.fill(-1);
    state.hybridX[7] = 99;

    const schedule = xRenderSchedule();
    if (schedule?.kind !== 'x1') throw new Error('expected X1 schedule');
    expect(schedule.modeByScanline.every((mode) => mode === 3)).toBe(true);
  });

  it('empty submodes falls back to the base convert mode', () => {
    state.mode = 'x1';
    state.convertMode = 4;
    state.submodes.splice(0, state.submodes.length);
    state.hybridX.fill(-1);

    const schedule = xRenderSchedule();
    if (schedule?.kind !== 'x1') throw new Error('expected X1 schedule');
    expect(schedule.modeByScanline.every((mode) => mode === 4)).toBe(true);
  });

  it('X2 clear/unassigned defaults to sub-screen A across 40 bytes', () => {
    state.mode = 'x2';
    state.convertMode = 5;
    state.scheduleEnabled = false;
    state.schedule = null;
    state.submodes.splice(0, state.submodes.length,
      { id: 'A', mode: 3, color: '#ff0000' },
      { id: 'B', mode: 4, color: '#00ff00' },
    );
    state.hybridX.fill(-1);

    const schedule = xRenderSchedule();
    expect(schedule).toEqual({
      kind: 'x2',
      segments: [{ startByte: 0, width: 40, mode: 3 }],
    });
  });

  it('explicit X2 schedule remains intact', () => {
    state.mode = 'x2';
    state.convertMode = 5;
    state.submodes.splice(0, state.submodes.length, { id: 'A', mode: 3, color: '#ff0000' });
    state.scheduleEnabled = true;
    state.schedule = { kind: 'x2', segments: [{ startByte: 8, width: 32, mode: 4 }] };

    expect(xRenderSchedule()).toEqual(state.schedule);
  });
});
