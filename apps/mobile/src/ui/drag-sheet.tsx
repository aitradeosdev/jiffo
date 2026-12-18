import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from 'react';
import { Platform, StyleSheet, View, type AccessibilityActionEvent } from 'react-native';
import { GestureDetector, useNativeGesture, usePanGesture, useTapGesture } from 'react-native-gesture-handler';
import Animated, {
  SnappySpringConfig,
  clamp,
  scrollTo,
  useAnimatedRef,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useColors } from '../theme/theme';
import { useShadows } from './floating';
import {
  dragMovesSheet,
  frame,
  highest,
  lowest,
  restOf,
  settleAt,
  sheetStops,
  stopFor,
  type Rest,
} from './sheet-stops';

/** The row at the top holding the grab handle; the content starts below it. */
const HANDLE_ROW = 30;

/** What a screen reader says about how far the sheet is open. */
const OPEN: Record<Rest, string> = {
  low: 'Map mostly showing',
  middle: 'Half open',
  high: 'Fully open',
};

/** The web build, where a press is a click in the page rather than a touch the drag can cancel. */
const WEB = Platform.OS === 'web';

/** While a finger is on the sheet: nothing yet, moving the sheet, or scrolling its list. */
const IDLE = 0;
const MOVING = 1;
const SCROLLING = 2;

/**
 * The sheet over the home screen's map, which a person drags up or down to see more of the map or more of
 * the list. It rests at one of a few stops (see sheet-stops.ts) and springs to the nearest, or to the next
 * one when flicked. Its list scrolls only when the sheet is fully open; dragging down from the list's start
 * then lowers the sheet again. Tapping the handle moves it up a stop, and from the top back to the lowest.
 */
