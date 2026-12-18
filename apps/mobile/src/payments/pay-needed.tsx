import { useEffect, useState } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useResource } from '@/api/useResource';
import { naira } from '@/money';
import { Button, Text } from '@/ui/kit';
import { ModalSheet } from '@/ui/modal-sheet';
import { List, Row } from '@/ui/parts';
import { AddCardNotes, AddCardRow, useAddCard } from './add-card';
import type { PayHow } from './bank-pay';
import { cardLabel, cardNote, type SavedCard } from './cards';
import { payableCards } from './errand-pay';
import { UssdBanks } from './ussd-bank-picker';

/** Something the customer asked for needs money they haven't paid: how much, and what for, in a few words. */
export interface PayNeed {
  shortKobo: number;
  /** "the item amount", "the new price", "your tip". */
  what: string;
}

/**
 * Asks how to pay for something the errand needs, when there is no card to charge it to: a saved card, charged at
 * once, or from the bank, by a transfer or a USSD code, after which it goes ahead once the money is in.
 */
export function PayNeededSheet({
  need,
  onPay,
  onClose,
  busy,
  error,
}: {
  /** Open while there is something to pay for. */
  need: PayNeed | null;
  onPay: (how: PayHow) => void;
  onClose: () => void;
  busy: boolean;
  error: string | null;
}) {
  const cards = useResource<{ cards: SavedCard[] }>(need ? '/v1/payment-methods' : null);
  // A card added here shows in the list, for the customer to pay with.
  const adding = useAddCard(() => void cards.reload());
  const { clear } = adding;
  // Choosing the bank to pay from by USSD, in the same sheet.
  const [banks, setBanks] = useState(false);
  useEffect(() => {
    if (need) return;
    setBanks(false);
    clear();
  }, [need, clear]);
  const usable = payableCards(cards.data?.cards ?? []);
  return (
    <ModalSheet visible={!!need} onClose={onClose} label="Choose how to pay">
      {need && banks ? (
        <>
          <UssdBanks
            selected={null}
            onPick={(bank) => {
              setBanks(false);
              onPay({ method: 'ussd', bank: bank.code });
            }}
          />
          <Button kind="plain" label="Back" onPress={() => setBanks(false)} />
        </>
      ) : need ? (
        <>
          <View style={{ gap: 4 }}>
            <Text variant="heading" accessibilityRole="header">
              Pay {naira(need.shortKobo)} for {need.what}
            </Text>
            <Text variant="sub" tone="ink3">
              By card it goes through at once. By transfer or USSD, it goes through as soon as the money is in.
            </Text>
          </View>
          {busy ? <ActivityIndicator style={{ paddingVertical: 12 }} /> : null}
          {error ? (
            <Text tone="danger" accessibilityLiveRegion="polite">
              {error}
            </Text>
          ) : null}
          <List>
            {usable.map((card) => (
              <Row
                key={card.id}
                icon="paycard"
                title={cardLabel(card)}
                subtitle={cardNote(card)}
                disabled={busy}
                onPress={() => onPay({ method: 'card', cardId: card.id })}
              />
            ))}
            <Row
              icon="bank"
              title="Bank transfer"
              subtitle="To a one-time account number"
              disabled={busy}
              onPress={() => onPay({ method: 'transfer' })}
            />
            <Row
              icon="phone"
              title="USSD"
              subtitle="Dial a code from your bank"
              disabled={busy}
              onPress={() => setBanks(true)}
            />
            <AddCardRow adding={adding} saved={cards.data?.cards.length ?? 0} disabled={busy} />
          </List>
          <AddCardNotes adding={adding} />
          {cards.error && !cards.data ? (
            <Text variant="note" tone="ink3">
              Your cards couldn&apos;t be loaded. {cards.error}
            </Text>
          ) : null}
        </>
      ) : null}
    </ModalSheet>
  );
}
