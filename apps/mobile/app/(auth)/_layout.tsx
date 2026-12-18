import { Platform } from 'react-native';
import { Redirect, Stack } from 'expo-router';
import { useSession } from '@/auth/session';
import { stackScreens } from '@/theme/navigation';

const SCREENS = stackScreens(Platform.OS);

/** Sign-in screens. Someone already signed in goes straight to the app. */
export default function AuthLayout() {
  const { status } = useSession();
  if (status === 'signedIn') return <Redirect href="/home" />;
  return <Stack screenOptions={SCREENS} />;
}
