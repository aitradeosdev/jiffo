import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { oneOf } from '@/links';
import { goBack } from '@/nav';
import { errorMessage } from '@/api/client';
import { useResource } from '@/api/useResource';
import { STOP_FIELDS, useDraft, type StopField } from '@/errands/draft';
import { recentPlaces } from '@/errands/past';
import type { ErrandView, PlacePick } from '@/errands/types';
import { useCurrentLocation } from '@/location';
import { firstSpot, placeParams, type Spot } from '@/places/spot';
import { usePlaceSearch, type Suggestion } from '@/places/use-place-search';
import { Field, Screen, Text } from '@/ui/kit';
import { Row } from '@/ui/parts';
import { DEFAULT_CENTER } from '@/ui/map/types';

const TITLES: Record<StopField, string> = {
  pickup: 'Pickup location',
  stop: 'Extra stop',
  dropoff: 'Drop-off location',
};

/**
 * Finding one stop: by search, places near the phone first; from the phone's location; on the map; or from recent
 * errands. A place found by search or by location opens on the map to set its exact spot (spot.tsx); a recent place,
 * set on an errand before, is used as it is. A search session token groups the typing and the pick for billing.
 */
export default function PlaceSearch() {
  const field = oneOf(useLocalSearchParams<{ field?: string }>().field, STOP_FIELDS, 'pickup');
  const { draft, update } = useDraft();
  const location = useCurrentLocation();
  const { query, setQuery, results, busy, error, setError, place: placeOf } = usePlaceSearch(location.coords);
  const errands = useResource<ErrandView[]>('/v1/errands?limit=10');
  const recent = useMemo(() => recentPlaces(errands.data ?? [], 5).map((r) => r.place), [errands.data]);
  const typing = query.trim().length >= 2;

  const { peek } = location;
  useEffect(() => {
    // Places near the phone first, once location is allowed: never asked for until "Use my current location".
    void peek();
  }, [peek]);

  /** The map, to set the exact spot: at a place found, which it names, or at a point to start from. */
  const onMap = (at: PlacePick | Spot) =>
    router.push({
      pathname: '/spot',
      params: { field, ...('name' in at ? placeParams(at) : { lat: String(at.lat), lng: String(at.lng) }) },
    });

  const [choosing, setChoosing] = useState(false);
  const choose = async (s: Suggestion) => {
    // A double tap must not fetch twice or open two maps.
    if (choosing) return;
    setChoosing(true);
    try {
      onMap(await placeOf(s));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setChoosing(false);
    }
  };

  const [locating, setLocating] = useState(false);
  const fromPhone = async () => {
    if (locating) return;
    setLocating(true);
    const at = await location.locate();
    setLocating(false);
    if (at) onMap(at);
    else {
      setError(
        "Couldn't get your location. Allow location for Jiffo in your phone's Settings, or choose the spot on the map.",
      );
    }
  };

  // The stop's own place where it has one Jiffo has checked; a recent one carries no state, so it is looked up again.
  const current = draft[field];
  const others = STOP_FIELDS.filter((f) => f !== field).map((f) => draft[f]);
  const chooseOnMap = () =>
    onMap(current?.stateCode ? current : firstSpot(current, location.coords, others, DEFAULT_CENTER));
  const onMapRow = (
    <Row icon="map" title="Choose on map" subtitle="Move the map to the exact spot" onPress={chooseOnMap} />
  );

  const pickRecent = (p: PlacePick) => {
    update({ [field]: p });
    goBack();
  };

  return (
    <Screen>
      <Text variant="heading">{TITLES[field]}</Text>
      <Field
        label="Search for a place or address"
        value={query}
        onChangeText={setQuery}
        autoFocus
        error={error}
        returnKeyType="search"
      />
      {busy || choosing ? <ActivityIndicator /> : null}
      {typing ? (
        <View>
          {results.map((r) => (
            <Row key={r.placeId} icon="map-pin" title={r.title} subtitle={r.subtitle} onPress={() => choose(r)} />
          ))}
          {!busy && results.length === 0 && !error ? (
            <Text tone="ink3">No places match. Try the street or area name, or choose the spot on the map.</Text>
          ) : null}
          {onMapRow}
        </View>
      ) : (
        <View>
          <Row
            icon="locate"
            title="Use my current location"
            subtitle={locating ? 'Finding your location…' : 'Then set the exact spot on the map'}
            onPress={fromPhone}
            disabled={locating}
          />
          {onMapRow}
          {recent.length ? (
            <>
              <Text variant="sec" style={{ marginTop: 12, marginBottom: 4 }}>
                Recent
              </Text>
              {recent.map((p) => (
                <Row key={p.placeId} icon="history" title={p.name} subtitle={p.address} onPress={() => pickRecent(p)} />
              ))}
            </>
          ) : null}
        </View>
      )}
    </Screen>
  );
}
