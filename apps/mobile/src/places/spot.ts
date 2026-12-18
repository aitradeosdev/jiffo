import { haversineMeters } from '@jiffo/shared';
import type { PlacePick } from '../errands/types';

export interface Spot {
  lat: number;
  lng: number;
}

/**
 * How far the pin may move from the place it names and still be called by it: a nudge to the right gate or door.
 * Further, the spot is called by the address found there.
 */
export const NUDGE_METERS = 25;

/**
 * The place the pin is on, as it would be chosen: the place named, at the pin, while the pin is within a nudge of
 * where that place is. null once it has moved further, or before anything is named: the spot needs its address.
 */
export function placeAtPin(named: PlacePick | null, pin: Spot): PlacePick | null {
  if (!named || haversineMeters(named, pin) > NUDGE_METERS) return null;
  return { ...named, lat: pin.lat, lng: pin.lng };
}

/**
 * Where the map opens to choose a stop's spot: the place already chosen for that stop, else where the phone is, else
 * the errand's other stops (a drop-off is often near its pickup), else the city.
 */
export function firstSpot(chosen: Spot | null, phone: Spot | null, others: Array<Spot | null>, city: Spot): Spot {
  const at = chosen ?? phone ?? others.find((s): s is Spot => !!s) ?? city;
  return { lat: at.lat, lng: at.lng };
}

/** A number from a link, when it is one, within ±limit. */
function degrees(text: string | undefined, limit: number) {
  if (!text?.trim()) return null;
  const n = Number(text);
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null;
}

/** A point from a screen's link: both coordinates, on the map, or null. */
export function spotFromParams(params: { lat?: string; lng?: string }): Spot | null {
  const lat = degrees(params.lat, 90);
  const lng = degrees(params.lng, 180);
  return lat === null || lng === null ? null : { lat, lng };
}

type Params = Partial<Record<'id' | 'name' | 'address' | 'lat' | 'lng' | 'state' | 'area', string>>;

/** A place as a screen's link carries it: a search result handed to the map to confirm. */
export function placeParams(place: PlacePick): Params {
  return {
    id: place.placeId,
    name: place.name,
    address: place.address,
    lat: String(place.lat),
    lng: String(place.lng),
    state: place.stateCode ?? '',
    area: place.areaId ?? '',
  };
}

/** The place in a screen's link, or null when it lacks a name, an address or a real point. */
export function placeFromParams(params: Params): PlacePick | null {
  const at = spotFromParams(params);
  if (!at || !params.name || !params.address) return null;
  return {
    placeId: params.id || `pin:${at.lat},${at.lng}`,
    name: params.name,
    address: params.address,
    lat: at.lat,
    lng: at.lng,
    stateCode: params.state || null,
    areaId: params.area || null,
  };
}
