import { useEffect, useMemo, useRef, useState } from 'react';
import * as Crypto from 'expo-crypto';
import { useSession } from '@/auth/session';
import { errorMessage } from '@/api/client';
import type { PlacePick } from '@/errands/types';
import type { Coords } from '@/location';

export interface Suggestion {
  placeId: string;
  title: string;
  subtitle: string;
}

/**
 * Address search, as the place screens use it: suggestions for what is typed, a moment after typing stops, and the
 * place for the one picked. A search session token groups the typing and the pick for billing. With the phone's
 * location, places near it come first, as the provider leans the search toward it.
 */
export function usePlaceSearch(near?: Coords | null) {
  const { api } = useSession();
  // To about 100 m: near enough to lean the search, and a step across the room doesn't search again.
  const around = near ? `&lat=${near.lat.toFixed(3)}&lng=${near.lng.toFixed(3)}` : '';
  const session = useMemo(() => Crypto.randomUUID(), []);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Suggestion[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef('');

  useEffect(() => {
    const q = query.trim();
    latest.current = q;
    if (q.length < 2) {
      setResults([]);
      setBusy(false);
      return;
    }
    const timer = setTimeout(async () => {
      setBusy(true);
      try {
        const found = await api.get<Suggestion[]>(
          `/v1/places/autocomplete?q=${encodeURIComponent(q)}&session=${session}${around}`,
        );
        if (latest.current === q) {
          setResults(found);
          setError(null);
        }
      } catch (e) {
        if (latest.current === q) setError(errorMessage(e));
      } finally {
        // Only the latest search clears the spinner; a newer one (or a short query) manages its own.
        if (latest.current === q) setBusy(false);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [query, api, session, around]);

  /** The place for a suggestion picked. */
  const place = (s: Suggestion) => api.get<PlacePick>(`/v1/places/${encodeURIComponent(s.placeId)}?session=${session}`);

  return { query, setQuery, results, busy, error, setError, place };
}
