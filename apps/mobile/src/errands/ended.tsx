import { StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { goBack } from '@/nav';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { IconCircle } from '@/ui/parts';
import { PageFooter, PageHeader } from '@/ui/floating';
import { useDraft } from './draft';
import { pastPlace } from './past';
import type { ErrandView, PlacePick } from './types';

/** A cancelled errand, or one no agent took: what happened to the money, and a quick way to try again. */
export function EndedErrand({ errand }: { errand: ErrandView }) {
  const c = useColors();
  const { reset } = useDraft();
  const expired = errand.status === 'expired';
  // Checked again when the errand is priced: an area may have been switched off since.
  const place = (kind: 'pickup' | 'stop' | 'dropoff'): PlacePick | null => {
    const s = errand.stops.find((x) => x.kind === kind);
    return s ? pastPlace(s, `errand:${errand.id}:${s.seq}`) : null;
  };
  const again = () => {
    reset({
      categoryKey: errand.categoryKey,
      description: errand.description,
      buy: errand.buy,
      pickup: place('pickup'),
      stop: place('stop'),
      dropoff: place('dropoff'),
    });
    router.replace('/plan');
  };
  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: c.surface }]} edges={['top', 'bottom']}>
      <PageHeader title="" onBack={goBack} />
      <View style={styles.body}>
        <IconCircle icon={expired ? 'clock' : 'x'} size={64} />
        <Text variant="title" accessibilityRole="header" style={{ textAlign: 'center' }}>
          {expired ? 'No agent took it in time' : 'Errand cancelled'}
        </Text>
        <Text variant="sub" tone="ink3" style={{ textAlign: 'center' }}>
          {errand.payWith === 'card'
            ? expired
              ? 'Anything charged to your card goes back to it. Try again, maybe with a higher fee.'
              : 'Anything charged to your card goes back to it. Your bank may take a few days to show it.'
            : errand.payWith === 'transfer' || errand.payWith === 'ussd'
              ? expired
                ? 'Anything you paid goes back to the account you paid from. Try again, maybe with a higher fee.'
                : 'Anything you paid goes back to the account you paid from. It may take a few days to show.'
              : expired
                ? 'Nothing was held from your wallet. Try again, maybe with a higher fee.'
                : 'Anything that was held went back to your wallet.'}
        </Text>
        <Text tone="ink2" style={{ textAlign: 'center' }} numberOfLines={3}>
          {errand.description}
        </Text>
      </View>
      <PageFooter>
        <View style={{ gap: 8 }}>
          <Button label="Request it again" onPress={again} />
          <Button kind="plain" label="Back to home" onPress={() => router.replace('/home')} />
        </View>
      </PageFooter>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  body: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingHorizontal: 24 },
});
