import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSession } from '@/auth/session';
import { errorMessage } from '@/api/client';
import { oneOf } from '@/links';
import { goBack } from '@/nav';
import { distanceMeters, useCurrentLocation } from '@/location';
import { STOP_FIELDS, useDraft, type StopField } from '@/errands/draft';
import type { PlacePick } from '@/errands/types';
import { placeAtPin, placeFromParams, spotFromParams, type Spot } from '@/places/spot';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { Fab, FloatPill, useShadows } from '@/ui/floating';
import { JiffoMap } from '@/ui/map/map';
import { DEFAULT_CENTER, type MapHandle } from '@/ui/map/types';

const TITLES: Record<StopField, string> = {
  pickup: 'Pickup spot',
  stop: 'Extra stop',
  dropoff: 'Drop-off spot',
};
const CONFIRM: Record<StopField, string> = {
  pickup: 'Confirm pickup',
  stop: 'Confirm stop',
  dropoff: 'Confirm drop-off',
};
/** How long the map must stay still before the spot's address is looked up, in case it is moved again. */
const SETTLE_MS = 350;
/** Moves smaller than this are the map settling, not a new spot. */
const SAME_SPOT_METERS = 2;

/**
 * Choosing a stop's exact spot, as Uber and Glovo do: the map moves under a pin fixed in its middle, and the card
 * names the spot. Opened from the place search with a place found there, which keeps its name for a nudge to the
 * right gate, or with only a point to start from (the phone's location, say). Anywhere else, the spot is named by
 * the address found there once the map stops. Confirming sets the stop and goes back to the errand.
 */
export default function SpotScreen() {
  const params = useLocalSearchParams<Record<string, string>>();
  const field = oneOf(params.field, STOP_FIELDS, 'pickup');
  // The link's place and point, read once: the map then moves on its own.
  const [given] = useState(() => placeFromParams(params));
  const [first] = useState<Spot>(() => given ?? spotFromParams(params) ?? DEFAULT_CENTER);
  const { api } = useSession();
  const { update } = useDraft();
  const c = useColors();
  const { sh3 } = useShadows();
  const insets = useSafeAreaInsets();
  const location = useCurrentLocation();
  const map = useRef<MapHandle>(null);

  const [pin, setPin] = useState<Spot>(first);
  // The latest place named: the one the screen opened with, or the address found for a spot.
  const [named, setNamed] = useState<PlacePick | null>(given);
  const [moving, setMoving] = useState(false);
  const [looking, setLooking] = useState(false);
  const [problem, setProblem] = useState<{ text: string; retry: boolean } | null>(null);
  const [locating, setLocating] = useState(false);
  const chosen = placeAtPin(named, pin);

  // Each lookup's number, so only the latest one's answer is used, and the spot it is for while on its way.
  const asked = useRef(0);
  const asking = useRef<Spot | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const { peek } = location;
  useEffect(() => {
    // The blue dot, once location is allowed: never asked for here until the locate button is tapped.
    void peek();
  }, [peek]);

  const lookUp = async (spot: Spot) => {
    const n = ++asked.current;
    asking.current = spot;
    setLooking(true);
    setProblem(null);
    try {
      const found = await api.get<PlacePick>(
        `/v1/places/reverse?lat=${spot.lat.toFixed(6)}&lng=${spot.lng.toFixed(6)}`,
      );
      if (n === asked.current) setNamed(found);
    } catch (e) {
      if (n === asked.current) setProblem({ text: errorMessage(e), retry: true });
    } finally {
      if (n === asked.current) {
        asking.current = null;
        setLooking(false);
      }
    }
  };

  /** The spot the map stopped at: named already, being looked up, or to be looked up once the map stays still. */
  const settle = (spot: Spot) => {
    clearTimeout(timer.current);
    if (placeAtPin(named, spot)) return;
    if (asking.current && distanceMeters(asking.current, spot) < SAME_SPOT_METERS) return;
    timer.current = setTimeout(() => void lookUp(spot), SETTLE_MS);
  };

  // Opened with only a point: its address straight away, without waiting for the map to say where it is.
  useEffect(() => {
    // Once, for the point the screen opened at.
    settle(first);
  }, []);

  const toPhone = async () => {
    setLocating(true);
    const at = await location.locate();
    setLocating(false);
    if (at) map.current?.moveTo(at);
    else {
      setProblem({
        text: "Couldn't get your location. Allow location for Jiffo in your phone's Settings, or move the map to the spot.",
        retry: false,
      });
    }
  };

  const confirm = () => {
    if (!chosen?.stateCode || moving || looking) return;
    update({ [field]: chosen });
    // Back past the place search to the errand.
    router.dismissTo('/plan');
  };

  const outside = !!chosen && !chosen.stateCode && !moving && !looking;
  return (
    <View style={[styles.fill, { backgroundColor: c.bg }]}>
      <View style={styles.fill}>
        <JiffoMap
          ref={map}
          pins={[]}
          center={first}
          closeUp
          showsUser={!!location.coords}
          insets={{ top: 0, bottom: 0 }}
          onMoveStart={() => {
            clearTimeout(timer.current);
            setMoving(true);
          }}
          onMoveEnd={(middle) => {
            setMoving(false);
            setPin(middle);
            settle(middle);
          }}
        />
        <MiddlePin lifted={moving} />
        <Fab icon="back" label="Back" onPress={goBack} style={{ top: insets.top + 12, left: 16 }} />
        <View pointerEvents="none" style={[styles.hintRow, { top: insets.top + 14 }]}>
          <FloatPill label="Move the map to put the pin on the exact spot" style={styles.inPlace}>
            <Text variant="note">Move the map to the exact spot</Text>
          </FloatPill>
        </View>
        <Fab
          icon="locate"
          label={locating ? 'Finding your location' : 'Go to my location'}
          onPress={toPhone}
          style={styles.locate}
        />
      </View>
      <View style={[styles.card, { backgroundColor: c.surface, boxShadow: sh3, paddingBottom: insets.bottom + 16 }]}>
        <Text variant="note" tone="ink3">
          {TITLES[field]}
        </Text>
        <View accessibilityLiveRegion="polite" style={styles.what}>
          {problem?.retry ? (
            <>
              <Text variant="label">Couldn't find this spot's address</Text>
              <Text variant="small" tone="danger">
                {problem.text}
              </Text>
            </>
          ) : looking || (!chosen && !moving) ? (
            <View style={styles.row}>
              <ActivityIndicator size="small" color={c.ink3} />
              <Text variant="label" tone="ink3">
                Finding the address…
              </Text>
            </View>
          ) : moving || !chosen ? (
            <Text variant="label" tone="ink3">
              Move the map to put the pin on the spot
            </Text>
          ) : (
            <>
              <Text variant="label" numberOfLines={2}>
                {chosen.name}
              </Text>
              <Text variant="small" tone="ink3" numberOfLines={2}>
                {chosen.address}
              </Text>
            </>
          )}
          {problem && !problem.retry ? (
            <Text variant="small" tone="danger">
              {problem.text}
            </Text>
          ) : null}
          {outside ? (
            <Text variant="small" tone="danger">
              Jiffo doesn't work here yet. Move the pin to a place where Jiffo works.
            </Text>
          ) : null}
        </View>
        {problem?.retry ? (
          <Button label="Try again" kind="secondary" onPress={() => void lookUp(pin)} />
        ) : (
          <Button label={CONFIRM[field]} onPress={confirm} disabled={!chosen?.stateCode || moving || looking} />
        )}
      </View>
    </View>
  );
}

