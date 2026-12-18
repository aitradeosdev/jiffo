import { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSession } from '@/auth/session';
import { errorMessage } from '@/api/client';
import { useCountryConfig } from '@/api/useCountryConfig';
import { useResource } from '@/api/useResource';
import { naira } from '@/money';
import { goBack } from '@/nav';
import { paymentOutcome, type UssdBank } from '@/payments/bank-pay';
import { BankPaymentCard } from '@/payments/bank-payment-card';
import { CardPicker, CardsNotLoaded } from '@/payments/card-picker';
import { cardLabel, type SavedCard } from '@/payments/cards';
import { bankStepOf, bankStepText, cardDeclined, payableCards, waitText } from '@/payments/errand-pay';
import { UssdBankPicker } from '@/payments/ussd-bank-picker';
import { useBankStep } from '@/payments/use-bank-step';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { Fab, Sheet } from '@/ui/floating';
import { IconCircle, List, Row } from '@/ui/parts';
import { JiffoMap } from '@/ui/map/map';
import type { MapPin } from '@/ui/map/types';
import type { ErrandView } from './types';

/** What the customer can choose to pay with here. */
type Way = { kind: 'card'; card: SavedCard } | { kind: 'transfer' } | { kind: 'ussd' };

/**
 * An errand waiting for its payment before agents see it: sent to be paid by bank transfer or USSD, or paid by card
 * and the card couldn't be charged as an agent accepted. Closed by itself if not paid in time. Paid by card (through
 * the bank's own page when the bank asks), or from the bank: then it shows the account number or code until the
 * money is in.
 */
