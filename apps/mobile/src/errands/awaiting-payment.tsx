import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSession } from '@/auth/session';
import { errorMessage } from '@/api/client';
import { useCountryConfig } from '@/api/useCountryConfig';
import { useResource } from '@/api/useResource';
import { naira } from '@/money';
import { goBack } from '@/nav';
import { CardPicker } from '@/payments/card-picker';
import { cardLabel, type SavedCard } from '@/payments/cards';
import { bankStepOf, bankStepText, cardDeclined, payableCards, waitText } from '@/payments/errand-pay';
import { useBankStep } from '@/payments/use-bank-step';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { Fab, Sheet } from '@/ui/floating';
import { IconCircle, List, Row } from '@/ui/parts';
import { JiffoMap } from '@/ui/map/map';
import type { MapPin } from '@/ui/map/types';
import type { ErrandView } from './types';

/**
 * An errand paid by card whose card couldn't be charged as an agent accepted it: off the board until the customer
 * pays, and closed by itself if they don't in time. Paid with its card or another, through the bank's own page
 * when the bank asks.
 */
export function AwaitingPayment({
  errand,
  onPaid,
  onCancel,
  cancelling,
  error,
}: {
  errand: ErrandView;
  /** The errand as the API has it once paid: back with agents. */
  onPaid: (errand: ErrandView) => void;
  onCancel?: () => void;
  cancelling: boolean;
  error: string | null;
}) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  const { api } = useSession();
  const { config } = useCountryConfig();
  const bankStep = useBankStep();
  const cards = useResource<{ cards: SavedCard[] }>('/v1/payment-methods');
  const [picked, setPicked] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sheetHeight, setSheetHeight] = useState(0);

  const usable = payableCards(cards.data?.cards ?? []);
  // The card picked, else the errand's own while it still works, else the default.
  const card = usable.find((k) => k.id === (picked ?? errand.card?.id)) ?? usable[0] ?? null;
  const totalKobo = errand.feeKobo + errand.serviceFeeKobo;
  const waitMinutes = config?.settings.timers.paymentWaitMinutes ?? 60;
  const pickup = errand.stops.find((s) => s.kind === 'pickup');
  const pins: MapPin[] = pickup ? [{ key: 'pickup', kind: 'pick', lat: pickup.lat, lng: pickup.lng }] : [];

  const pay = async () => {
    if (!card || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      try {
        onPaid(await api.post<ErrandView>(`/v1/errands/${errand.id}/pay`, { cardId: card.id }));
      } catch (e) {
        const step = bankStepOf(e);
        if (!step) throw e;
        const result = await bankStep(errand.id, step);
        if (result !== 'paid') {
          setProblem(bankStepText(result));
          return;
        }
        // Paid: the errand is back with agents.
        onPaid(await api.get<ErrandView>(`/v1/errands/${errand.id}`));
      }
    } catch (e) {
      setProblem(errorMessage(e));
      if (cardDeclined(e)) cards.reload();
    } finally {
      setBusy(false);
    }
  };

  const message = problem ?? error;
  return (
    <View style={[styles.fill, { backgroundColor: c.bg }]}>
      <JiffoMap pins={pins} interactive={false} insets={{ top: insets.top + 70, bottom: sheetHeight }} />
      <Fab icon="back" label="Back to home" onPress={goBack} style={{ top: insets.top + 14, left: 16 }} />
      <Sheet onHeight={setSheetHeight} handle={false}>
        <View style={{ gap: 4 }}>
          <Text variant="heading" accessibilityRole="header" accessibilityLiveRegion="polite">
            Payment needed
          </Text>
          <Text variant="sub" tone="ink3">
            Your card couldn&apos;t be charged when an agent accepted, so agents can&apos;t see your errand. Pay to send
            it to them again. If it isn&apos;t paid within {waitText(waitMinutes)}, it closes.
          </Text>
        </View>
        <List>
          {card ? (
            <Row
              icon="paycard"
              title={cardLabel(card)}
              subtitle={usable.length > 1 ? 'Tap to use another card' : 'Or add another card'}
              onPress={() => setPicking(true)}
            />
          ) : cards.data ? (
            <Row
              icon="paycard"
              title="No card to pay with"
              subtitle="Add a debit card to pay for this errand"
              onPress={() => router.push('/payment-methods')}
            />
          ) : (
            <Row iconNode={<IconCircle icon="paycard" />} title="Your cards" subtitle={cards.error ?? 'Loading…'} />
          )}
        </List>
        {message ? (
          <Text tone="danger" accessibilityLiveRegion="polite">
            {message}
          </Text>
        ) : null}
        {card ? (
          <Button label={`Pay ${naira(totalKobo)}`} onPress={pay} loading={busy} disabled={cancelling} />
        ) : cards.data ? (
          <Button label="Add a card" onPress={() => router.push('/payment-methods')} />
        ) : cards.error ? (
          <Button label="Try again" onPress={() => cards.reload()} />
        ) : null}
        {onCancel ? (
          <Button kind="plain" label="Cancel request" onPress={onCancel} loading={cancelling} disabled={busy} />
        ) : null}
      </Sheet>
      <CardPicker
        visible={picking}
        onClose={() => setPicking(false)}
        cards={cards.data?.cards ?? []}
        selected={card?.id ?? null}
        onPick={(id) => {
          setPicked(id);
          setProblem(null);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
