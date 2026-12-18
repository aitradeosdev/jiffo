import { describe, expect, it } from 'vitest';
import type { PlacePick } from '../errands/types';
import { confirmable, openSpot, spotCard, spotReducer, type SpotEvent, type SpotState } from './spot-state';

const shoprite: PlacePick = {
  placeId: 'p-1',
  name: 'Shoprite',
  address: 'Lekki–Epe Expressway, Lekki, Lagos',
  lat: 6.4442,
  lng: 3.4761,
  stateCode: 'LA',
  areaId: 'a-1',
};
/** A point this many metres north of Shoprite. */
const north = (meters: number) => ({ lat: shoprite.lat + meters / 111_195, lng: shoprite.lng });
const found = (at: { lat: number; lng: number }, name: string, stateCode: string | null = 'LA'): PlacePick => ({
  placeId: `pin:${at.lat},${at.lng}`,
  name,
  address: `${name}, Lagos`,
  lat: at.lat,
  lng: at.lng,
  stateCode,
  areaId: stateCode ? 'a-1' : null,
});
const run = (from: SpotState, ...events: SpotEvent[]) => events.reduce(spotReducer, from);
const moved = (middle: { lat: number; lng: number }): SpotEvent[] => [
  { type: 'moveStart' },
  { type: 'moveEnd', middle },
];

/**
 * The spot screen: the map moves under a pin fixed in its middle, and the card names the spot. Each spot is looked up
 * once the map has stopped there, unless it is a nudge from the place already named.
 */
describe('choosing a spot on the map', () => {
  it('opens on a place found by search, named, with nothing to look up', () => {
    const s = openSpot(shoprite, shoprite);
    expect(s.due).toBeNull();
    expect(spotCard(s)).toEqual({ kind: 'place', place: shoprite, served: true });
    expect(confirmable(spotCard(s))).toEqual(shoprite);
  });

  it('opens on a point alone with its address due, and finds it', () => {
    const at = north(300);
    let s = openSpot(null, at);
    expect(s.due).toEqual(at);
    expect(spotCard(s)).toEqual({ kind: 'finding' });
    s = run(s, { type: 'ask', n: 1, spot: at });
    expect(s.due).toBeNull();
    s = run(s, { type: 'found', n: 1, place: found(at, '12 Admiralty Way') });
    expect(spotCard(s)).toMatchObject({ kind: 'place', place: { name: '12 Admiralty Way' }, served: true });
  });

  it('keeps the name for a nudge to the right gate, and looks up a spot further away', () => {
    let s = run(openSpot(shoprite, shoprite), ...moved(north(20)));
    expect(s.due).toBeNull();
    expect(spotCard(s)).toMatchObject({ kind: 'place', place: { name: 'Shoprite', lat: north(20).lat } });
    s = run(s, { type: 'moveStart' });
    expect(spotCard(s)).toEqual({ kind: 'moving' });
    expect(confirmable(spotCard(s))).toBeNull();
    s = run(s, { type: 'moveEnd', middle: north(60) });
    expect(s.due).toEqual(north(60));
    expect(spotCard(s)).toEqual({ kind: 'finding' });
  });

  it('drops an answer for a spot left behind: back by the place named, it stays named and can be confirmed', () => {
    let s = run(openSpot(shoprite, shoprite), ...moved(north(60)), { type: 'ask', n: 1, spot: north(60) });
    s = run(s, ...moved(north(5)));
    expect(s.due).toBeNull();
    s = run(s, { type: 'found', n: 1, place: found(north(60), 'Admiralty Road') });
    expect(spotCard(s)).toMatchObject({ kind: 'place', place: { name: 'Shoprite' } });
    expect(confirmable(spotCard(s))).not.toBeNull();
  });

  it("uses only the latest lookup's answer", () => {
    let s = run(openSpot(null, north(100)), { type: 'ask', n: 1, spot: north(100) }, ...moved(north(200)));
    s = run(s, { type: 'ask', n: 2, spot: north(200) });
    s = run(s, { type: 'found', n: 1, place: found(north(100), 'First street') });
    expect(spotCard(s)).toEqual({ kind: 'finding' });
    s = run(s, { type: 'found', n: 2, place: found(north(200), 'Second street') });
    expect(spotCard(s)).toMatchObject({ kind: 'place', place: { name: 'Second street' } });
  });

  it('asks once for a spot the map settles at again, while its lookup is on the way', () => {
    let s = run(openSpot(null, north(100)), { type: 'ask', n: 1, spot: north(100) });
    s = run(s, ...moved(north(101)));
    expect(s.due).toBeNull();
  });

  it("lets a spot be used when its address couldn't be looked up, such as at the rate limit, to be checked when priced", () => {
    const at = north(300);
    let s = run(
      openSpot(null, at),
      { type: 'ask', n: 1, spot: at },
      { type: 'failed', n: 1, why: 'Check your connection and try again' },
    );
    const card = spotCard(s);
    expect(card).toMatchObject({
      kind: 'unchecked',
      // As a sentence, whatever the error's own punctuation, to sit between the card's own.
      why: 'Check your connection and try again.',
      place: { name: 'Spot on the map', stateCode: null, areaId: null, lat: at.lat, lng: at.lng },
    });
    expect(confirmable(card)).toMatchObject({ name: 'Spot on the map' });
    // Settling there again doesn't ask again on its own; trying again does.
    s = run(s, ...moved(at));
    expect(s.due).toBeNull();
    s = run(s, { type: 'retry' });
    expect(s.due).toEqual(at);
    expect(spotCard(s)).toEqual({ kind: 'finding' });
    s = run(
      s,
      { type: 'ask', n: 2, spot: at },
      { type: 'failed', n: 2, why: 'Too many requests. Try again in a minute.' },
    );
    expect(spotCard(s)).toMatchObject({ why: 'Too many requests. Try again in a minute.' });
  });

  it("says where Jiffo doesn't work, and can't confirm there", () => {
    const at = north(300);
    const s = run(
      openSpot(null, at),
      { type: 'ask', n: 1, spot: at },
      { type: 'found', n: 1, place: found(at, 'Far away', null) },
    );
    expect(spotCard(s)).toMatchObject({ kind: 'place', served: false });
    expect(confirmable(spotCard(s))).toBeNull();
  });
});
