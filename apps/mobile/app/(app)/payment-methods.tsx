import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Platform, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Crypto from 'expo-crypto';
import * as WebBrowser from 'expo-web-browser';
import { goBack } from '@/nav';
import { useSession } from '@/auth/session';
import { errorMessage } from '@/api/client';
import { useCountryConfig } from '@/api/useCountryConfig';
import { useResource } from '@/api/useResource';
import { naira } from '@/money';
import {
  CARD_RETURN_PATH,
  cardLabel,
  cardNote,
  checkOutcome,
  repeatsCheck,
  settleCheck,
  type CardCheck,
  type ConfirmResult,
  type SavedCard,
} from '@/payments/cards';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { PageFooter, PageHeader } from '@/ui/floating';
import { Empty, Icon, List, Row } from '@/ui/parts';

/**
 * Where the payment page sends the customer back to: the app's own link on a phone; on the web build, this
 * same site (the API allows that only outside production).
 */
const returnUrl = () =>
  Platform.OS === 'web' ? `${window.location.origin}/${CARD_RETURN_PATH}` : `jiffo://${CARD_RETURN_PATH}`;

/** Asks before something that can't be undone, on the phone's own dialog. */
function ask(title: string, message: string, action: string, run: () => void) {
  if (Platform.OS === 'web') {
    if (window.confirm(`${title}\n\n${message}`)) run();
    return;
  }
  Alert.alert(title, message, [
    { text: 'Cancel', style: 'cancel' },
    { text: action, style: 'destructive', onPress: run },
  ]);
}

/**
 * Account, Payment methods: the customer's saved cards. A card is added on the payment provider's own page,
 * with a small payment that is given straight back (₦50 unless admin sets another), so its details never pass
 * through Jiffo.
 */
