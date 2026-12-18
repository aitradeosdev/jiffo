import { describe, expect, it } from 'vitest';
import { roundedSpot, spotAddress, spotId, UNNAMED_SPOT } from '../src/geo';

/** A spot chosen on the map, named the same way by the API and the app when no address is known for it. */
describe('a spot on the map', () => {
  it('is kept to 6 decimals, about 10 cm', () => {
    expect(roundedSpot({ lat: 6.4491512345, lng: -3.4705512345 })).toEqual({ lat: 6.449151, lng: -3.470551 });
  });

  it('is called by its coordinates when no address is known for it', () => {
    expect(UNNAMED_SPOT).toBe('Spot on the map');
    expect(spotId({ lat: 6.4491512345, lng: 3.47 })).toBe('pin:6.449151,3.47');
    expect(spotAddress({ lat: 6.5095, lng: 3.3711 })).toBe('6.50950, 3.37110');
  });
});
