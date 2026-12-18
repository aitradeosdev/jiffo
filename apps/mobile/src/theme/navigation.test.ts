import { describe, expect, it } from 'vitest';
import appConfig from '../../app.config';
import pkg from '../../package.json';
import { mapScreen, modalScreen, navigationTheme, stackScreens } from './navigation';
import { dark, fonts, light } from './tokens';

// What a navigator paints behind a screen while it slides in, before the screen has drawn: it must be the
// screen's own background, or the gap shows as a flash (light grey on white, or bright on dark).
describe('the navigation theme', () => {
  it("paints behind screens with Jiffo's background, in light and dark", () => {
    for (const [scheme, palette] of [
      ['light', light],
      ['dark', dark],
    ] as const) {
      const theme = navigationTheme(scheme);
      expect(theme.dark).toBe(scheme === 'dark');
      expect(theme.colors).toEqual({
        primary: palette.brand,
        background: palette.bg,
        card: palette.surface,
        text: palette.ink,
        border: palette.line,
        notification: palette.danger,
      });
    }
  });

  it("uses Jiffo's typeface", () => {
    const theme = navigationTheme('light');
    expect(Object.values(theme.fonts).map((f) => f.fontFamily)).toEqual([
      fonts.regular,
      fonts.medium,
      fonts.semibold,
      fonts.bold,
    ]);
  });
});

describe('screen transitions', () => {
  it('slide a new screen in from the side, the same way everywhere, with no header', () => {
    expect(stackScreens('android')).toEqual({ headerShown: false, animation: 'slide_from_right' });
    // iOS keeps its own push, which the swipe back follows.
    expect(stackScreens('ios')).toEqual({ headerShown: false, animation: 'default' });
  });

  it('slide a modal up from the bottom', () => {
    expect(modalScreen('android')).toEqual({ presentation: 'modal', animation: 'slide_from_bottom' });
    expect(modalScreen('ios')).toEqual({ presentation: 'modal' });
  });

  it("open a map over the whole screen, so moving the map never pulls an iPhone's sheet down", () => {
    expect(mapScreen('android')).toEqual({ presentation: 'modal', animation: 'slide_from_bottom' });
    expect(mapScreen('ios')).toEqual({ presentation: 'fullScreenModal' });
  });
});

describe('the window behind the screens', () => {
  it("is the app's background, which Android sets only with expo-system-ui", () => {
    const config = appConfig({ config: {} } as Parameters<typeof appConfig>[0]);
    // Light until the app starts, which then sets the colour of the theme the phone is in.
    expect(config.backgroundColor).toBe(light.bg);
    expect(config.userInterfaceStyle).toBe('automatic');
    expect(pkg.dependencies).toHaveProperty('expo-system-ui');
  });
});