/** The pin fixed in the map's middle, whose tip is the spot. It lifts while the map moves under it. */
function MiddlePin({ lifted }: { lifted: boolean }) {
  const c = useColors();
  const lift = useSharedValue(0);
  useEffect(() => {
    lift.value = withTiming(lifted ? -10 : 0, { duration: 140 });
  }, [lifted, lift]);
  const rising = useAnimatedStyle(() => ({ transform: [{ translateY: lift.value }] }));
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no" style={styles.middle}>
      <View style={[styles.shadow, { backgroundColor: c.ink }]} />
      <Animated.View style={[styles.pinBody, rising]}>
        <View style={[styles.head, { backgroundColor: c.ink, borderColor: c.surface }]}>
          <View style={[styles.headDot, { backgroundColor: c.surface }]} />
        </View>
        <View style={[styles.stem, { backgroundColor: c.ink }]} />
      </Animated.View>
    </View>
  );
}

const PIN_HEAD = 30;
const PIN_STEM = 14;

const styles = StyleSheet.create({
  fill: { flex: 1 },
  hintRow: { position: 'absolute', left: 72, right: 72, alignItems: 'center', zIndex: 4 },
  inPlace: { position: 'relative' },
  locate: { right: 16, bottom: 36 },
  // Its bottom middle, the stem's tip, on the map's middle.
  middle: {
    position: 'absolute',
    left: '50%',
    top: '50%',
    width: PIN_HEAD,
    height: PIN_HEAD + PIN_STEM,
    marginLeft: -PIN_HEAD / 2,
    marginTop: -(PIN_HEAD + PIN_STEM),
    alignItems: 'center',
    zIndex: 3,
  },
  pinBody: { alignItems: 'center' },
  head: {
    width: PIN_HEAD,
    height: PIN_HEAD,
    borderRadius: PIN_HEAD / 2,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headDot: { width: 10, height: 10, borderRadius: 5 },
  stem: { width: 3, height: PIN_STEM, borderBottomLeftRadius: 1.5, borderBottomRightRadius: 1.5 },
  shadow: {
    position: 'absolute',
    bottom: -3,
    width: 8,
    height: 6,
    borderRadius: 4,
    opacity: 0.25,
  },
  card: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 20,
    paddingTop: 18,
    gap: 14,
  },
  what: { gap: 4, minHeight: 64 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
});
