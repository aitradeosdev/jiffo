import { useState } from 'react';
import { View } from 'react-native';
import { useResource } from '@/api/useResource';
import type { ErrandView } from '@/errands/types';
import { Button, Text } from '@/ui/kit';
import { CardPicker } from './card-picker';
import { cardLabel, type SavedCard } from './cards';

/**
 * After an errand's card was turned down: pick another of the customer's cards to pay for it from now on, then
 * try the step again.
 */
export function AnotherCard({
  errand,
  onPick,
}: {
  errand: ErrandView;
  /** Makes the card the errand's own; true when it did. */
  onPick: (cardId: string) => Promise<boolean>;
}) {
  const cards = useResource<{ cards: SavedCard[] }>('/v1/payment-methods');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState<SavedCard | null>(null);
  const pick = async (cardId: string) => {
    setBusy(true);
    const card = cards.data?.cards.find((c) => c.id === cardId) ?? null;
    if (await onPick(cardId)) setNow(card);
    setBusy(false);
  };
  return (
    <View style={{ gap: 8 }}>
      {now ? (
        <Text tone="brandInk" accessibilityLiveRegion="polite">
          Paying with {cardLabel(now)} now. Try again.
        </Text>
      ) : null}
      <Button kind="secondary" label="Use another card" loading={busy} onPress={() => setOpen(true)} />
      <CardPicker
        visible={open}
        onClose={() => setOpen(false)}
        cards={cards.data?.cards ?? []}
        selected={errand.card?.id ?? null}
        onPick={(id) => void pick(id)}
      />
    </View>
  );
}
