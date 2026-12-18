import { describe, expect, it } from 'vitest';
import { FLICK, dragMovesSheet, frame, restOf, settleAt, sheetStops, stopFor } from './sheet-stops';

// A typical phone: 700 points above the tabs, 600 of them below the floating pills.
const AREA = 700;
const ROOM = 600;

describe('where the home sheet rests', () => {
  it('rests with the map over about three quarters, over half, or with the full list', () => {
    expect(sheetStops(AREA, ROOM, 1200)).toEqual([196, 350, 600]);
  });

  it('opens no further than its content', () => {
    expect(sheetStops(AREA, ROOM, 420)).toEqual([196, 350, 420]);
  });

  it('makes stops a few points apart one stop, the higher, so all the content shows', () => {
    expect(sheetStops(AREA, ROOM, 370)).toEqual([196, 370]);
    expect(sheetStops(AREA, ROOM, 210)).toEqual([210]);
  });

  it('has one stop when the content is shorter than the lowest', () => {
    expect(sheetStops(AREA, ROOM, 150)).toEqual([150]);
  });

  it('keeps the search in view at the lowest stop on a small screen', () => {
    expect(sheetStops(500, 420, 1000)).toEqual([160, 250, 420]);
  });

  it('has a single stop at 0 before anything is measured', () => {
    expect(sheetStops(0, 0, 0)).toEqual([0]);
  });
});

describe('where a drag ends', () => {
  const stops = [196, 350, 600];

  it('ends at the nearest stop when let go slowly', () => {
    expect(settleAt(260, 0, stops)).toBe(196);
    expect(settleAt(300, 0, stops)).toBe(350);
    expect(settleAt(520, 0, stops)).toBe(600);
  });

  it('carries on a little with the speed it was let go at', () => {
    expect(settleAt(300, 400, stops)).toBe(350);
    expect(settleAt(300, -400, stops)).toBe(196);
  });

  it('moves on to the next stop when flicked, even from near a stop', () => {
    expect(settleAt(360, FLICK, stops)).toBe(600);
    expect(settleAt(340, -FLICK, stops)).toBe(196);
  });

  it('skips the middle on a hard flick, not on a gentle one', () => {
    expect(settleAt(200, 2500, stops)).toBe(600);
    expect(settleAt(200, 700, stops)).toBe(350);
    expect(settleAt(590, -2500, stops)).toBe(196);
  });

  it('stays at the end when flicked past it', () => {
    expect(settleAt(600, 900, stops)).toBe(600);
    expect(settleAt(196, -900, stops)).toBe(196);
  });

  it('always ends at the only stop when there is one', () => {
    expect(settleAt(80, 3000, [150])).toBe(150);
    expect(settleAt(150, -3000, [150])).toBe(150);
  });
});

describe('keeping the place a person chose as the content changes', () => {
  it('finds the stop for each place', () => {
    expect(stopFor('low', [196, 350, 600], AREA)).toBe(196);
    expect(stopFor('middle', [196, 350, 600], AREA)).toBe(350);
    expect(stopFor('high', [196, 350, 600], AREA)).toBe(600);
  });

  it('uses the stop nearest half the screen for the middle when the middle stop merged away', () => {
    expect(stopFor('middle', [196, 420], AREA)).toBe(420);
    expect(stopFor('middle', [150], AREA)).toBe(150);
  });

  it('names the place a drag ended at', () => {
    expect(restOf(196, [196, 350, 600], 'middle')).toBe('low');
    expect(restOf(350, [196, 350, 600], 'low')).toBe('middle');
    expect(restOf(600, [196, 350, 600], 'low')).toBe('high');
    expect(restOf(420, [196, 420], 'middle')).toBe('high');
  });

  it('keeps the place chosen before while there is only one stop', () => {
    expect(restOf(150, [150], 'middle')).toBe('middle');
    expect(restOf(150, [150], 'high')).toBe('high');
  });
});

describe('whether a drag moves the sheet or scrolls its list', () => {
  it('moves the sheet when it is not fully open', () => {
    expect(dragMovesSheet({ open: false, onHandle: false, listY: 0, dy: -10 })).toBe(true);
    expect(dragMovesSheet({ open: false, onHandle: false, listY: 0, dy: 10 })).toBe(true);
  });

  it('scrolls the list of a fully open sheet, unless the list is at its start and the drag is downward', () => {
    expect(dragMovesSheet({ open: true, onHandle: false, listY: 0, dy: -10 })).toBe(false);
    expect(dragMovesSheet({ open: true, onHandle: false, listY: 120, dy: 10 })).toBe(false);
    expect(dragMovesSheet({ open: true, onHandle: false, listY: 0, dy: 10 })).toBe(true);
  });

  it('always moves the sheet from its handle, however far the list is scrolled', () => {
    expect(dragMovesSheet({ open: true, onHandle: true, listY: 120, dy: 10 })).toBe(true);
    expect(dragMovesSheet({ open: true, onHandle: true, listY: 120, dy: -10 })).toBe(true);
  });
});

describe('the sheet on the bottom edge', () => {
  it('is as tall as its highest stop, and lowered by what is hidden', () => {
    expect(frame(600, 388)).toEqual({ height: 600, offset: 212 });
    expect(frame(600, 600)).toEqual({ height: 600, offset: 0 });
  });

  it('never lifts off the bottom while its content shrinks under it', () => {
    expect(frame(380, 520)).toEqual({ height: 520, offset: 0 });
  });
});
