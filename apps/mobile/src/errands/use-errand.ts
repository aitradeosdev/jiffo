import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect, useIsFocused } from 'expo-router';
import type { ErrandEvent } from '@jiffo/shared';
import { useSession } from '@/auth/session';
import { ApiError, errorMessage } from '@/api/client';
import { useResource } from '@/api/useResource';
import { paidChange, paymentFor, paymentNeededOf, paymentPendingOf, type PayHow } from '@/payments/bank-pay';
import { bankStepOf, bankStepText, cardDeclined } from '@/payments/errand-pay';
import type { PayNeed } from '@/payments/pay-needed';
import { useBankStep } from '@/payments/use-bank-step';
import { useErrandSubscription, useRealtimeEvent } from '@/realtime/realtime';
import type { ErrandView } from './types';

/**
 * One errand, kept live, with its actions. Shared by the customer's tracker and chat so both show the
 * same state and refusals.
 */
export function useErrand(id: string | undefined) {
  const { api } = useSession();
  const { data: errand, error, reload, setData } = useResource<ErrandView>(id ? `/v1/errands/${id}` : null);
  const [busy, setBusy] = useState<ErrandEvent | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** How much a refused fee raise was short by, to offer a top-up. */
  const [shortKobo, setShortKobo] = useState<number | null>(null);
  /** The errand's card was turned down: another can be picked. Kept until a step goes through. */
  const [declined, setDeclined] = useState(false);
  /** A step refused for money the customer hasn't paid: sent again once they choose how to pay. */
  const [need, setNeed] = useState<{ event: ErrandEvent; data?: Record<string, unknown>; shortKobo: number } | null>(
    null,
  );
  const bankStep = useBankStep();
  useErrandSubscription(id);
  // The tracker stays mounted under the chat. Only the screen in front fetches; one behind notes that it
  // missed an update and catches up when it comes back to the front.
  const focused = useIsFocused();
  const missed = useRef(false);
  const hasPhotos = !!errand?.photos && (errand.photos.items.length > 0 || !!errand.photos.dropoff);
  const photosShown = useRef(hasPhotos);
  photosShown.current = hasPhotos;
  // The same update arrives on the errand's room and the user's own room: reload once per new version.
  useRealtimeEvent<{ errandId: string; version: number }>('errand.updated', (u) => {
    if (u.errandId !== id || (errand && u.version <= errand.version)) return;
    if (focused) reload();
    else missed.current = true;
  });
  // The errand carried with this one changed (M13): no new version here, so asked for again, for the stops.
  useRealtimeEvent<{ errandId: string }>('errand.alongside', (u) => {
    if (u.errandId !== id) return;
    if (focused) reload();
    else missed.current = true;
  });
  // An urgent errand's search reached further, or opened to everyone (M8): no new version, so asked for here.
  useRealtimeEvent<{ errandId: string }>('errand.search', (u) => {
    if (u.errandId !== id) return;
    if (focused) reload();
    else missed.current = true;
  });
  // Money from the customer's bank came in: what it paid for may have gone ahead, or a tip reached the agent.
  useRealtimeEvent<{ errandId: string }>('errand.payment', (u) => {
    if (u.errandId !== id) return;
    if (focused) reload();
    else missed.current = true;
  });
  // Coming back (from a top-up or the chat, say), an old refusal no longer applies.
  useFocusEffect(
    useCallback(() => {
      setActionError(null);
      setShortKobo(null);
      setNeed(null);
      // Also refresh photo links, which may have expired while another screen was in front.
      if (missed.current || photosShown.current) {
        missed.current = false;
        reload();
      }
    }, [reload]),
  );
  // Photo links expire after 15 minutes: refresh every 10 while there are photos on screen.
  useEffect(() => {
    if (!hasPhotos || !focused) return;
    const timer = setInterval(reload, 10 * 60_000);
    return () => clearInterval(timer);
  }, [hasPhotos, focused, reload]);
  // While a payment from the bank is on screen, looked at again every 20 seconds too, in case the live update that
  // it came in is missed.
  const awaitingBank = !!errand?.payment;
  useEffect(() => {
    if (!awaitingBank || !focused) return;
    const timer = setInterval(reload, 20_000);
    return () => clearInterval(timer);
  }, [awaitingBank, focused, reload]);

  const can = (event: ErrandEvent) => !!errand?.allowedEvents.includes(event);

  /**
   * Sends an event; true when it went through. `pay`: how to pay for it, when it needs money the customer hasn't
   * paid. Without it, such a step asks how (`need`); paid from the bank, it goes ahead once the money is in, and the
   * errand shows how to pay meanwhile (`payment`).
   */
  const act = async (event: ErrandEvent, data?: Record<string, unknown>, pay?: PayHow) => {
    if (!errand) return false;
    setBusy(event);
    setActionError(null);
    setShortKobo(null);
    const send = () =>
      api.post<ErrandView>(`/v1/errands/${errand.id}/events`, {
        event,
        version: errand.version,
        data,
        ...(pay ? { pay } : {}),
      });
    try {
      try {
        setData(await send());
      } catch (e) {
        // The card's bank wants the customer to confirm the charge: once it is paid, the same step goes through
        // again without charging twice.
        const step = bankStepOf(e);
        if (!step) throw e;
        const result = await bankStep(errand.id, step);
        if (result !== 'paid') {
          setActionError(bankStepText(result));
          // A card picked just for this step isn't the errand's own: picking again is enough.
          if (result === 'failed' && !pay) setDeclined(true);
          reload();
          return false;
        }
        setData(await send());
      }
      setDeclined(false);
      setNeed(null);
      return true;
    } catch (e) {
      // Nothing to charge it to: the customer chooses how to pay.
      const shortKobo = paymentNeededOf(e);
      if (shortKobo !== null && paidChange(event)) {
        setNeed({ event, data, shortKobo });
        return false;
      }
      // Asked of their bank: the errand now shows how to pay, and the step goes ahead once the money is in.
      if (paymentPendingOf(e)) {
        setNeed(null);
        reload();
        return false;
      }
      setActionError(errorMessage(e));
      if (e instanceof ApiError && e.code === 'insufficient_funds') {
        setShortKobo(Number(e.details.neededKobo ?? 0) - Number(e.details.balanceKobo ?? 0));
      }
      if (cardDeclined(e) && !pay) setDeclined(true);
      reload();
      return false;
    } finally {
      setBusy(null);
    }
  };

  /** Pays for the step that needed money, the way the customer chose, and sends it again. */
  const payFor = (how: PayHow) => {
    if (need) void act(need.event, need.data, how);
  };
  /** What the customer is asked to pay for, and how, in a sheet: spread onto PayNeededSheet. */
  const payNeeded = {
    need: need
      ? ({
          shortKobo: need.shortKobo,
          what: paymentFor({ purpose: 'errand', for: paidChange(need.event) }),
        } satisfies PayNeed)
      : null,
    onPay: payFor,
    onClose: () => setNeed(null),
    busy: !!need && busy === need.event,
    error: need ? actionError : null,
  };

  /** Pays for the errand with another of the customer's cards from now on; true when it changed. */
  const payWithCard = async (cardId: string) => {
    if (!errand) return false;
    try {
      setData(await api.put<ErrandView>(`/v1/errands/${errand.id}/card`, { cardId }));
      setActionError(null);
      return true;
    } catch (e) {
      setActionError(errorMessage(e));
      return false;
    }
  };

  return {
    errand,
    error,
    reload,
    setData,
    can,
    act,
    busy,
    actionError,
    shortKobo,
    declined,
    payWithCard,
    payNeeded,
  };
}

/** The customer's hand-off PIN, which exists only once the agent marks the errand delivered. */
export function useHandoffPin(errand: ErrandView | null) {
  const { api } = useSession();
  const [pin, setPin] = useState<string | null>(null);
  const id = errand?.id;
  const delivered = errand?.status === 'delivered' && errand.role === 'customer';
  useEffect(() => {
    if (!delivered || !id) return setPin(null);
    api
      .get<{ pin: string }>(`/v1/errands/${id}/pin`)
      .then((r) => setPin(r.pin))
      .catch(() => setPin(null));
  }, [api, id, delivered]);
  return pin;
}
