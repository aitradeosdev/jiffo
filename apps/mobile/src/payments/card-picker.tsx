import { useEffect } from 'react';
import { View } from 'react-native';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { ModalSheet } from '@/ui/modal-sheet';
import { Icon, List, Row } from '@/ui/parts';
import { AddCardNotes, AddCardRow, useAddCard, type CardsResource } from './add-card';
import { cardLabel, cardNote } from './cards';
import { payableCards } from './errand-pay';

/**
 * How to pay, picked from a sheet: the customer's saved cards that still work, paying from the bank where it is
 * offered, and adding a card there and then.
 */
export function CardPicker({
  visible,
  onClose,
  cards,
  selected,
  onPick,
  pickAdded,
  bank,
}: {
  visible: boolean;
  onClose: () => void;
  /** The customer's saved cards, as the screen loads them. */
  cards: CardsResource;
  /** The card id chosen now, or 'transfer' or 'ussd'. */
  selected: string | null;
  onPick: (choice: string) => void;
  /**
   * Chooses a card as soon as it is added here, where choosing only changes the screen. Where it changes the errand,
   * the customer picks it themselves, and sees it go through.
   */
  pickAdded?: boolean;
  /** Paying from the bank offered too, by transfer or USSD, with what it means here. */
  bank?: { transfer: string; ussd: string } | null;
}) {
  const c = useColors();
  // The sheet stays open to say how it went, with the new card in it.
  const adding = useAddCard(cards, (card) => {
    if (pickAdded) onPick(card.id);
  });
  const { clear } = adding;
  useEffect(() => {
    if (!visible) clear();
  }, [visible, clear]);
  const tick = (on: boolean) => (on ? <Icon name="check" size={20} color={c.brandInk} /> : <View />);
  const pick = (choice: string) => {
    onPick(choice);
    onClose();
  };
  return (
    <ModalSheet visible={visible} onClose={onClose} label="Choose how to pay">
      <Text variant="heading" accessibilityRole="header">
        Pay with
      </Text>
      <List>
        {payableCards(cards.data?.cards ?? []).map((card) => (
          <Row
            key={card.id}
            icon="paycard"
            title={cardLabel(card)}
            subtitle={cardNote(card)}
            selected={selected === card.id}
            onPress={() => pick(card.id)}
            right={tick(selected === card.id)}
          />
        ))}
        {bank ? (
          <>
            <Row
              icon="bank"
              title="Bank transfer"
              subtitle={bank.transfer}
              subtitleLines={2}
              selected={selected === 'transfer'}
              onPress={() => pick('transfer')}
              right={tick(selected === 'transfer')}
            />
            <Row
              icon="phone"
              title="USSD"
              subtitle={bank.ussd}
              subtitleLines={2}
              selected={selected === 'ussd'}
              onPress={() => pick('ussd')}
              right={tick(selected === 'ussd')}
            />
          </>
        ) : null}
        <AddCardRow adding={adding} />
      </List>
      <AddCardNotes adding={adding} />
    </ModalSheet>
  );
}

/** The customer's saved cards couldn't be loaded: they can still pay from the bank, or load them again. */
export function CardsNotLoaded({
  error,
  onRetry,
  retrying,
}: {
  error: string;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
      <Text variant="note" tone="ink3" style={{ flex: 1 }} accessibilityLiveRegion="polite">
        Your cards couldn&apos;t be loaded. {error}
      </Text>
      <Button kind="secondary" small label="Try again" onPress={onRetry} loading={retrying} />
    </View>
  );
}
