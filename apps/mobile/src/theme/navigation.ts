import type { NativeStackNavigationOptions, Theme } from 'expo-router';
import { dark, fonts, light } from './tokens';

/**
 * Jiffo's colours for the navigators. A navigator paints its theme's background behind each screen, and that is
 * what shows while a screen slides in, before it has drawn: left at React Navigation's default (light grey,
 * even in dark mode), every screen opened with a flash of it.
 */
export function navigationTheme(scheme: 'light' | 'dark'): Theme {
  const c = scheme === 'dark' ? dark : light;
  return {
    dark: scheme === 'dark',
    colors: {
      primary: c.brand,
      background: c.bg,
      card: c.surface,
      text: c.ink,
      border: c.line,
      notification: c.danger,
    },
    fonts: {
      regular: { fontFamily: fonts.regular, fontWeight: '400' },
      medium: { fontFamily: fonts.medium, fontWeight: '500' },
      bold: { fontFamily: fonts.semibold, fontWeight: '600' },
      heavy: { fontFamily: fonts.bold, fontWeight: '700' },
    },
  };
}

type Platform = 'android' | 'ios' | 'web' | 'windows' | 'macos';

/**
 * A stack's screens: no header (each screen draws its own), and one way of opening, a slide in from the side.
 * Android's own default fades up from the bottom; iOS keeps its native push, which the swipe back follows.
 */
export const stackScreens = (os: Platform): NativeStackNavigationOptions => ({
  headerShown: false,
  animation: os === 'android' ? 'slide_from_right' : 'default',
});

/** A screen opened over the others: it slides up from the bottom (iOS presents its own sheet). */
export const modalScreen = (os: Platform): NativeStackNavigationOptions =>
  os === 'android' ? { presentation: 'modal', animation: 'slide_from_bottom' } : { presentation: 'modal' };

/**
 * A map opened over the others, to choose a spot on: the whole screen on iOS, whose own sheet would follow the
 * map's drags down and close; on Android, a modal as any other.
 */
export const mapScreen = (os: Platform): NativeStackNavigationOptions =>
  os === 'ios' ? { presentation: 'fullScreenModal' } : modalScreen(os);
