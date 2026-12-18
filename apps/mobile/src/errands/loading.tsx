import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { goBack } from '../nav';
import { useColors } from '../theme/theme';
import { Fab } from '../ui/floating';
import { Button, Text } from '../ui/kit';

/**
 * An errand's page while the errand loads: its background and back button from the first frame, so the page
 * opens as itself rather than a blank, and a way back, or to try again, if it can't load.
 */
export function ErrandLoading({
  error,
  retry,
  backLabel,
}: {
  error?: string | null;
  retry: () => unknown;
  backLabel: string;
}) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.fill, { backgroundColor: c.bg }]}>
      <Fab icon="back" label={backLabel} onPress={goBack} style={{ top: insets.top + 14, left: 16 }} />
      <View style={styles.center} accessibilityLiveRegion="polite">
        {error ? (
          <>
            <Text tone="danger" style={styles.message}>
              {error}
            </Text>
            <Button kind="secondary" small label="Try again" onPress={() => void retry()} />
          </>
        ) : (
          <ActivityIndicator color={c.ink3} accessibilityLabel="Loading the errand" />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  message: { textAlign: 'center' },
});
