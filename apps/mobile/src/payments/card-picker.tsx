import { View } from 'react-native';
import { router } from 'expo-router';
import { naira } from '@/money';
import { useColors } from '@/theme/theme';
import { Text } from '@/ui/kit';
import { ModalSheet } from '@/ui/modal-sheet';
import { Icon, List, Row } from '@/ui/parts';
import { cardLabel, cardNote, type SavedCard } from './cards';
import { payableCards } from './errand-pay';

/**
 * How to pay, picked from a sheet: the customer's saved cards that still work, the wallet where it is offered,
 * and a way to add a card (Payment methods, which comes back here).
 */
export function CardPicker({
  visible,
  onClose,
  cards,
  selected,
  onPick,
  wallet,
}: {
  visible: boolean;
  onClose: () => void;
  cards: SavedCard[];
  /** The card id chosen now, or 'wallet'. */
  selected: string | null;
  onPick: (choice: string) => void;
  /** Offered too, with its balance once known: for a new errand, while customers still have wallets. */
  wallet?: { balanceKobo: number | null } | null;
}) {
  const c = useColors();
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
        {payableCards(cards).map((card) => (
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
        {wallet ? (
          <Row
            icon="wallet"
            title="Wallet"
            subtitle={wallet.balanceKobo === null ? 'Checking your balance…' : `${naira(wallet.balanceKobo)} in it`}
            selected={selected === 'wallet'}
            onPress={() => pick('wallet')}
            right={tick(selected === 'wallet')}
          />
        ) : null}
        <Row
          icon="plus"
          title="Add a card"
          subtitle="Pay with a debit card"
          onPress={() => {
            onClose();
            router.push('/payment-methods');
          }}
        />
      </List>
    </ModalSheet>
  );
}
