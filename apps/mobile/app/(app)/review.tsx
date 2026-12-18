import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { goBack } from '@/nav';
import { FEE_STEP_KOBO, serviceFee } from '@jiffo/shared';
import { useSession } from '@/auth/session';
import { errorMessage } from '@/api/client';
import { outsideMessage, outsideStops } from '@/errands/outside';
import { useCountryConfig } from '@/api/useCountryConfig';
import { useResource } from '@/api/useResource';
import { draftStops, useDraft } from '@/errands/draft';
import type { ErrandView, Quote } from '@/errands/types';
import { liveSchedule, staleSchedule, whenLabel } from '@/errands/when';
import { naira } from '@/money';
import type { UssdBank } from '@/payments/bank-pay';
import { CardPicker } from '@/payments/card-picker';
import { cardLabel, type SavedCard } from '@/payments/cards';
import { cardDeclined, choosePay, paysWith } from '@/payments/errand-pay';
import { UssdBankPicker } from '@/payments/ussd-bank-picker';
import { useColors } from '@/theme/theme';
import { fonts } from '@/theme/tokens';
import { Button, Text } from '@/ui/kit';
import { Badge, Icon, IconCircle, List } from '@/ui/parts';
import { CategoryArt } from '@/ui/category-art';
import { Fab, Sheet } from '@/ui/floating';
import { JiffoMap } from '@/ui/map/map';
import type { MapPin } from '@/ui/map/types';

const PIN_KIND = { pickup: 'pick', stop: 'stop', dropoff: 'drop' } as const;

