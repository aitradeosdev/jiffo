import { useEffect, type ReactNode } from 'react';
import { PayNeededSheet } from '@/payments/pay-needed';
import { AwaitingPayment } from './awaiting-payment';
import { EndedErrand } from './ended';
import { ErrandLoading } from './loading';
import { Matching } from './matching';
import { CustomerRate } from './rate';
import { CustomerTrip } from './trip';
import { useNoScreenCapture } from '@/ui/no-screen-capture';
import { useErrand, useHandoffPin } from './use-errand';

/**
 * The customer's view of one errand: matching while it waits for an agent, the live tracker while it
 * runs, the receipt with rating and tip once delivered, and a short summary if it ended unfinished.
 * Its actions come from the server's allowedEvents.
 */
export function CustomerErrand({ id }: { id: string }) {
  const state = useErrand(id);
  const { errand, error, reload, setData, can, act, busy, actionError, shortKobo, declined, payWithCard } = state;
  // Asked over any of its screens when a step needs money there is no card to charge for: how to pay it.
  const asking = (screen: ReactNode) => (
    <>
      {screen}
      <PayNeededSheet {...state.payNeeded} />
    </>
  );
  const pin = useHandoffPin(errand);
  // While the hand-off PIN is on screen, no screenshots or screen recording (docs/security-plan.md, A9).
  useNoScreenCapture('handoff-pin', !!pin);
  // While matching, look again every half minute so the count of agents nearby stays current.
  const matching = errand?.status === 'requested';
  useEffect(() => {
    if (!matching) return;
    const timer = setInterval(reload, 30_000);
    return () => clearInterval(timer);
  }, [matching, reload]);

  if (!errand) return <ErrandLoading error={error} retry={reload} backLabel="Back to home" />;
  if (errand.status === 'requested') {
    return asking(
      <Matching
        errand={errand}
        onCancel={can('cancel') ? () => act('cancel') : undefined}
        cancelling={busy === 'cancel'}
        onRaise={can('raise_fee') ? (amountKobo) => act('raise_fee', { amountKobo }) : undefined}
        raising={busy === 'raise_fee'}
        shortKobo={shortKobo}
        error={actionError}
      />,
    );
  }
  if (errand.status === 'awaiting_payment') {
    return (
      <AwaitingPayment
        errand={errand}
        onPaid={setData}
        onCancel={can('cancel') ? () => act('cancel') : undefined}
        cancelling={busy === 'cancel'}
        error={actionError}
      />
    );
  }
  if (errand.status === 'completed') return <CustomerRate errand={errand} reload={reload} />;
  if (errand.status === 'cancelled' || errand.status === 'expired') return <EndedErrand errand={errand} />;
  return asking(
    <CustomerTrip errand={errand} pin={pin} actions={{ can, act, busy, actionError, declined, payWithCard }} />,
  );
}
