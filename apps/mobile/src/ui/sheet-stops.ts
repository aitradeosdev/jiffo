/**
 * Where the home screen's sheet rests over the map, as how many points of it show above the tabs. A drag
 * ends at one of these stops. The functions also run during a drag on the UI thread, hence 'worklet'.
 */

/** Which stop a person left the sheet at, kept as the content under it changes. */
export type Rest = 'low' | 'middle' | 'high';

/** The lowest stop leaves the map about three quarters of the screen. */
const LOW = 0.28;
/** The middle stop, half. */
const MIDDLE = 0.5;
/** The lowest stop is never shorter than this, so the search stays in view on a small screen. */
const LOW_MIN = 160;
/** Stops closer than this are one stop: a drag between them would hardly move the sheet. */
const MERGE = 32;
/** How far a release carries the sheet on: its speed times this, in seconds. */
const CARRY = 0.2;
/** A release at least this fast (points a second) is a flick, which always moves on to a stop in its direction. */
export const FLICK = 500;
/** A stop this close to where a flick starts is the one being left, not the next one. */
const LEAVING = 12;

/** The lowest stop, or 0 before there are any. */
export function lowest(stops: readonly number[]): number {
  'worklet';
  return stops[0] ?? 0;
}

/** The highest stop, where the sheet is fully open, or 0 before there are any. */
export function highest(stops: readonly number[]): number {
  'worklet';
  return stops[stops.length - 1] ?? 0;
}

/**
 * The stops, lowest first. `area` is the height of the screen above the tabs, `room` the most of it the
 * sheet may cover (it stays below the floating buttons at the top), and `natural` the sheet's height with
 * all its content showing. The sheet never opens further than its content, and stops closer together than
 * a short drag become the higher one, so the content isn't cut off by a few points.
 */
export function sheetStops(area: number, room: number, natural: number): number[] {
  'worklet';
  const top = Math.max(0, Math.min(room, natural));
  const wanted = [Math.max(LOW_MIN, Math.round(area * LOW)), Math.round(area * MIDDLE), top]
    .map((h) => Math.min(h, top))
    .sort((a, b) => a - b);
  const stops: number[] = [];
  for (const h of wanted) {
    if (stops.length && h - highest(stops) < MERGE) stops[stops.length - 1] = h;
    else stops.push(h);
  }
  return stops;
}

/**
 * The stop a drag ends at, from where the sheet was let go and how fast it was moving then (points a
 * second, positive while it grows). A slow release ends at the nearest stop to where the speed would carry
 * it. A flick never ends behind it: it moves on to the next stop in its direction, or further when hard.
 */
export function settleAt(at: number, velocity: number, stops: readonly number[]): number {
  'worklet';
  const carried = at + velocity * CARRY;
  const flick = Math.abs(velocity) >= FLICK;
  let best: number | null = null;
  for (const s of stops) {
    if (flick && (velocity > 0 ? s <= at + LEAVING : s >= at - LEAVING)) continue;
    if (best === null || Math.abs(s - carried) < Math.abs(best - carried)) best = s;
  }
  if (best !== null) return best;
  // A flick past the last stop in its direction stays there.
  return velocity > 0 ? highest(stops) : lowest(stops);
}

/** The stop for the place a person chose, among the stops the content allows now. */
export function stopFor(rest: Rest, stops: readonly number[], area: number): number {
  if (rest === 'low') return lowest(stops);
  if (rest === 'high') return highest(stops);
  const half = Math.round(area * MIDDLE);
  return stops.reduce((best, s) => (Math.abs(s - half) < Math.abs(best - half) ? s : best), lowest(stops));
}

/** The place a drag ended at. With a single stop nothing was chosen, so the place chosen before stays. */
export function restOf(stop: number, stops: readonly number[], before: Rest): Rest {
  if (stops.length < 2) return before;
  if (stop === highest(stops)) return 'high';
  if (stop === lowest(stops)) return 'low';
  return 'middle';
}

/**
 * Whether a drag moves the sheet, or else scrolls its list. Below the top the list doesn't scroll. Fully open,
 * the list scrolls, unless the drag started on the handle, or the list is at its start and the drag is downward
 * (`dy` is the finger's move so far, positive downward).
 */
export function dragMovesSheet(drag: { open: boolean; onHandle: boolean; listY: number; dy: number }): boolean {
  'worklet';
  if (!drag.open || drag.onHandle) return true;
  return drag.listY <= 0 && drag.dy > 0;
}

/**
 * The sheet's height and how far it is lowered, so `shown` points of it show above the bottom edge. It is as
 * tall as its highest stop, or taller while it is still higher than that, as when its content has just shrunk
 * and it is on its way down: never shorter, which would lift it off the bottom and show the map beneath.
 */
export function frame(highestStop: number, shown: number): { height: number; offset: number } {
  'worklet';
  const height = Math.max(highestStop, shown);
  return { height, offset: height - shown };
}
