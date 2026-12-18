import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, View } from 'react-native';
import * as Crypto from 'expo-crypto';
import * as WebBrowser from 'expo-web-browser';
import { errorMessage } from '@/api/client';
import { useCountryConfig } from '@/api/useCountryConfig';
import { useSession } from '@/auth/session';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { Row } from '@/ui/parts';
import {
  addCardNote,
  cardCheckStarter,
  checkOutcome,
  settleCheck,
  type CardCheck,
  type CardRules,
  type ConfirmResult,
} from './cards';
import { cardReturnUrl } from './return-url';

export interface AddingCard {
  /** Opens the payment partner's page that adds a card. */
  add: () => void;
  /** On the web, once the customer is back from the page's tab: asks how it went. */
  checkAway: () => void;
  /** Forgets what the last try came to, for a sheet opened again. */
  clear: () => void;
  busy: boolean;
  /** On the web: the page is open in another tab, and the customer says when they're back. */
  away: boolean;
  outcome: ReturnType<typeof checkOutcome> | null;
  error: string | null;
  /** What adding a card costs and how many fit, as admin set them (null before settings load). */
  rules: CardRules | null;
}

/**
 * Adding a card, from wherever the customer is: the payment partner's own page opens, with a small payment that is
 * given straight back, so the card's details never pass through Jiffo. On a phone the page closes by itself when
 * done and the app asks how it went; on the web it opens in another tab. `onSettled` hears the answer, to load the
 * cards again or choose the new one.
 */
export function useAddCard(onSettled: (result: ConfirmResult) => void): AddingCard {
  const { api } = useSession();
  const rules = useCountryConfig().config?.settings.cards ?? null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<AddingCard['outcome']>(null);
  const [away, setAway] = useState<CardCheck | null>(null);
  const [start] = useState(() => cardCheckStarter(() => Crypto.randomUUID()));
  // Taps while a check is being opened or asked about are ignored, before the busy state has drawn.
  const working = useRef(false);
  const mounted = useRef(false);
  const settled = useRef(onSettled);
  useEffect(() => {
    settled.current = onSettled;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const confirm = useCallback(
    async (check: CardCheck) => {
      const result = await settleCheck(() =>
        api.post<ConfirmResult>('/v1/payment-methods/cards/confirm', { reference: check.reference }),
      );
      if (!mounted.current) return;
      setOutcome(checkOutcome(result, { amountKobo: check.amountKobo, maxCards: rules?.maxSaved ?? null }));
      if (result.status !== 'pending') setAway(null);
      settled.current(result);
    },
    [api, rules?.maxSaved],
  );

  const run = useCallback(async (work: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError(null);
    setOutcome(null);
    try {
      await work();
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }, []);

  const add = useCallback(
    () =>
      void run(async () => {
        const check = await start((requestId) =>
          api.post<CardCheck>('/v1/payment-methods/cards', { returnTo: cardReturnUrl(), requestId }),
        );
        if (Platform.OS === 'web') {
          await WebBrowser.openBrowserAsync(check.checkoutUrl);
          if (mounted.current) setAway(check);
          return;
        }
        // Closes by itself when the page sends the customer back. Closed by hand, the payment may still have gone
        // through, so it is asked about either way.
        await WebBrowser.openAuthSessionAsync(check.checkoutUrl, cardReturnUrl());
        await confirm(check);
      }),
    [api, confirm, run, start],
  );

  const checkAway = useCallback(() => {
    if (away) void run(() => confirm(away));
  }, [away, confirm, run]);

  const clear = useCallback(() => {
    setOutcome(null);
    setError(null);
  }, []);

  return { add, checkAway, clear, busy, away: !!away, outcome, error, rules };
}

/** The row that adds a card, with what the check costs under it; `saved` counts the cards kept, expired ones too. */
export function AddCardRow({ adding, saved, disabled }: { adding: AddingCard; saved: number; disabled?: boolean }) {
  const full = adding.rules !== null && saved >= adding.rules.maxSaved;
  return (
    <Row
      icon="plus"
      title="Add a card"
      subtitle={addCardNote(adding.rules, saved)}
      subtitleLines={2}
      disabled={disabled || full || adding.busy}
      onPress={adding.add}
      right={adding.busy ? <ActivityIndicator /> : undefined}
    />
  );
}

/** How adding a card went: back from the page in another tab, saved, turned down, or an error on the way. */
export function AddCardNotes({ adding }: { adding: AddingCard }) {
  const c = useColors();
  return (
    <>
      {adding.away ? (
        <View style={[styles.away, { backgroundColor: c.surface2 }]}>
          <Text variant="small">Finished on the payment page? Come back here and check your card.</Text>
          <Button kind="secondary" small label="Check my card" onPress={adding.checkAway} loading={adding.busy} />
        </View>
      ) : null}
      {adding.outcome ? (
        <Text tone={adding.outcome.tone} accessibilityLiveRegion="polite">
          {adding.outcome.text}
        </Text>
      ) : null}
      {adding.error ? (
        <Text tone="danger" accessibilityLiveRegion="polite">
          {adding.error}
        </Text>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  away: { borderRadius: 12, padding: 14, gap: 10, alignItems: 'flex-start' },
});
