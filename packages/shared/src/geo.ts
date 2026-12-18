/** A place on the map. */
export interface LatLng {
  lat: number;
  lng: number;
}

const EARTH_RADIUS_M = 6_371_000;

/** The straight-line distance between two places, in metres, over the earth's surface. */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

/** What a spot chosen on the map is called when no address is known for it. */
export const UNNAMED_SPOT = 'Spot on the map';

/** A spot chosen on the map as it is kept: to 6 decimals, about 10 cm. */
export function roundedSpot(spot: LatLng): LatLng {
  return { lat: Number(spot.lat.toFixed(6)), lng: Number(spot.lng.toFixed(6)) };
}

/** The id of a place that is only a spot on the map. */
export function spotId(spot: LatLng) {
  const at = roundedSpot(spot);
  return `pin:${at.lat},${at.lng}`;
}

/** A spot's coordinates as its address, when it has no other: to 5 decimals, about a metre. */
export const spotAddress = (spot: LatLng) => `${spot.lat.toFixed(5)}, ${spot.lng.toFixed(5)}`;
