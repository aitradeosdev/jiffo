import { describe, expect, it } from 'vitest';
import type { PlacePick } from '../errands/types';
import { firstSpot, NUDGE_METERS, placeAtPin, placeFromParams, placeParams, spotFromParams } from './spot';

const shoprite: PlacePick = {
  placeId: 'p-1',
  name: 'Shoprite',
  address: 'Lekki–Epe Expressway, Lekki, Lagos',
  lat: 6.4442,
  lng: 3.4761,
  stateCode: 'LA',
  areaId: 'a-1',
};
/** About this many metres north of a point, in degrees of latitude. */
const north = (meters: number) => meters / 111_195;

/**
 * Choosing a stop's spot on the map, as Uber and Glovo do: the map moves under a pin fixed in its middle. A place
 * found by search starts there and keeps its name for a nudge to the right gate; moved further, the spot is called
 * by the address found there.
 */
describe('the place a pin is on', () => {
  it('is the place named, moved to the pin, while the pin is within a nudge of it', () => {
    const pin = { lat: shoprite.lat + north(NUDGE_METERS - 5), lng: shoprite.lng };
    expect(placeAtPin(shoprite, pin)).toEqual({ ...shoprite, lat: pin.lat, lng: pin.lng });
    expect(placeAtPin(shoprite, shoprite)).toEqual(shoprite);
  });

  it('needs the address found at the pin once it moves further, or when nothing is named yet', () => {
    expect(placeAtPin(shoprite, { lat: shoprite.lat + north(NUDGE_METERS + 5), lng: shoprite.lng })).toBeNull();
    expect(placeAtPin(null, shoprite)).toBeNull();
  });
});

describe('where the map opens to choose a spot', () => {
  const phone = { lat: 6.5, lng: 3.37 };
  const pickup = { lat: 6.43, lng: 3.42 };
  const lagos = { lat: 6.4474, lng: 3.4723 };

  it("starts at the stop's own place, then the phone, then the errand's other stops, then the city", () => {
    expect(firstSpot(shoprite, phone, [pickup], lagos)).toEqual({ lat: shoprite.lat, lng: shoprite.lng });
    expect(firstSpot(null, phone, [pickup], lagos)).toEqual(phone);
    expect(firstSpot(null, null, [null, pickup], lagos)).toEqual(pickup);
    expect(firstSpot(null, null, [null], lagos)).toEqual(lagos);
  });
});

describe('a place handed to the map in its link', () => {
  it('comes back as it went', () => {
    expect(placeFromParams(placeParams(shoprite))).toEqual(shoprite);
    const unserved = { ...shoprite, stateCode: null, areaId: null };
    expect(placeFromParams(placeParams(unserved))).toEqual(unserved);
  });

  it('is none when the link lacks a name, an address or a real point', () => {
    const sent = placeParams(shoprite);
    expect(placeFromParams({})).toBeNull();
    expect(placeFromParams({ ...sent, name: '' })).toBeNull();
    expect(placeFromParams({ ...sent, address: undefined })).toBeNull();
    expect(placeFromParams({ ...sent, lat: '91' })).toBeNull();
    expect(placeFromParams({ ...sent, lng: 'east' })).toBeNull();
  });

  it('gives just the point when only that was sent, and nothing for one off the map', () => {
    expect(spotFromParams({ lat: '6.5', lng: '3.37' })).toEqual({ lat: 6.5, lng: 3.37 });
    expect(spotFromParams({ lat: '6.5' })).toBeNull();
    expect(spotFromParams({ lat: '', lng: '' })).toBeNull();
    expect(spotFromParams({ lat: '6.5', lng: '181' })).toBeNull();
    expect(spotFromParams({ lat: 'Infinity', lng: '3' })).toBeNull();
  });
});
