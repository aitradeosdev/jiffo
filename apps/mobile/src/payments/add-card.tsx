import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, View } from 'react-native';
import * as Crypto from 'expo-crypto';
import * as WebBrowser from 'expo-web-browser';
import { errorMessage } from '@/api/client';
import { useCountryConfig } from '@/api/useCountryConfig';
import type { useResource } from '@/api/useResource';
import { useSession } from '@/auth/session';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { Row } from '@/ui/parts';
import {
  addCardNote,
  cardCheckStarter,
  checkOutcome,
  settleCheck,
  withCard,
  type CardCheck,
  type CardRules,
  type ConfirmResult,
  type SavedCard,
} from './cards';
import { cardReturnUrl } from './return-url';

/** The customer's saved cards, as a screen loads them. */
export type CardsResource = ReturnType<typeof useResource<{ cards: SavedCard[] }>>;

export interface AddingCard {
  /** Opens the payment partner's page that adds a card. */
  add: () => void;
  /** Asks again how the page went: back from it on the web, or after no answer came yet. */
  checkAway: () => void;
  /** Forgets what the last try came to, for a sheet opened again. */
  clear: () => void;
  busy: boolean;
  /** A check not known to be paid or not yet, which the customer can ask about again. */
  away: boolean;
  outcome: ReturnType<typeof checkOutcome> | null;
  error: string | null;
  /** What adding a card costs and how many fit, as admin set them (null before settings load). */
  rules: CardRules | null;
  /** The cards kept, expired ones too; null until they have loaded. */
  saved: number | null;
}

/**
 * Adding a card, from wherever the customer is: the payment partner's own page opens, with a small payment that is
 * given straight back, so the card's details never pass through Jiffo. On a phone the page closes by itself when
 * done and the app asks how it went; on the web it opens in another tab. A card saved goes into `cards` at once, and
 * `onSaved` hears of it.
 */
export function useAddCard(cards: CardsResource, onSaved?: (card: SavedCard) => void): AddingCard {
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
  const latest = useRef({ cards, onSaved });
  useEffect(() => {
    latest.current = { cards, onSaved };
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const confirm = async (check: CardCheck) => {
    let result: ConfirmResult;
    try {
      result = await settleCheck(() =>
        api.post<ConfirmResult>('/v1/payment-methods/cards/confirm', { reference: check.reference }),
      );
    } catch (e) {
      // The page may have taken the payment: it can be asked about again.
      if (mounted.current) setAway(check);
      throw e;
    }
    if (!mounted.current) return;
    setError(null);
    setOutcome(checkOutcome(result, { amountKobo: check.amountKobo, maxCards: rules?.maxSaved ?? null }));
    // Still pending: a webhook may save it later, and nothing tells the screen, so the customer can ask again.
    setAway(result.status === 'pending' ? check : null);
    const { cards: list, onSaved: saved } = latest.current;
    if (result.status === 'saved') {
      const card = result.card;
      list.setData((now) => ({ cards: withCard(now?.cards ?? [], card) }));
      saved?.(card);
    }
    void list.reload();
  };

  /** Runs one step at a time. A fresh start forgets the last answer; asking again keeps it up until the next. */
  const run = async (work: () => Promise<void>, fresh = true) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    if (fresh) {
      setError(null);
      setOutcome(null);
    }
    try {
      await work();
    } catch (e) {
      if (mounted.current) setError(errorMessage(e));
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const add = () =>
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
    });

  const checkAway = () => {
    if (away) void run(() => confirm(away), false);
  };

  const clear = useCallback(() => {
    setOutcome(null);
    setError(null);
  }, []);

  return {
    add,
    checkAway,
    clear,
    busy,
    away: !!away,
    outcome,
    error,
    rules,
    saved: cards.data ? cards.data.cards.length : null,
  };
}

/** The row that adds a card, with what the check costs under it; waits for the cards, to know whether one fits. */
export function AddCardRow({ adding, disabled }: { adding: AddingCard; disabled?: boolean }) {
  const full = adding.rules !== null && adding.saved !== null && adding.saved >= adding.rules.maxSaved;
  return (
    <Row
      icon="plus"
      title="Add a card"
      subtitle={addCardNote(adding.rules, adding.saved ?? 0)}
      subtitleLines={2}
      disabled={disabled || adding.saved === null || full || adding.busy}
      onPress={adding.add}
      right={adding.busy ? <ActivityIndicator /> : undefined}
    />
  );
}

/**
 * How adding a card went: saved, turned down, an error on the way, or not known yet. Until it is known, the
 * customer can ask again, as on the web, where the page opens in another tab.
 */
export function AddCardNotes({ adding }: { adding: AddingCard }) {
  const c = useColors();
  const said = adding.error
    ? { tone: 'danger' as const, text: adding.error }
    : adding.outcome
      ? { tone: adding.outcome.tone, text: adding.outcome.text }
      : null;
  if (adding.away) {
    return (
      <View style={[styles.away, { backgroundColor: c.surface2 }]}>
        <Text variant="small" tone={said?.tone ?? 'ink'} accessibilityLiveRegion="polite">
          {said?.text ?? 'Finished on the payment page? Come back here and check your card.'}
        </Text>
        <Button kind="secondary" small label="Check my card" onPress={adding.checkAway} loading={adding.busy} />
      </View>
    );
  }
  return said ? (
    <Text tone={said.tone} accessibilityLiveRegion="polite">
      {said.text}
    </Text>
  ) : null;
}

const styles = StyleSheet.create({
  away: { borderRadius: 12, padding: 14, gap: 10, alignItems: 'flex-start' },
});