export function AwaitingPayment({
  errand,
  onPaid,
  onCancel,
  cancelling,
  error,
}: {
  errand: ErrandView;
  /** The errand as the API has it after paying: back with agents, or showing how to pay from the bank. */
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
  /** A card's id, 'transfer' or 'ussd', once the customer picks one. */
  const [picked, setPicked] = useState<string | null>(null);
  const [bank, setBank] = useState<UssdBank | null>(null);
  const [picking, setPicking] = useState<'way' | 'bank' | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sheetHeight, setSheetHeight] = useState(0);
  const [areaHeight, setAreaHeight] = useState(0);

  const usable = payableCards(cards.data?.cards ?? []);
  const waiting = errand.payment ?? null;
  // The way picked, else the payment waiting, else the way the errand was sent to be paid: its card while it still
  // works, else the default.
  const choice = picked ?? waiting?.method ?? errand.payWith ?? null;
  const card =
    choice === 'transfer' || choice === 'ussd'
      ? null
      : (usable.find((k) => k.id === (choice === 'card' || !choice ? errand.card?.id : choice)) ?? usable[0] ?? null);
  const way: Way | null =
    choice === 'transfer' || choice === 'ussd' ? { kind: choice } : card ? { kind: 'card', card } : null;
  // The account number or code: shown until the customer picks another way.
  const showing = waiting && picked === null ? waiting : null;
  const fromBank = errand.payWith === 'transfer' || errand.payWith === 'ussd';
  const totalKobo = errand.feeKobo + errand.serviceFeeKobo;
  const waitMinutes = config?.settings.timers.paymentWaitMinutes ?? 60;
  const pickup = errand.stops.find((s) => s.kind === 'pickup');
  const pins: MapPin[] = pickup ? [{ key: 'pickup', kind: 'pick', lat: pickup.lat, lng: pickup.lng }] : [];

  const pay = async (how: Way | null = way) => {
    if (!how || busy) return;
    if (how.kind === 'ussd' && !bank) return setPicking('bank');
    setBusy(true);
    setProblem(null);
    const body =
      how.kind === 'card'
        ? { cardId: how.card.id }
        : how.kind === 'ussd'
          ? { method: 'ussd', bank: bank!.code }
          : { method: 'transfer' };
    try {
      try {
        onPaid(await api.post<ErrandView>(`/v1/errands/${errand.id}/pay`, body));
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
      // Paid by card it has moved on; from the bank, how to pay it is shown now.
      setPicked(null);
    } catch (e) {
      setProblem(errorMessage(e));
      if (cardDeclined(e)) cards.reload();
    } finally {
      setBusy(false);
    }
  };

  const message = problem ?? error;
  return (
    <View style={[styles.fill, { backgroundColor: c.bg }]} onLayout={(e) => setAreaHeight(e.nativeEvent.layout.height)}>
      <JiffoMap pins={pins} interactive={false} insets={{ top: insets.top + 70, bottom: sheetHeight }} />
      <Fab icon="back" label="Back to home" onPress={goBack} style={{ top: insets.top + 14, left: 16 }} />
      {/* Kept below the back button: a tall sheet scrolls instead. */}
      <Sheet onHeight={setSheetHeight} handle={false} maxHeight={areaHeight ? areaHeight - insets.top - 70 : undefined}>
        <View style={{ gap: 4 }}>
          <Text variant="heading" accessibilityRole="header" accessibilityLiveRegion="polite">
            {fromBank ? 'Pay to send your errand' : 'Payment needed'}
          </Text>
          <Text variant="sub" tone="ink3">
            {fromBank
              ? `Agents see your errand once your payment is in. If no agent takes it, the money goes back to the account you paid from. If it isn't paid within ${waitText(waitMinutes)}, it closes.`
              : `Your card couldn't be charged when an agent accepted, so agents can't see your errand. Pay to send it to them again. If it isn't paid within ${waitText(waitMinutes)}, it closes.`}
          </Text>
        </View>
        {showing ? (
          <>
            <BankPaymentCard
              payment={showing}
              outcome={paymentOutcome(showing)}
              onRenew={showing.method === 'transfer' ? () => pay({ kind: 'transfer' }) : undefined}
              renewing={busy}
            />
            {message ? (
              <Text tone="danger" accessibilityLiveRegion="polite">
                {message}
              </Text>
            ) : null}
            <Button kind="secondary" label="Pay another way" onPress={() => setPicking('way')} disabled={busy} />
          </>
        ) : (
          <>
            <List>
              {way ? (
                <Row
                  icon={way.kind === 'card' ? 'paycard' : way.kind === 'ussd' ? 'phone' : 'bank'}
                  title={way.kind === 'card' ? cardLabel(way.card) : way.kind === 'ussd' ? 'USSD' : 'Bank transfer'}
                  subtitle="Tap to pay another way"
                  onPress={() => setPicking('way')}
                />
              ) : cards.data || cards.error ? (
                <Row
                  icon="paycard"
                  title="Choose how to pay"
                  subtitle="A debit card, a bank transfer or USSD"
                  onPress={() => setPicking('way')}
                />
              ) : (
                <Row iconNode={<IconCircle icon="paycard" />} title="Your cards" subtitle="Loading…" />
              )}
              {way?.kind === 'ussd' ? (
                <Row
                  icon="bank"
                  title={bank ? bank.name : 'Choose your bank'}
                  subtitle={bank ? 'Tap to choose another bank' : 'The bank you dial from'}
                  onPress={() => setPicking('bank')}
                />
              ) : null}
            </List>
            {cards.error && !cards.data ? (
              <CardsNotLoaded error={cards.error} onRetry={() => void cards.reload()} retrying={cards.loading} />
            ) : null}
            {message ? (
              <Text tone="danger" accessibilityLiveRegion="polite">
                {message}
              </Text>
            ) : null}
            {way ? (
              <Button
                label={
                  way.kind === 'card'
                    ? `Pay ${naira(totalKobo)}`
                    : way.kind === 'ussd'
                      ? bank
                        ? 'Get USSD code'
                        : 'Choose your bank'
                      : 'Get account number'
                }
                onPress={() => pay()}
                loading={busy}
                disabled={cancelling}
              />
            ) : cards.data || cards.error ? (
              <Button label="Choose how to pay" onPress={() => setPicking('way')} />
            ) : null}
          </>
        )}
        {onCancel ? (
          <Button kind="plain" label="Cancel request" onPress={onCancel} loading={cancelling} disabled={busy} />
        ) : null}
      </Sheet>
      <CardPicker
        visible={picking === 'way'}
        onClose={() => setPicking(null)}
        cards={cards.data?.cards ?? []}
        selected={way?.kind === 'card' ? way.card.id : (way?.kind ?? null)}
        onPick={(id) => {
          setPicked(id);
          setProblem(null);
        }}
        onCardsChanged={() => void cards.reload()}
        bank={{ transfer: 'Pay to a one-time account number', ussd: 'Dial a code from your bank' }}
      />
      <UssdBankPicker
        visible={picking === 'bank'}
        onClose={() => setPicking(null)}
        selected={bank?.code ?? null}
        onPick={(b) => {
          setBank(b);
          setPicked('ussd');
          setProblem(null);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
});
