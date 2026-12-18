import { View } from 'react-native';
import { router } from 'expo-router';
import { naira } from '@/money';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { ModalSheet } from '@/ui/modal-sheet';
import { Icon, List, Row } from '@/ui/parts';
import { cardLabel, cardNote, type SavedCard } from './cards';
import { payableCards } from './errand-pay';

/**
 * How to pay, picked from a sheet: the customer's saved cards that still work, paying from the bank and the wallet
 * where they are offered, and a way to add a card (Payment methods, which comes back here).
 */
export function CardPicker({
  visible,
  onClose,
  cards,
  selected,
  onPick,
  wallet,
  bank,
}: {
  visible: boolean;
  onClose: () => void;
  cards: SavedCard[];
  /** The card id chosen now, or 'wallet', 'transfer' or 'ussd'. */
  selected: string | null;
  onPick: (choice: string) => void;
  /** Offered too, with its balance once known: for a new errand, while customers still have wallets. */
  wallet?: { balanceKobo: number | null } | null;
  /** Paying from the bank offered too, by transfer or USSD, with what it means here. */
  bank?: { transfer: string; ussd: string } | null;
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
