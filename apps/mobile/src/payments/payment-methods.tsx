import { useState } from 'react';
import { ActivityIndicator, Alert, Platform, StyleSheet, View } from 'react-native';
import { errorMessage } from '@/api/client';
import type { useResource } from '@/api/useResource';
import { useSession } from '@/auth/session';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { Icon, List, Row, Section } from '@/ui/parts';
import { AddCardNotes, AddCardRow, useAddCard } from './add-card';
import { CardsNotLoaded } from './card-picker';
import { cardLabel, cardNote, type SavedCard } from './cards';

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
 * Account, Payment methods: the customer's saved cards, which one errands use first, and adding one there and then.
 * Paying from the bank, by transfer or USSD, is chosen when an errand is requested, so it has nothing to set up.
 */
export function PaymentMethods({ cards }: { cards: ReturnType<typeof useResource<{ cards: SavedCard[] }>> }) {
  const c = useColors();
  const { api } = useSession();
  const list = cards.data?.cards ?? [];
  const adding = useAddCard(() => void cards.reload());
  // The card whose actions are showing, and the one being changed.
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const change = async (card: SavedCard, how: 'default' | 'remove') => {
    setBusy(card.id);
    setError(null);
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

  return (
    <Section title="Payment methods">
      {cards.error && !cards.data ? (
        <CardsNotLoaded error={cards.error} onRetry={() => void cards.reload()} retrying={cards.loading} />
      ) : null}
      <List>
        {list.map((card) => (
          <View key={card.id}>
            <Row
              icon="paycard"
              title={cardLabel(card)}
              subtitle={cardNote(card)}
              tone={card.expired ? 'danger' : card.isDefault ? 'brand' : undefined}
              disabled={!!busy || adding.busy}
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
        <AddCardRow adding={adding} saved={list.length} disabled={!cards.data || !!busy} />
      </List>
      <AddCardNotes adding={adding} />
      {error ? (
        <Text tone="danger" accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
      <Text variant="note" tone="ink3">
        You can also pay by bank transfer or USSD when you request an errand.
      </Text>
    </Section>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row', gap: 8, paddingLeft: 54, paddingBottom: 10 },
});
