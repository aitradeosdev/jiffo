import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useSession } from '@/auth/session';
import { ApiError, errorMessage } from '@/api/client';
import { naira } from '@/money';
import { cardLabel } from '@/payments/cards';
import { AnotherCard } from '@/payments/another-card';
import { paymentNeededOf, paymentOutcome, paymentPendingOf, type BankPayment, type PayHow } from '@/payments/bank-pay';
import { BankPaymentCard } from '@/payments/bank-payment-card';
import { bankStepOf, bankStepText, cardDeclined } from '@/payments/errand-pay';
import { PayNeededSheet, type PayNeed } from '@/payments/pay-needed';
import { useBankStep } from '@/payments/use-bank-step';
import { useColors } from '@/theme/theme';
import { fonts } from '@/theme/tokens';
import { Button, Field, Text } from '@/ui/kit';
import { Avatar, Icon } from '@/ui/parts';
import { PageFooter } from '@/ui/floating';
import { COMPLETED_BY_TEXT, stepTime } from './stage';
import { NoMatch } from './no-match';
import { Lines } from './trip';
import type { ErrandView } from './types';

const TIPS = [0, 20_000, 50_000, 100_000];

/**
 * After hand-off: the receipt, a star rating and an optional tip, all going to the agent. A tip on an errand paid
 * from the bank is paid by card, or by transfer or USSD: then it shows how to pay until the money is in.
 */
