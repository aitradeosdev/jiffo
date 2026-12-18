import { haversineMeters, spotAddress, spotId, UNNAMED_SPOT } from '@jiffo/shared';
import type { PlacePick } from '../errands/types';
import { placeAtPin, type Spot } from './spot';

/** Moves smaller than this are the map settling, not a new spot. */
const SAME_SPOT_METERS = 2;
const near = (a: Spot, b: Spot) => haversineMeters(a, b) < SAME_SPOT_METERS;

/** The spot screen (spot.tsx): where the pin is, what is named, and any address lookup due or on its way. */
export interface SpotState {
  /** Where the pin points: the map's middle. */
  pin: Spot;
  /** The latest place named for a spot: the one the screen opened with, or the address found for a spot. */
  named: PlacePick | null;
  moving: boolean;
  /** A spot whose address is to be looked up, once the map has stayed there a moment. */
  due: Spot | null;
  /** The lookup on its way, by its number: only its answer counts. */
  asking: { n: number; spot: Spot } | null;
  /** The latest lookup failed, for this spot. */
  failed: { spot: Spot; why: string } | null;
}

export type SpotEvent =
  | { type: 'moveStart' }
  | { type: 'moveEnd'; middle: Spot }
  | { type: 'ask'; n: number; spot: Spot }
  | { type: 'found'; n: number; place: PlacePick }
  | { type: 'failed'; n: number; why: string }
  | { type: 'retry' };

/** Opened at a place (from search), named already; or at a point alone, whose address is due. */
export function openSpot(given: PlacePick | null, first: Spot): SpotState {
  return {
    pin: first,
    named: given,
    moving: false,
    due: placeAtPin(given, first) ? null : first,
    asking: null,
    failed: null,
  };
}

export function spotReducer(s: SpotState, e: SpotEvent): SpotState {
  switch (e.type) {
    case 'moveStart':
      return { ...s, moving: true, due: null };
    case 'moveEnd': {
      const at = { ...s, moving: false, pin: e.middle };
      // By the place named (a nudge, or back to it): any lookup on its way, or failed, is for a spot left behind.
      if (placeAtPin(s.named, e.middle)) return { ...at, due: null, asking: null, failed: null };
      if ((s.asking && near(s.asking.spot, e.middle)) || (s.failed && near(s.failed.spot, e.middle))) {
        return { ...at, due: null };
      }
      return { ...at, due: e.middle };
    }
    case 'ask':
      return { ...s, due: null, asking: { n: e.n, spot: e.spot }, failed: null };
    case 'found':
      return s.asking?.n === e.n ? { ...s, named: e.place, asking: null } : s;
    case 'failed':
      return s.asking?.n === e.n ? { ...s, asking: null, failed: { spot: s.asking.spot, why: e.why } } : s;
    case 'retry':
      return { ...s, due: s.pin, failed: null };
  }
}

/** A spot whose address couldn't be looked up, by its coordinates. Whether Jiffo works there is checked when priced. */
export const unnamedSpot = (spot: Spot): PlacePick => ({
  placeId: spotId(spot),
  name: UNNAMED_SPOT,
  address: spotAddress(spot),
  lat: spot.lat,
  lng: spot.lng,
  stateCode: null,
  areaId: null,
});

/** What the card under the map shows. */
export type SpotCard =
  | { kind: 'moving' }
  | { kind: 'finding' }
  | { kind: 'place'; place: PlacePick; served: boolean }
  | { kind: 'unchecked'; place: PlacePick; why: string };

/** An error's words as a sentence, to sit between the card's own. */
const asSentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

export function spotCard(s: SpotState): SpotCard {
  if (s.moving) return { kind: 'moving' };
  const place = placeAtPin(s.named, s.pin);
  if (place) return { kind: 'place', place, served: !!place.stateCode };
  if (s.failed && near(s.failed.spot, s.pin))
    return { kind: 'unchecked', place: unnamedSpot(s.pin), why: asSentence(s.failed.why) };
  return { kind: 'finding' };
}

/**
 * The place the card can confirm: one where Jiffo works, or a spot whose address couldn't be looked up (at the rate
 * limit, say), which the errand's price checks again, as it does a recent place.
 */
export function confirmable(card: SpotCard): PlacePick | null {
  if (card.kind === 'unchecked') return card.place;
  return card.kind === 'place' && card.served ? card.place : null;
}