export function DragSheet({
  children,
  area,
  room,
  shown,
  onRest,
  label,
}: {
  children: ReactNode;
  /** The height the sheet sits at the bottom of: the screen above the tabs. */
  area: number;
  /** The most of that the sheet may cover. */
  room: number;
  /** How many points of the sheet show, kept up to date as it moves, for things that follow it. */
  shown: SharedValue<number>;
  /** Called with the height the sheet came to rest at. */
  onRest?: (height: number) => void;
  /** What the handle is called for a screen reader. */
  label: string;
}) {
  const c = useColors();
  const { sh3 } = useShadows();
  const [content, setContent] = useState(0);
  const [rest, setRest] = useState<Rest>('middle');
  const [restingAt, setRestingAt] = useState(0);
  const stops = useMemo(() => (content ? sheetStops(area, room, HANDLE_ROW + content) : []), [area, room, content]);
  const top = highest(stops);

  // The same, for the UI thread, which runs the drag.
  const stopsNow = useSharedValue<number[]>([]);
  const height = useSharedValue(0);
  const mode = useSharedValue(IDLE);
  const from = useSharedValue(0);
  const listY = useSharedValue(0);
  const list = useAnimatedRef<Animated.ScrollView>();
  // Where the sheet is going, so a change in its content only moves it when the stop itself changed.
  const target = useRef<number | null>(null);
  // On phones the gesture library cancels a press in the list once a drag takes over. The web build's
  // presses are clicks it can't cancel, and the list moves with the pointer, so the click that ends a drag
  // lands on what was under it: clicks are dropped from the drag's start until just after it ends.
  const body = useRef<ComponentRef<typeof View>>(null);
  const holding = useRef(false);
  const holdPresses = useCallback(() => {
    holding.current = true;
  }, []);
  useEffect(() => {
    const node = body.current as unknown as HTMLElement | null;
    if (!WEB || !node) return;
    const drop = (e: Event) => {
      if (!holding.current) return;
      e.stopPropagation();
      e.preventDefault();
    };
    node.addEventListener('click', drop, true);
    return () => node.removeEventListener('click', drop, true);
  }, []);

  const arrived = useCallback(
    (to: number) => {
      target.current = to;
      setRestingAt(to);
      onRest?.(to);
    },
    [onRest],
  );
  // A person moved it: the stop they left it at is the one kept from now on. Below the top the list can't
  // scroll, so it goes back to its start.
  const chosen = useCallback(
    (to: number, at: readonly number[]) => {
      arrived(to);
      setRest((before) => restOf(to, at, before));
      if (to < highest(at)) list.current?.scrollTo({ y: 0, animated: true });
      if (holding.current) setTimeout(() => (holding.current = false), 100);
    },
    [arrived, list],
  );

  // Place the sheet once its content is measured, without sliding in, and keep it at the stop the person
  // chose as the content or screen changes (an errand appearing, the list loading).
  useEffect(() => {
    if (!stops.length) return;
    stopsNow.value = stops;
    height.value = top;
    if (mode.value === MOVING) return;
    const to = stopFor(rest, stops, area);
    if (to === target.current) return;
    shown.value = target.current === null ? to : withTiming(to, { duration: 220 });
    arrived(to);
  }, [stops, top, rest, area, shown, stopsNow, height, mode, arrived]);

  const moveTo = (to: number) => {
    if (to === restingAt) return;
    shown.value = withSpring(to, SnappySpringConfig);
    chosen(to, stops);
  };
  const step = (by: 1 | -1) => {
    const i = stops.indexOf(restingAt);
    const next = stops[Math.min(stops.length - 1, Math.max(0, (i < 0 ? 0 : i) + by))];
    if (next !== undefined) moveTo(next);
  };
  const cycle = () => (restingAt >= top ? moveTo(lowest(stops)) : step(1));
  const onAction = (e: AccessibilityActionEvent) => {
    if (e.nativeEvent.actionName === 'increment') step(1);
    else if (e.nativeEvent.actionName === 'decrement') step(-1);
    else if (e.nativeEvent.actionName === 'activate') cycle();
  };

  // The list's own scrolling, which runs alongside the drag below.
  const scrolling = useNativeGesture({ disableReanimated: true });
  const drag = usePanGesture({
    simultaneousWith: scrolling,
    activeOffsetY: [-6, 6],
    failOffsetX: [-24, 24],
    onActivate: (e) => {
      const moves = dragMovesSheet({
        open: shown.value >= highest(stopsNow.value) - 1,
        // Where the finger went down, in the sheet.
        onHandle: e.y - e.translationY < HANDLE_ROW,
        listY: listY.value,
        dy: e.translationY,
      });
      mode.value = moves ? MOVING : SCROLLING;
      from.value = shown.value;
      if (moves && WEB) scheduleOnRN(holdPresses);
    },
    onUpdate: (e) => {
      if (mode.value !== MOVING) return;
      const at = stopsNow.value;
      shown.value = clamp(from.value - e.translationY, lowest(at), highest(at));
    },
    onDeactivate: (e) => {
      if (mode.value !== MOVING) return;
      const at = stopsNow.value;
      const to = settleAt(shown.value, -e.velocityY, at);
      shown.value = withSpring(to, { ...SnappySpringConfig, velocity: -e.velocityY });
      scheduleOnRN(chosen, to, at);
    },
    onFinalize: () => {
      mode.value = IDLE;
    },
  });

  // A tap on the handle: a gesture rather than a button, so the drag cancels it on every platform. The handle
  // moves with the finger, and the web build's buttons took the end of a drag for a tap.
  const tap = useTapGesture({
    runOnJS: true,
    onActivate: () => cycle(),
  });

  const onScroll = useAnimatedScrollHandler({
    onScroll: (e) => {
      // While the sheet moves, its list holds still.
      if (mode.value === MOVING) scrollTo(list, 0, listY.value, false);
      else listY.value = e.contentOffset.y;
    },
  });

  const placed = useAnimatedStyle(() => {
    const f = frame(height.value, shown.value);
    return { height: f.height, transform: [{ translateY: f.offset }] };
  });

  return (
    <GestureDetector gesture={drag}>
      <Animated.View style={[styles.sheet, { backgroundColor: c.surface, boxShadow: sh3 }, placed]}>
        <GestureDetector gesture={tap}>
          <View
            accessible
            accessibilityRole="adjustable"
            accessibilityLabel={label}
            accessibilityValue={{ text: OPEN[rest] }}
            accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }, { name: 'activate' }]}
            onAccessibilityAction={onAction}
            style={styles.grab}
          >
            <View style={[styles.handle, { backgroundColor: c.surface3 }]} />
          </View>
        </GestureDetector>
        <GestureDetector gesture={scrolling}>
          <Animated.ScrollView
            ref={list}
            onScroll={onScroll}
            scrollEventThrottle={16}
            scrollEnabled={stops.length > 0 && restingAt >= top}
            onContentSizeChange={(_, h) => setContent(h)}
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            bounces={false}
            overScrollMode="never"
          >
            <View ref={body} style={styles.body}>
              {children}
            </View>
          </Animated.ScrollView>
        </GestureDetector>
      </Animated.View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 3,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
  },
  grab: { height: HANDLE_ROW, paddingTop: 10, alignItems: 'center' },
  handle: { width: 36, height: 4, borderRadius: 2 },
  content: { paddingHorizontal: 16, paddingBottom: 18 },
  body: { gap: 16 },
});