export function CustomerRate({
  errand,
  reload,
}: {
  errand: ErrandView;
  /** Asks for the errand again, as it changes here. */
  reload: () => void;
}) {
  const c = useColors();
  const { api } = useSession();
  const [stars, setStars] = useState(0);
  const [comment, setComment] = useState('');
  const [tip, setTip] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tipped, setTipped] = useState(!!errand.tipped);
  const [rated, setRated] = useState(!!errand.ratedByMe);
  const bankStep = useBankStep();
  // The errand as last changed here (its card, after picking another for the tip), and whether its card was
  // turned down.
  const [current, setCurrent] = useState(errand);
  const [declined, setDeclined] = useState(false);
  /** The tip needs paying, with no card to charge it to: the customer chooses how. */
  const [need, setNeed] = useState<PayNeed | null>(null);
  /** The tip asked of the customer's bank here, until the errand comes back showing it. */
  const [asked, setAsked] = useState<BankPayment | null>(null);
  // Its money came in: the agent has the tip.
  useEffect(() => {
    if (errand.tipped) setTipped(true);
  }, [errand.tipped]);
  // The errand as the API has it now says what the tip waits for: a newer account number, or none once it closed.
  useEffect(() => setAsked(null), [errand]);
  // How to pay a tip from the bank, until it is paid: as the errand shows it (asked here or before), or as just asked.
  const waiting = tipped ? null : errand.payment?.purpose === 'tip' ? errand.payment : asked;
  const pickCard = async (cardId: string) => {
    try {
      setCurrent(await api.put<ErrandView>(`/v1/errands/${errand.id}/card`, { cardId }));
      setError(null);
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    }
  };
  const name = errand.agent?.firstName ?? 'your agent';
  const dropoff = errand.stops.find((s) => s.kind === 'dropoff');
  const when = stepTime(errand, 4);
  const how = errand.completedBy ? COMPLETED_BY_TEXT[errand.completedBy] : 'completed';
  // Item money counts only if it was locked; an unlocked amount was never paid.
  const items = errand.itemsLocked ? (errand.itemAmountKobo ?? 0) : 0;
  const tipNow = tipped || waiting ? 0 : tip;
  const total = errand.feeKobo + errand.serviceFeeKobo + items + tipNow;

  const finish = () => {
    reload();
    router.replace('/home');
  };

  /**
   * Pays a tip: 'paid' once it has gone to the agent; 'choose' while the customer is asked how to pay it; 'waiting'
   * once it is asked of their bank, shown here until the money is in; 'failed' with the reason shown. `pay`: how,
   * when there's no card to charge it to.
   */
  const payTip = async (amountKobo: number, pay?: PayHow): Promise<'paid' | 'choose' | 'waiting' | 'failed'> => {
    try {
      await api.post(`/v1/errands/${errand.id}/tip`, { amountKobo, ...(pay ? { pay } : {}) });
    } catch (e) {
      const shortKobo = paymentNeededOf(e);
      if (shortKobo !== null) {
        setNeed({ shortKobo, what: 'your tip' });
        return 'choose';
      }
      const payment = paymentPendingOf(e);
      if (payment) {
        setNeed(null);
        setAsked(payment);
        reload();
        return 'waiting';
      }
      // A tip by card the bank asked the customer to confirm: once paid, it has gone to the agent.
      const step = bankStepOf(e);
      if (step) {
        const result = await bankStep(errand.id, step);
        if (result !== 'paid') {
          setError(bankStepText(result));
          // A card picked just for the tip isn't the errand's own: picking again is enough.
          setDeclined(result === 'failed' && !pay);
          return 'failed';
        }
      } else if (!(e instanceof ApiError && e.code === 'already_tipped')) throw e;
    }
    setNeed(null);
    setTipped(true);
    setDeclined(false);
    return 'paid';
  };

  const rate = async () => {
    if (!stars || rated) return;
    try {
      await api.post(`/v1/errands/${errand.id}/rating`, { stars, comment: comment.trim() || undefined });
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'already_rated')) throw e;
    }
    setRated(true);
  };

  /** Sends the tip and rating, then goes home; stays while the tip waits on the customer. */
  const submit = async (pay?: PayHow) => {
    setBusy(true);
    setError(null);
    try {
      // Paying a tip shown from the bank another way, chosen from the sheet.
      const amountKobo = waiting && pay ? waiting.amountKobo : tipNow;
      if (amountKobo) {
        const paid = await payTip(amountKobo, pay);
        if (paid === 'failed' || paid === 'choose') return;
        if (paid === 'waiting') {
          // The rating goes in meanwhile; the customer stays to see how to pay.
          await rate();
          return;
        }
        // Paid another way than the bank payment shown: stays to show it went through.
        if (waiting) return;
      }
      await rate();
      finish();
    } catch (e) {
      setError(errorMessage(e));
      if (cardDeclined(e) && !pay) setDeclined(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SafeAreaView style={[styles.fill, { backgroundColor: c.surface }]} edges={['top', 'bottom']}>
      <ScrollView contentContainerStyle={styles.body}>
        <View style={styles.hero}>
          <View style={[styles.tick, { backgroundColor: c.brand2 }]}>
            <Icon name="check" size={36} weight={2.8} color={c.onBrand} />
          </View>
          <Text variant="title" accessibilityRole="header" style={{ textAlign: 'center' }}>
            Delivered to {dropoff?.label ?? 'your drop-off'}
          </Text>
          <Text variant="sub" tone="ink3">
            {when ? `${when} · ` : ''}
            {how}
          </Text>
        </View>

        <View style={[styles.block, { alignItems: 'center' }]}>
          <Avatar name={name} size={64} />
          {rated ? (
            <Text variant="heading" style={{ textAlign: 'center' }}>
              Thanks for rating {name}
            </Text>
          ) : (
            <>
              <Text variant="heading" style={{ textAlign: 'center' }}>
                How was your errand with {name}?
              </Text>
              <View style={styles.stars} accessibilityRole="radiogroup" accessibilityLabel="Rating">
                {[1, 2, 3, 4, 5].map((n) => (
                  <Pressable
                    key={n}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: n === stars }}
                    accessibilityLabel={`${n} star${n > 1 ? 's' : ''}`}
                    onPress={() => setStars(n)}
                    style={({ pressed }) => [styles.star, { transform: [{ scale: pressed ? 1.2 : 1 }] }]}
                  >
                    <Icon
                      name="star"
                      size={34}
                      weight={1.6}
                      filled={n <= stars}
                      color={n <= stars ? c.ink : c.surface3}
                    />
                  </Pressable>
                ))}
              </View>
              {stars ? (
                <View style={{ alignSelf: 'stretch' }}>
                  <Field
                    label="Anything to add? (optional)"
                    value={comment}
                    onChangeText={setComment}
                    maxLength={500}
                    multiline
                  />
                </View>
              ) : null}
            </>
          )}
        </View>

        <View style={styles.block}>
          <Text variant="sec" accessibilityRole="header">
            {tipped ? `You tipped ${name}` : 'Add a tip'}
          </Text>
          {tipped ? (
            <Text variant="note" tone="ink3">
              All of it goes to {name}. Thank you.
            </Text>
          ) : waiting ? (
            <>
              <BankPaymentCard
                payment={waiting}
                outcome={paymentOutcome(waiting)}
                onRenew={waiting.method === 'transfer' ? () => void submit({ method: 'transfer' }) : undefined}
                renewing={busy}
              />
              <Button
                kind="secondary"
                label="Pay another way"
                disabled={busy}
                onPress={() => setNeed({ shortKobo: waiting.amountKobo, what: 'your tip' })}
              />
            </>
          ) : (
            <>
              <Text variant="note" tone="ink3" style={{ marginTop: -6 }}>
                It goes to {name} in full
                {current.payWith === 'card' && current.card
                  ? `, charged to your ${cardLabel(current.card)}.`
                  : current.payWith === 'transfer' || current.payWith === 'ussd'
                    ? '. Pay it by card, bank transfer or USSD.'
                    : '.'}
              </Text>
              <View style={styles.tips}>
                {TIPS.map((t) => (
                  <Pressable
                    key={t}
                    accessibilityRole="button"
                    accessibilityState={{ selected: tip === t }}
                    accessibilityLabel={t ? `Tip ${naira(t)}` : 'No tip'}
                    onPress={() => setTip(t)}
                    style={[styles.tipBtn, { backgroundColor: tip === t ? c.ink : c.surface2 }]}
                  >
                    <Text style={[styles.tipText, { color: tip === t ? c.onInk : c.ink }]}>
                      {t ? naira(t) : 'None'}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </>
          )}
        </View>

        {errand.agent ? (
          <View style={styles.block}>
            <NoMatch errand={errand} name={name} />
          </View>
        ) : null}

        <View style={styles.block}>
          <Text variant="sec" accessibilityRole="header">
            Receipt
          </Text>
          <Lines
            rows={[
              ['Errand fee', naira(errand.feeKobo)],
              ['Service fee', naira(errand.serviceFeeKobo)],
              ...(items ? ([['Items (receipt)', naira(items)]] as const) : []),
              ...(tipNow ? ([['Tip', naira(tipNow)]] as const) : []),
            ]}
            total={['Total', naira(total)]}
          />
        </View>
        {error ? (
          <Text tone="danger" accessibilityLiveRegion="polite">
            {error}
          </Text>
        ) : null}
        {declined && !tipped ? <AnotherCard errand={current} onPick={pickCard} /> : null}
      </ScrollView>
      <PageFooter>
        <Button label={(stars && !rated) || tipNow ? 'Submit' : 'Done'} onPress={() => submit()} loading={busy} />
      </PageFooter>
      <PayNeededSheet
        need={need}
        onPay={(how) => void submit(how)}
        onClose={() => setNeed(null)}
        busy={busy}
        error={need ? error : null}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  body: { paddingHorizontal: 16, paddingTop: 28, paddingBottom: 28, gap: 22 },
  hero: { alignItems: 'center', gap: 8, paddingTop: 8, paddingBottom: 4 },
  tick: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center' },
  block: { gap: 12 },
  stars: { flexDirection: 'row', justifyContent: 'center', gap: 6 },
  star: { width: 50, height: 50, alignItems: 'center', justifyContent: 'center' },
  tips: { flexDirection: 'row', gap: 8 },
  tipBtn: { flex: 1, height: 46, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  tipText: { fontFamily: fonts.bold, fontSize: 15 },
});