export default function Review() {
  const c = useColors();
  const insets = useSafeAreaInsets();
  const { api } = useSession();
  const { config } = useCountryConfig();
  const { draft, update, reset } = useDraft();
  const wallet = useResource<{ balanceKobo: number }>('/v1/wallet');
  const cards = useResource<{ cards: SavedCard[] }>('/v1/payment-methods');
  // The card picked (its id), 'wallet', 'transfer' or 'ussd'; until then the default card, else the wallet.
  const [picked, setPicked] = useState<string | null>(null);
  const [picking, setPicking] = useState<'way' | 'bank' | null>(null);
  // The bank a USSD payment is dialled from.
  const [ussdBank, setUssdBank] = useState<UssdBank | null>(null);
  // Cards that can't be loaded leave the wallet: the customer can still pay, and pick again once they load.
  const choice = choosePay(cards.data?.cards ?? (cards.error ? [] : null), picked);
  const byCard = choice?.kind === 'card';
  // Paid from the bank before it goes out to agents, and given back if none takes it.
  const byBank = choice?.kind === 'transfer' || choice?.kind === 'ussd';
  const [quote, setQuote] = useState<Quote | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The quote's answer when a stop is outside the areas where Jiffo works: those stops by position (empty when it
  // doesn't say which). The errand can't be sent until they change.
  const [outside, setOutside] = useState<number[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [sheetHeight, setSheetHeight] = useState(0);
  const stops = draftStops(draft);
  const category = config?.categories.find((k) => k.key === draft.categoryKey);
  const buy = draft.buy ?? category?.buyDefault ?? false;
  const schedule = liveSchedule(draft.scheduledFor);
  const stale = staleSchedule(draft.scheduledFor);
  // A chosen time can come too close while this screen is open: look again every half minute.
  const [, tick] = useState(0);
  useEffect(() => {
    if (!draft.scheduledFor) return;
    const timer = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [draft.scheduledFor]);
  const pins: MapPin[] = stops.map((s) => ({ key: s.kind, kind: PIN_KIND[s.kind], lat: s.lat, lng: s.lng }));

  const points = JSON.stringify(stops.map(({ lat, lng }) => ({ lat, lng })));
  useEffect(() => {
    // The draft is cleared once the errand is sent, while this screen is still closing.
    const route = JSON.parse(points) as Array<{ lat: number; lng: number }>;
    if (route.length < 2) return;
    // Only the answer for these stops counts: one for stops changed since is dropped.
    let current = true;
    setQuote(null);
    setError(null);
    setOutside(null);
    api
      .post<Quote>('/v1/errands/quote', { stops: route })
      .then((q) => {
        if (current) setQuote(q);
      })
      .catch((e) => {
        if (!current) return;
        const where = outsideStops(e, route.length);
        if (where) setOutside(where);
        else setError(errorMessage(e));
      });
    return () => {
      current = false;
    };
  }, [api, points, attempt]);

  const ready = quote && config;
  const fee = ready ? (draft.feeKobo ?? quote.suggestedFeeKobo) : 0;
  // The service fee where the pickup is, for whatever fee the customer picks (the country's from an older API).
  const service = ready ? serviceFee(fee, quote.prices ?? config.settings.fees) : 0;
  const held = fee + service;
  // Unknown until the wallet loads: never tell a funded customer they're short while it does. A card is charged
  // when an agent accepts, and a bank payment made now, so the wallet doesn't matter then.
  const balance = wallet.data?.balanceKobo ?? null;
  const short = balance === null || byCard || byBank ? 0 : Math.max(0, held - balance);
  const diff = quote ? fee - quote.suggestedFeeKobo : 0;
  const canLower = !!quote && fee - FEE_STEP_KOBO >= quote.minFeeKobo;

  const request = async () => {
    // Checked again on tap: the time may have come too close since the screen last drew.
    if (staleSchedule(draft.scheduledFor)) return tick((n) => n + 1);
    if (!choice) return;
    if (choice.kind === 'ussd' && !ussdBank) return setPicking('bank');
    setBusy(true);
    setError(null);
    try {
      const errand = await api.post<ErrandView>('/v1/errands', {
        categoryKey: draft.categoryKey,
        description: draft.description.trim(),
        buy,
        urgent: draft.urgent,
        feeKobo: fee,
        ...paysWith(choice),
        ...(draft.scheduledFor ? { scheduledFor: draft.scheduledFor } : {}),
        // A stop's name is at most 60 characters on the server: a long one from the maps provider is cut to fit.
        stops: stops.map((s) => ({
          kind: s.kind,
          label: s.name.slice(0, 60),
          address: s.address,
          lat: s.lat,
          lng: s.lng,
        })),
      });
      if (choice.kind === 'transfer' || choice.kind === 'ussd') {
        // The account number or code to pay it with, asked for now: the errand shows it, and asks again if this
        // didn't go through.
        await api
          .post(
            `/v1/errands/${errand.id}/pay`,
            choice.kind === 'ussd' ? { method: 'ussd', bank: ussdBank!.code } : { method: 'transfer' },
          )
          .catch(() => undefined);
      }
      reset();
      router.dismissAll();
      router.replace(`/errand/${errand.id}`);
    } catch (e) {
      setError(errorMessage(e));
      // A card removed or run out since the list loaded: the list again, without it.
      if (cardDeclined(e)) cards.reload();
      else wallet.reload();
    } finally {
      setBusy(false);
    }
  };

  const action = stale ? (
    <View style={{ gap: 8 }}>
      <Button label="Pick a new time" onPress={() => router.push('/when')} />
      <Button kind="plain" label="Send it now instead" onPress={() => update({ scheduledFor: null })} />
    </View>
  ) : !choice ? (
    <Button label="Checking your payment methods" loading />
  ) : choice.kind === 'ussd' && !ussdBank ? (
    <Button label="Choose your bank" onPress={() => setPicking('bank')} />
  ) : byCard || byBank ? (
    <Button
      label={`${schedule ? 'Schedule errand' : 'Request agent'} · ${naira(held)}`}
      onPress={request}
      loading={busy}
    />
  ) : balance === null ? (
    wallet.error ? (
      <Button label="Try again" onPress={() => wallet.reload()} />
    ) : (
      <Button label="Checking your wallet" loading />
    )
  ) : short > 0 ? (
    <Button
      label={`Add ${naira(short)} to continue`}
      onPress={() => router.push({ pathname: '/topup', params: { amount: String(short) } })}
    />
  ) : (
    <Button
      label={`${schedule ? 'Schedule errand' : 'Request agent'} · ${naira(held)}`}
      onPress={request}
      loading={busy}
    />
  );

  return (
    <View style={[styles.fill, { backgroundColor: c.bg }]}>
      <JiffoMap pins={pins} showRoute insets={{ top: insets.top + 70, bottom: sheetHeight + 8 }} />
      <Fab icon="back" label="Back" onPress={goBack} style={{ top: insets.top + 14, left: 16 }} />
      <Sheet onHeight={setSheetHeight} maxHeight="66%">
        <View style={{ gap: 8 }}>
          <View>
            <Text variant="heading" accessibilityRole="header">
              Confirm your errand
            </Text>
            <Text variant="sub" tone="ink3" numberOfLines={2}>
              {stops[0]?.name} to {stops[stops.length - 1]?.name}
              {quote
                ? ` · ${(quote.distanceMeters / 1000).toFixed(1)} km · about ${Math.max(1, Math.round(quote.durationSeconds / 60))} min`
                : ''}
            </Text>
          </View>
          <View style={styles.badges}>
            {category ? <Badge icon={category.icon} label={category.name} /> : null}
            <Badge icon="bag" label={buy ? 'Agent buys items' : 'No purchase'} tone={buy ? 'brand' : undefined} />
            {schedule ? <Badge icon="cal" label={whenLabel(schedule)} /> : null}
            {stale ? <Badge icon="alert" label="Time passed" tone="urgent" /> : null}
          </View>
        </View>

        {!ready ? (
          outside ? (
            <View style={{ gap: 12 }}>
              <Text tone="danger" accessibilityLiveRegion="polite">
                {outsideMessage(stops, outside)}
              </Text>
              <Button label="Change the stops" onPress={goBack} />
            </View>
          ) : error ? (
            <View style={{ gap: 12 }}>
              <Text tone="danger" accessibilityLiveRegion="polite">
                {error}
              </Text>
              <Button label="Try again" onPress={() => setAttempt((n) => n + 1)} />
            </View>
          ) : (
            <ActivityIndicator style={{ paddingVertical: 24 }} />
          )
        ) : (
          <>
            <View style={[styles.option, { borderColor: c.ink, backgroundColor: c.surface }]}>
              <View style={[styles.tile, { backgroundColor: c.surface2 }]}>
                <CategoryArt categoryKey={draft.categoryKey ?? ''} icon={category?.icon} size={44} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                  <Text style={styles.optionTitle}>Errand fee</Text>
                  {draft.urgent ? <Badge icon="zap" label="Urgent" tone="urgent" /> : null}
                </View>
                <Text variant="note" tone="ink3">
                  {diff === 0
                    ? 'Suggested for this distance'
                    : diff > 0
                      ? `${naira(diff)} above suggested`
                      : `${naira(-diff)} below suggested`}
                </Text>
              </View>
              <Text variant="price" accessibilityLiveRegion="polite">
                {naira(fee)}
              </Text>
            </View>

            <View style={styles.stepper}>
              <StepButton
                icon="minus"
                label="Lower the fee by ₦100"
                disabled={!canLower}
                onPress={() => update({ feeKobo: fee - FEE_STEP_KOBO })}
              />
              <Text variant="note" tone="ink3" style={{ flex: 1, textAlign: 'center' }}>
                Adjust your offer in ₦100 steps
              </Text>
              <StepButton
                icon="plus"
                label="Raise the fee by ₦100"
                onPress={() => update({ feeKobo: fee + FEE_STEP_KOBO })}
              />
            </View>

            <View style={styles.lines}>
              <Line label="Service fee" value={naira(service)} />
              <View style={[styles.tot, { borderTopColor: c.line }]}>
                <Line
                  label={
                    byCard
                      ? 'Charged when an agent accepts'
                      : byBank
                        ? 'Paid now, given back if no agent takes it'
                        : 'Held when an agent accepts'
                  }
                  value={naira(held)}
                  bold
                />
              </View>
            </View>

            <List>
              {choice?.kind === 'card' ? (
                <PayLine
                  icon="paycard"
                  title={cardLabel(choice.card)}
                  note="Nothing is charged until an agent accepts"
                  onPress={() => setPicking('way')}
                />
              ) : choice?.kind === 'transfer' ? (
                <PayLine
                  icon="bank"
                  title="Bank transfer"
                  note="To a one-time account number, shown next"
                  onPress={() => setPicking('way')}
                />
              ) : choice?.kind === 'ussd' ? (
                <>
                  <PayLine
                    icon="phone"
                    title="USSD"
                    note="Dial a code from your bank, shown next"
                    onPress={() => setPicking('way')}
                  />
                  <PayLine
                    icon="bank"
                    title={ussdBank ? ussdBank.name : 'Choose your bank'}
                    note={ussdBank ? 'The bank you dial from' : 'The bank you dial from, to get its code'}
                    tone={ussdBank ? 'ink3' : 'urgent'}
                    onPress={() => setPicking('bank')}
                  />
                </>
              ) : (
                <PayLine
                  icon="wallet"
                  title={balance === null ? 'Wallet' : `Wallet · ${naira(balance)}`}
                  note={
                    balance === null
                      ? (wallet.error ?? 'Checking your balance…')
                      : short > 0
                        ? `Top up ${naira(short)}, or pay with a card`
                        : 'Covers this errand'
                  }
                  tone={balance === null ? 'ink3' : short > 0 ? 'urgent' : 'brand'}
                  onPress={() => setPicking('way')}
                />
              )}
            </List>
            {cards.error && !cards.data ? (
              <Text variant="note" tone="ink3">
                Your cards couldn&apos;t be loaded. {cards.error}
              </Text>
            ) : null}

            {stale ? (
              <Text tone="urgent" accessibilityLiveRegion="polite">
                The time you picked is less than 15 minutes away. Pick a new time, or send it now.
              </Text>
            ) : null}
            {error ? (
              <Text tone="danger" accessibilityLiveRegion="polite">
                {error}
              </Text>
            ) : null}
            {action}
          </>
        )}
      </Sheet>
      <CardPicker
        visible={picking === 'way'}
        onClose={() => setPicking(null)}
        cards={cards.data?.cards ?? []}
        selected={choice ? (choice.kind === 'card' ? choice.card.id : choice.kind) : null}
        onPick={(next) => {
          setPicked(next);
          setError(null);
        }}
        bank={{
          transfer: 'Pay now to a one-time account number. Given back if no agent takes it',
          ussd: 'Pay now by dialling a code from your bank. Given back if no agent takes it',
        }}
        wallet={{ balanceKobo: balance }}
      />
      <UssdBankPicker
        visible={picking === 'bank'}
        onClose={() => setPicking(null)}
        selected={ussdBank?.code ?? null}
        onPick={(bank) => {
          setUssdBank(bank);
          setError(null);
        }}
      />
    </View>
  );
}

/** How the errand is paid, as a line to tap to change it. */
function PayLine({
  icon,
  title,
  note,
  tone = 'ink3',
  onPress,
}: {
  icon: string;
  title: string;
  note: string;
  tone?: 'ink3' | 'urgent' | 'brand';
  onPress: () => void;
}) {
  const c = useColors();
  const color = tone === 'urgent' ? c.urgent : tone === 'brand' ? c.brandInk : c.ink3;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${note}. Change`}
      onPress={onPress}
      style={styles.payline}
    >
      <IconCircle icon={icon} />
      <View style={{ flex: 1 }}>
        <Text style={styles.paylineTitle}>{title}</Text>
        <Text variant="note" style={{ fontFamily: fonts.medium, color }}>
          {note}
        </Text>
      </View>
      <Text variant="note" style={{ fontFamily: fonts.semibold, color: c.brandInk }}>
        Change
      </Text>
    </Pressable>
  );
}

function StepButton({
  icon,
  label,
  onPress,
  disabled,
}: {
  icon: string;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const c = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.step,
        { backgroundColor: c.surface2, opacity: disabled ? 0.35 : 1, transform: [{ scale: pressed ? 0.9 : 1 }] },
      ]}
    >
      <Icon name={icon} />
    </Pressable>
  );
}

function Line({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  const c = useColors();
  const font = bold ? fonts.bold : fonts.regular;
  return (
    <View style={styles.line}>
      <Text style={{ fontFamily: font, fontSize: 15, color: bold ? c.ink : c.ink2 }}>{label}</Text>
      <Text style={{ fontFamily: font, fontSize: 15, color: c.ink, fontVariant: ['tabular-nums'] }}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  badges: { flexDirection: 'row', gap: 6, flexWrap: 'wrap' },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingVertical: 12,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: 2,
  },
  tile: { width: 52, height: 52, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  optionTitle: { fontFamily: fonts.bold, fontSize: 16 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  step: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  lines: { gap: 8 },
  line: { flexDirection: 'row', justifyContent: 'space-between', gap: 12 },
  tot: { borderTopWidth: 1, paddingTop: 10 },
  payline: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 64, paddingVertical: 8 },
  paylineTitle: { fontFamily: fonts.semibold, fontSize: 15 },
});