export default function PaymentMethods() {
  const c = useColors();
  const { api } = useSession();
  const cards = useResource<{ cards: SavedCard[] }>('/v1/payment-methods');
  const list = cards.data?.cards ?? [];
  // What adding a card costs and how many fit, as admin set them; the API holds to them either way.
  const rules = useCountryConfig().config?.settings.cards ?? null;
  const [busy, setBusy] = useState<'add' | string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ReturnType<typeof checkOutcome> | null>(null);
  // On the web the page opens in another tab: the customer says when they are back.
  const [away, setAway] = useState<CardCheck | null>(null);
  // The card whose actions are showing.
  const [open, setOpen] = useState<string | null>(null);
  // One key per tap of Add: a repeat of the same request opens the same page.
  const requestId = useRef(Crypto.randomUUID());
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  const confirm = async (check: CardCheck) => {
    const result = await settleCheck(() =>
      api.post<ConfirmResult>('/v1/payment-methods/cards/confirm', { reference: check.reference }),
    );
    if (!mounted.current) return;
    setOutcome(checkOutcome(result, { amountKobo: check.amountKobo, maxCards: rules?.maxSaved ?? null }));
    if (result.status !== 'pending') setAway(null);
    await cards.reload();
  };

  const add = async () => {
    if (busy) return;
    setBusy('add');
    setError(null);
    setOutcome(null);
    try {
      let check: CardCheck;
      try {
        check = await api.post<CardCheck>('/v1/payment-methods/cards', {
          returnTo: returnUrl(),
          requestId: requestId.current,
        });
      } catch (e) {
        // An answer uses the key up. With none, or while the page is still opening, the next tap asks the same.
        if (!repeatsCheck(e)) requestId.current = Crypto.randomUUID();
        throw e;
      }
      requestId.current = Crypto.randomUUID();
      if (Platform.OS === 'web') {
        await WebBrowser.openBrowserAsync(check.checkoutUrl);
        if (mounted.current) setAway(check);
        return;
      }
      // Closes by itself when the page sends the customer back. Closed by hand, the payment may still have
      // gone through, so it is asked about either way.
      await WebBrowser.openAuthSessionAsync(check.checkoutUrl, returnUrl());
      await confirm(check);
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      if (mounted.current) setBusy(null);
    }
  };

  const checkAway = async () => {
    if (!away || busy) return;
    setBusy('add');
    setError(null);
    try {
      await confirm(away);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const change = async (card: SavedCard, how: 'default' | 'remove') => {
    setBusy(card.id);
    setError(null);
    setOutcome(null);
    try {
      const next =
        how === 'remove'
          ? await api.delete<{ cards: SavedCard[] }>(`/v1/payment-methods/cards/${card.id}`)
          : await api.post<{ cards: SavedCard[] }>(`/v1/payment-methods/cards/${card.id}/default`);
      cards.setData(next);
      setOpen(null);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = (card: SavedCard) =>
    ask(
      `Remove ${cardLabel(card)}?`,
      'Errands you have already paid for are not affected.',
      'Remove',
      () => void change(card, 'remove'),
    );

  const full = rules !== null && list.length >= rules.maxSaved;
  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: c.surface }]} edges={['top', 'bottom']}>
      <PageHeader title="" onBack={goBack} />
      <ScrollView contentContainerStyle={styles.body}>
        <View style={{ gap: 6 }}>
          <Text variant="title" accessibilityRole="header">
            Payment methods
          </Text>
          <Text variant="small" tone="ink3">
            Pay for errands with a saved card. To add one, you pay {rules ? naira(rules.checkKobo) : 'a small amount'}{' '}
            on our payment partner&apos;s secure page, and it&apos;s given straight back.
          </Text>
        </View>

        {cards.loading && !cards.data ? <ActivityIndicator /> : null}
        {cards.error && !cards.data ? (
          <Text tone="danger" accessibilityLiveRegion="polite">
            {cards.error}
          </Text>
        ) : null}
        {cards.data && list.length === 0 ? (
          <Empty icon="paycard" title="No cards yet" body="Add a debit card to pay for errands in a tap." />
        ) : null}
        {list.length > 0 ? (
          <List>
            {list.map((card) => (
              <View key={card.id}>
                <Row
                  icon="paycard"
                  title={cardLabel(card)}
                  subtitle={cardNote(card)}
                  tone={card.expired ? 'danger' : card.isDefault ? 'brand' : undefined}
                  disabled={!!busy}
                  onPress={() => setOpen(open === card.id ? null : card.id)}
                  right={
                    busy === card.id ? (
                      <ActivityIndicator />
                    ) : (
                      <Icon name={open === card.id ? 'up' : 'more'} size={20} color={c.ink3} />
                    )
                  }
                />
                {open === card.id ? (
                  <View style={styles.actions}>
                    {!card.isDefault && !card.expired ? (
                      <Button
                        kind="secondary"
                        small
                        label="Use first"
                        onPress={() => void change(card, 'default')}
                        disabled={!!busy}
                      />
                    ) : null}
                    <Button kind="secondary" small label="Remove" onPress={() => remove(card)} disabled={!!busy} />
                  </View>
                ) : null}
              </View>
            ))}
          </List>
        ) : null}

        {away ? (
          <View style={[styles.away, { backgroundColor: c.surface2 }]}>
            <Text variant="small">Finished on the payment page? Come back here and check your card.</Text>
            <Button kind="secondary" small label="Check my card" onPress={checkAway} loading={busy === 'add'} />
          </View>
        ) : null}
        {outcome ? (
          <Text tone={outcome.tone} accessibilityLiveRegion="polite">
            {outcome.text}
          </Text>
        ) : null}
        {error ? (
          <Text tone="danger" accessibilityLiveRegion="polite">
            {error}
          </Text>
        ) : null}
        {full ? (
          <Text variant="note" tone="ink3">
            You can save up to {rules?.maxSaved} cards. Remove one to add another.
          </Text>
        ) : null}
      </ScrollView>
      <PageFooter>
        <Button
          label="Add a card"
          icon={<Icon name="plus" size={20} color={c.onInk} />}
          onPress={add}
          disabled={full || (!!busy && busy !== 'add') || !cards.data}
          loading={busy === 'add'}
        />
      </PageFooter>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: 16, paddingBottom: 24, gap: 18 },
  away: { borderRadius: 12, padding: 14, gap: 10, alignItems: 'flex-start' },
  actions: { flexDirection: 'row', gap: 8, paddingLeft: 54, paddingBottom: 10 },
});
