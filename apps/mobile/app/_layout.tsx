import { useEffect, useMemo } from 'react';
import { Stack, SplashScreen, ThemeProvider as NavigationThemeProvider } from 'expo-router';
import * as SystemUI from 'expo-system-ui';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import {
  Figtree_400Regular,
  Figtree_500Medium,
  Figtree_600SemiBold,
  Figtree_700Bold,
  Figtree_800ExtraBold,
  useFonts,
} from '@expo-google-fonts/figtree';
import { SessionProvider } from '@/auth/session';
// Defines the agent app's background location task at start-up, as the phone may run it with no screen open.
import '@/agent/background-location';
import { RealtimeProvider } from '@/realtime/realtime';
import { usePushRegistration } from '@/push/push';
import { ThemeProvider, useColors, useScheme } from '@/theme/theme';
import { navigationTheme } from '@/theme/navigation';

SplashScreen.preventAutoHideAsync().catch(() => undefined);

/** Signing in or out swaps one part of the app for the other: a fade, not a screen sliding in. */
const ROOT_SCREENS = { headerShown: false, animation: 'fade' } as const;

function Shell() {
  const colors = useColors();
  const scheme = useScheme();
  usePushRegistration();
  // Every navigator paints this theme's background behind a screen until it has drawn, so none flashes.
  const theme = useMemo(() => navigationTheme(scheme), [scheme]);
  // The window behind everything, shown where nothing has drawn yet (a screen fading, the keyboard opening):
  // the theme's background, not the phone's white.
  useEffect(() => {
    SystemUI.setBackgroundColorAsync(colors.bg).catch(() => undefined);
  }, [colors.bg]);
  return (
    <NavigationThemeProvider value={theme}>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      <Stack screenOptions={ROOT_SCREENS} />
    </NavigationThemeProvider>
  );
}

export default function RootLayout() {
  const [fontsLoaded] = useFonts({
    Figtree_400Regular,
    Figtree_500Medium,
    Figtree_600SemiBold,
    Figtree_700Bold,
    Figtree_800ExtraBold,
  });
  useEffect(() => {
    if (fontsLoaded) SplashScreen.hideAsync().catch(() => undefined);
  }, [fontsLoaded]);
  if (!fontsLoaded) return null;
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <SessionProvider>
          <RealtimeProvider>
            <Shell />
          </RealtimeProvider>
        </SessionProvider>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
