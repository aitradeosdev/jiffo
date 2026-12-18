import { useEffect, useState } from 'react';
import { router } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { goBack } from '@/nav';
import { naira } from '@/money';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { IconCircle, List, Row } from '@/ui/parts';
import { Fab, Sheet, Shimmer } from '@/ui/floating';
import { JiffoMap } from '@/ui/map/map';
import { StopMark } from '@/ui/map/pins';
import type { MapPin } from '@/ui/map/types';
import { useCountryConfig } from '@/api/useCountryConfig';
import { paymentOutcome } from '@/payments/bank-pay';
import { BankPaymentCard } from '@/payments/bank-payment-card';
import { cardLabel } from '@/payments/cards';
import type { ErrandView } from './types';
import { raisePromptDue, waitingCopy } from './waiting';
import { upcoming } from './when';

const PIN_KIND = { pickup: 'pick', stop: 'stop', dropoff: 'drop' } as const;

/** The icon for how an errand is paid. */
const PAY_ICON = { card: 'paycard', transfer: 'bank', ussd: 'phone', wallet: 'wallet' } as const;

/** The prototype's "+ ₦200" raise. */
const RAISE_STEP_KOBO = 20_000;

/** While an errand waits for an agent: the route on the map and a sheet that says what is happening. */
export function Matching({
  errand,
  onCancel,
  cancelling,
  onRaise,
  raising,
  shortKobo,
  error,
}: {
  errand: ErrandView;
  onCancel?: () => void;
  cancelling: boolean;
  onRaise?: (amountKobo: number) => void;
  raising: boolean;
  /** Set when a raise from the wallet was refused for want of money: how much more the wallet needs. */
  shortKobo: number | null;
  error: string | null;
}) {
  const c = useColors();
  const insets = useSafeAreaInsets();
  const [sheetHeight, setSheetHeight] = useState(0);
  const [areaHeight, setAreaHeight] = useState(0);
  const pickup = errand.stops.find((s) => s.kind === 'pickup');
  const scheduled = upcoming(errand.scheduledFor);
  const { config } = useCountryConfig();
  // Like the prototype: the map centres on the pickup, with rings while nearby agents are asked.
  const pins: MapPin[] = pickup
    ? [{ key: 'pickup', kind: 'pick', lat: pickup.lat, lng: pickup.lng, radar: !scheduled }]
    : [];

  const { title, sub } = waitingCopy({
    urgent: errand.urgent,
    offers: config?.settings.matching.offers,
    scheduled,
    pickupLabel: pickup?.label ?? null,
    search: errand.search,
  });
  // After a while with no agent, ask whether to raise the fee (M8): looked at again every half minute.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, []);
  // Not while a higher fee waits for its payment: the customer has already asked for one.
  const askToRaise =
    !!onRaise &&
    !errand.payment &&
    raisePromptDue(
      {
        createdAt: errand.createdAt,
        urgent: errand.urgent,
        feeRaised: errand.version > 0,
        raisePromptAt: errand.raisePromptAt,
      },
      errand.scheduledFor,
      config?.settings.timers,
      now,
    );

  return (
    <View style={[styles.fill, { backgroundColor: c.bg }]} onLayout={(e) => setAreaHeight(e.nativeEvent.layout.height)}>
      <JiffoMap pins={pins} interactive={false} insets={{ top: insets.top + 70, bottom: sheetHeight }} />
      <Fab icon="back" label="Back to home" onPress={goBack} style={{ top: insets.top + 14, left: 16 }} />
      {/* Kept below the back button: a tall sheet (a USSD code to dial, say) scrolls instead. */}
      <Sheet
        onHeight={setSheetHeight}
        handle={false}
        top={scheduled ? null : <Shimmer />}
        maxHeight={areaHeight ? areaHeight - insets.top - 70 : undefined}
      >
        <View>
          <Text variant="heading" accessibilityRole="header" accessibilityLiveRegion="polite">
            {title}
          </Text>
          <Text variant="sub" tone="ink3">
            {sub}
          </Text>
        </View>
        {/* A higher fee paid from the bank: it goes up once the money is in. Asked again, it can be paid another way. */}
        {errand.payment ? (
          <>
            <BankPaymentCard payment={errand.payment} outcome={paymentOutcome(errand.payment)} />
            {onRaise ? (
              <Button
                kind="secondary"
                label="Pay another way"
                loading={raising}
                onPress={() => onRaise(errand.feeKobo + RAISE_STEP_KOBO)}
              />
            ) : null}
          </>
        ) : null}
        {errand.nearbyAgents && !scheduled ? (
          <View style={styles.nearby}>
            <IconCircle icon="users" size={36} />
            <Text variant="sub" tone="ink3" style={{ flex: 1 }} accessibilityLiveRegion="polite">
              {errand.nearbyAgents.count === 0
                ? `No agents online within ${errand.nearbyAgents.radiusKm} km yet. It stays open for the next one.`
                : `${errand.nearbyAgents.count} ${errand.nearbyAgents.count === 1 ? 'agent' : 'agents'} online within ${errand.nearbyAgents.radiusKm} km`}
            </Text>
          </View>
        ) : null}
        {askToRaise ? (
          <View style={[styles.prompt, { backgroundColor: c.urgentSoft }]} accessibilityLiveRegion="polite">
            <Text variant="label">No agent yet</Text>
            <Text variant="sub" tone="ink2">
              Raising your fee makes your errand worth more to agents nearby. Or keep waiting: it stays open.
            </Text>
            <Button
              small
              label={`Raise it by ${naira(RAISE_STEP_KOBO)}`}
              loading={raising}
              onPress={() => onRaise?.(errand.feeKobo + RAISE_STEP_KOBO)}
            />
          </View>
        ) : null}
        <List>
          {errand.stops.map((stop) => (
            <Row
              key={stop.seq}
              iconNode={<MarkWell kind={PIN_KIND[stop.kind]} />}
              title={stop.label ?? stop.address}
              subtitle={stop.label ? stop.address : null}
            />
          ))}
          <Row icon="doc" title="Your request" subtitle={errand.description} subtitleLines={3} />
          <Row
            icon={PAY_ICON[errand.payWith ?? 'wallet']}
            title={`${naira(errand.feeKobo)} offer`}
            subtitle={
              errand.payWith === 'card'
                ? `Charged to your ${errand.card ? cardLabel(errand.card) : 'card'} when an agent accepts`
                : errand.payWith === 'transfer' || errand.payWith === 'ussd'
                  ? 'Paid. Given back if no agent takes it'
                  : 'Nothing is held until an agent accepts'
            }
            subtitleLines={2}
            right={
              onRaise ? (
                <Button
                  kind="secondary"
                  small
                  label={`+ ${naira(RAISE_STEP_KOBO)}`}
                  loading={raising}
                  onPress={() => onRaise(errand.feeKobo + RAISE_STEP_KOBO)}
                />
              ) : undefined
            }
          />
        </List>
        {error ? (
          <Text tone="danger" accessibilityLiveRegion="polite">
            {error}
          </Text>
        ) : null}
        {shortKobo && shortKobo > 0 ? (
          <Button
            label={`Add ${naira(shortKobo)}`}
            onPress={() => router.push({ pathname: '/topup', params: { amount: String(shortKobo) } })}
          />
        ) : null}
        {onCancel ? <Button kind="plain" label="Cancel request" onPress={onCancel} loading={cancelling} /> : null}
      </Sheet>
    </View>
  );
}

function MarkWell({ kind }: { kind: 'pick' | 'stop' | 'drop' }) {
  return (
    <IconCircle>
      <StopMark kind={kind} />
    </IconCircle>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  nearby: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  prompt: { borderRadius: 16, padding: 14, gap: 8, alignItems: 'flex-start' },
});
