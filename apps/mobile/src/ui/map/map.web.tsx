import { useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { PanResponder, Pressable, StyleSheet, View } from 'react-native';
import Svg, { Path, Polyline, Rect } from 'react-native-svg';
import { useScheme } from '../../theme/theme';
import { MAP_COLORS, type MapColors } from './palette';
import { MapPinView } from './pins';
import {
  DEFAULT_CENTER,
  pointsDown,
  routeOf,
  type MapHandle,
  type MapPin,
  type MapPoint,
  type MapProps,
} from './types';

const EDGE = 56;
/** Metres a pixel of the drawn streets stands for while choosing a spot: about a street-level map's. */
const METERS_PER_PX = 1.2;
/** Metres in a degree of latitude. */
const METERS_PER_DEGREE = 111_195;

/** A seeded random source, so the drawn streets stay put between renders. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Streets, blocks and parks drawn to fill the view: a stand-in for the real map on the web build. */
function Streets({ w, h, m }: { w: number; h: number; m: MapColors }) {
  const shapes = useMemo(() => {
    const r = rng(20261112);
    const blocks: Array<{ x: number; y: number; w: number; h: number; park: boolean }> = [];
    for (let y = 8; y < h; y += 46 + r() * 20) {
      for (let x = 8; x < w; x += 52 + r() * 26) {
        if (r() < 0.55) blocks.push({ x, y, w: 26 + r() * 22, h: 18 + r() * 16, park: r() < 0.08 });
      }
    }
    const wave = (y0: number, amp: number, k: number) => {
      let d = `M -20 ${y0}`;
      for (let x = 0; x <= w + 40; x += 20) d += ` L ${x} ${(y0 + amp * Math.sin(x / 140 + k)).toFixed(1)}`;
      return d;
    };
    const streets: string[] = [];
    for (let y = 30; y < h; y += 44 + r() * 22) streets.push(wave(y, 6 + r() * 6, r() * 6));
    for (let x = 24; x < w; x += 56 + r() * 30) {
      const lean = (r() - 0.5) * 60;
      streets.push(`M ${x} -20 Q ${x + lean} ${h / 2} ${x - lean / 2} ${h + 20}`);
    }
    return {
      blocks,
      streets,
      primary: `M ${w * 0.62} -20 C ${w * 0.5} ${h * 0.3}, ${w * 0.7} ${h * 0.6}, ${w * 0.56} ${h + 20}`,
      motor: wave(h * 0.72, 14, 1.3),
      water: `M -20 -20 L ${w + 20} -20 L ${w + 20} ${h * 0.07} ${Array.from({ length: 12 }, (_, i) => {
        const x = w + 20 - ((w + 40) / 11) * i;
        return `L ${x.toFixed(1)} ${(h * 0.07 + 10 * Math.sin(x / 90)).toFixed(1)}`;
      }).join(' ')} Z`,
    };
  }, [w, h]);
  return (
    <Svg width={w} height={h} style={StyleSheet.absoluteFill}>
      <Rect x={0} y={0} width={w} height={h} fill={m.land} />
      {shapes.blocks.map((b, i) => (
        <Rect key={i} x={b.x} y={b.y} width={b.w} height={b.h} rx={3} fill={b.park ? m.park : m.building} />
      ))}
      <Path d={shapes.water} fill={m.water} />
      {shapes.streets.map((d, i) => (
        <Path key={`e${i}`} d={d} stroke={m.roadEdge} strokeWidth={6} fill="none" />
      ))}
      {shapes.streets.map((d, i) => (
        <Path key={`s${i}`} d={d} stroke={m.road} strokeWidth={4.5} fill="none" />
      ))}
      <Path d={shapes.primary} stroke={m.primaryEdge} strokeWidth={10} fill="none" />
      <Path d={shapes.primary} stroke={m.primary} strokeWidth={7.5} fill="none" />
      <Path d={shapes.motor} stroke={m.motorEdge} strokeWidth={14} fill="none" />
      <Path d={shapes.motor} stroke={m.motor} strokeWidth={11} fill="none" />
    </Svg>
  );
}

/** Places the pins inside the free area, keeping their real layout (an equirectangular projection). */
function project(pins: MapPin[], w: number, h: number, insets: { top: number; bottom: number }) {
  if (!pins.length) return [];
  const lat0 = pins.reduce((s, p) => s + p.lat, 0) / pins.length;
  const k = Math.cos((lat0 * Math.PI) / 180);
  const xs = pins.map((p) => p.lng * k);
  const ys = pins.map((p) => -p.lat);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const left = EDGE;
  const top = insets.top + EDGE;
  const aw = Math.max(40, w - 2 * EDGE);
  const ah = Math.max(40, h - insets.top - insets.bottom - 2 * EDGE);
  const span = Math.max(x1 - x0, y1 - y0) || 1;
  const scale = x1 - x0 || y1 - y0 ? Math.min(aw / (x1 - x0 || span), ah / (y1 - y0 || span)) : 0;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  return pins.map((p, i) => ({
    pin: p,
    x: left + aw / 2 + ((xs[i] ?? cx) - cx) * scale,
    y: top + ah / 2 + ((ys[i] ?? cy) - cy) * scale,
  }));
}

/** The middle after the drawing moved by (dx, dy) pixels: the map moves one way, its middle the other. */
function movedBy(from: MapPoint, dx: number, dy: number): MapPoint {
  const lat = from.lat + (dy * METERS_PER_PX) / METERS_PER_DEGREE;
  const lng = from.lng - (dx * METERS_PER_PX) / (METERS_PER_DEGREE * Math.cos((from.lat * Math.PI) / 180));
  return { lat, lng };
}

/**
 * The web build's map: drawn streets with the real pins on top. Phones use react-native-maps. Choosing a spot, the
 * streets drag, and the middle moves with them, so the screens around it can be tried in a browser.
 */
export function JiffoMap({
  pins,
  showRoute,
  insets,
  center,
  style,
  ref,
  onMoveStart,
  onMoveEnd,
}: MapProps & { ref?: Ref<MapHandle> }) {
  const scheme = useScheme();
  const m = MAP_COLORS[scheme];
  const [size, setSize] = useState({ w: 0, h: 0 });
  const picking = !!(onMoveStart || onMoveEnd);
  // Read by the drag, which is made once: a new one mid-drag would lose how far it had gone.
  const told = useRef({ onMoveStart, onMoveEnd });
  told.current = { onMoveStart, onMoveEnd };
  const middle = useRef<MapPoint>(center ?? DEFAULT_CENTER);
  // How far the streets are drawn from where they started, and how far before this drag.
  const [shift, setShift] = useState({ x: 0, y: 0 });
  const before = useRef({ x: 0, y: 0 });
  const drag = useMemo(() => {
    const end = (dx: number, dy: number) => {
      middle.current = movedBy(middle.current, dx, dy);
      before.current = { x: before.current.x + dx, y: before.current.y + dy };
      told.current.onMoveEnd?.(middle.current);
    };
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => told.current.onMoveStart?.(),
      onPanResponderMove: (_, g) => setShift({ x: before.current.x + g.dx, y: before.current.y + g.dy }),
      onPanResponderRelease: (_, g) => end(g.dx, g.dy),
      onPanResponderTerminate: (_, g) => end(g.dx, g.dy),
    });
  }, []);
  // As the phones' maps do once first drawn.
  useEffect(() => {
    if (picking) told.current.onMoveEnd?.(middle.current);
  }, [picking]);
  useImperativeHandle(ref, () => ({
    recenter: () => undefined,
    moveTo: (p) => {
      told.current.onMoveStart?.();
      middle.current = p;
      before.current = { x: 0, y: 0 };
      setShift({ x: 0, y: 0 });
      setTimeout(() => told.current.onMoveEnd?.(p), 300);
    },
  }));
  const placed = project(pins, size.w, size.h, insets);
  const route = showRoute ? routeOf(pins) : [];
  const line = route
    .map((p) => placed.find((q) => q.pin.key === p.key))
    .filter((q): q is NonNullable<typeof q> => !!q)
    .map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`)
    .join(' ');
  return (
    <View
      style={[StyleSheet.absoluteFill, style]}
      onLayout={(e) => setSize({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      {...(picking ? drag.panHandlers : {})}
    >
      {size.w && picking ? (
        // Drawn three times the size around the view, so a drag shows more streets rather than an edge.
        <View
          style={[
            styles.streets,
            {
              left: -size.w,
              top: -size.h,
              width: size.w * 3,
              height: size.h * 3,
              transform: [
                { translateX: Math.max(-size.w, Math.min(size.w, shift.x)) },
                { translateY: Math.max(-size.h, Math.min(size.h, shift.y)) },
              ],
            },
          ]}
        >
          <Streets w={size.w * 3} h={size.h * 3} m={m} />
        </View>
      ) : size.w ? (
        <Streets w={size.w} h={size.h} m={m} />
      ) : null}
      {route.length > 1 && size.w ? (
        <Svg width={size.w} height={size.h} style={StyleSheet.absoluteFill}>
          <Polyline
            points={line}
            stroke={m.routeEdge}
            strokeWidth={8}
            fill="none"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <Polyline
            points={line}
            stroke={m.route}
            strokeWidth={4}
            fill="none"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        </Svg>
      ) : null}
      {placed.map(({ pin, x, y }) => (
        <Pressable
          key={pin.key}
          disabled={!pin.onPress}
          onPress={pin.onPress}
          accessibilityRole={pin.onPress ? 'button' : undefined}
          accessibilityLabel={pin.label}
          style={[styles.pin, { left: x, top: y }, pointsDown(pin.kind) && styles.down]}
        >
          <MapPinView kind={pin.kind} label={pin.label} radar={pin.radar} />
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  streets: { position: 'absolute' },
  pin: { position: 'absolute', transform: [{ translateX: '-50%' }, { translateY: '-50%' }] },
  down: { transform: [{ translateX: '-50%' }, { translateY: '-95%' }] },
});
