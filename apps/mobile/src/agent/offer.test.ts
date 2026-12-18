import { describe, expect, it } from 'vitest';
import {
  asOffered,
  barShare,
  customerLine,
  customerName,
  isOfferPush,
  isPushForOffer,
  offerEndsAt,
  afterAccepting,
  offerFacts,
  offlineMessage,
  secondsToGo,
  type Offer,
} from './offer';

const offer: Offer = {
  id: 'offer-1',
  expiresAt: '2026-11-21T10:00:20.000Z',
  secondsLeft: 20,
  windowSeconds: 20,
  agentEarnsKobo: 212_500,
  counts: true,
  backToBack: false,
  paired: false,
  errand: {
    id: 'errand-1',
    categoryKey: 'parcel',
    feeKobo: 250_000,
    buy: false,
    urgent: true,
    stopCount: 2,
    scheduledFor: null,
  },
  pickup: { area: 'Awoyaya, Lagos', km: 1.2 },
  dropoff: { area: 'Lekki Phase 1, Lagos', km: 9.8 },
  customer: { firstName: 'Ada', lastInitial: 'O', rating: 4.8, completedErrands: 12 },
};

/** An urgent errand offered to this agent alone, ringing, for a short time (docs/matching.md, M6). */
describe('an offer', () => {
  it("counts down from the server's seconds left, not the phone's clock", () => {
    // The phone's clock is two minutes slow: the offer still gets its 20 seconds.
    const received = Date.parse('2026-11-21T09:58:00.000Z');
    const ends = offerEndsAt(offer, received);
    expect(secondsToGo(ends, received)).toBe(20);
    expect(secondsToGo(ends, received + 500)).toBe(20);
    expect(secondsToGo(ends, received + 1_000)).toBe(19);
    expect(secondsToGo(ends, received + 19_001)).toBe(1);
    expect(secondsToGo(ends, received + 20_000)).toBe(0);
    expect(secondsToGo(ends, received + 60_000)).toBe(0);
  });

  it('says who the customer is without their full name', () => {
    // Customers don't check their ID, so none is called verified.
    expect(customerLine(offer.customer)).toBe('Ada O. · 4.8 ★ · 12 errands');
    expect(customerLine({ firstName: 'Ada', lastInitial: null, rating: null, completedErrands: 1 })).toBe(
      'Ada · 1 errand',
    );
    expect(customerLine({ firstName: null, lastInitial: null, rating: null, completedErrands: 0 })).toBe(
      'A new customer',
    );
  });

  it('shows customers, from their own account, what an offer tells agents about them', () => {
    // Built as the API builds an offer's customer: the first name, the last name's initial, and the same numbers.
    const seen = asOffered({ firstName: 'Ada', lastName: ' obi ' }, { ratingAvg: 4.8, errandsCompleted: 12 });
    expect(seen).toEqual(offer.customer);
    expect(customerName(seen)).toBe('Ada O.');
    expect(customerLine(seen)).toBe('Ada O. · 4.8 ★ · 12 errands');
    const fresh = { ratingAvg: null, errandsCompleted: 0 };
    expect(customerName(asOffered({ firstName: 'Ada', lastName: null }, fresh))).toBe('Ada');
    expect(customerName(asOffered({ firstName: 'Ada', lastName: '  ' }, fresh))).toBe('Ada');
    expect(customerName(asOffered({ firstName: null, lastName: 'Obi' }, fresh))).toBeNull();
    expect(customerLine(asOffered({ firstName: 'Ada', lastName: 'Obi' }, fresh))).toBe('Ada O.');
  });

  it('lists what the errand involves', () => {
    expect(offerFacts(offer)).toEqual(['Now', '2 stops']);
    // Back to back (M10): after the errand they are on, not now.
    expect(offerFacts({ ...offer, backToBack: true })).toEqual(['After the errand you are on', '2 stops']);
    // Two at once (M13): carried with it, now.
    expect(offerFacts({ ...offer, paired: true })).toEqual(['With the errand you are on', '2 stops']);
    expect(offerFacts({ ...offer, errand: { ...offer.errand, buy: true, stopCount: 3 } })).toEqual([
      'Now',
      '3 stops',
      'You buy the items',
    ]);
    expect(offerFacts({ ...offer, errand: { ...offer.errand, scheduledFor: '2026-11-21T15:00:00.000Z' } })[0]).toMatch(
      /^Scheduled/,
    );
  });

  it('knows an offer push from any other', () => {
    expect(isOfferPush({ type: 'errand.offer', offerId: 'offer-1' })).toBe(true);
    expect(isOfferPush({ type: 'errand.updated' })).toBe(false);
    expect(isOfferPush(null)).toBe(false);
    expect(isOfferPush('errand.offer')).toBe(false);
  });

  it('says why Jiffo took the agent offline', () => {
    expect(offlineMessage('missed_offers')).toMatch(/missed .*offers in a row/i);
    expect(offlineMessage(null)).toBeNull();
    expect(offlineMessage(undefined)).toBeNull();
    // A reason this app doesn't know yet still tells them they're offline.
    expect(offlineMessage('something_new')).toMatch(/offline/i);
  });
});

describe("an offer's push", () => {
  it('is found by its data when the app showed it, or by its tag when the phone did', () => {
    // Shown by the app (open at the time): the push's data is there.
    expect(isPushForOffer({ identifier: 'abc', data: { type: 'errand.offer', offerId: 'offer-1' } }, 'offer-1')).toBe(
      true,
    );
    // Shown by the phone (app in the background): only the tag the server set says which offer it was.
    expect(
      isPushForOffer(
        { identifier: 'expo-notifications://foreign_notifications?tag=offer-1&id=0', data: {} },
        'offer-1',
      ),
    ).toBe(true);
    expect(
      isPushForOffer(
        { identifier: 'expo-notifications://foreign_notifications?tag=offer-12&id=0', data: {} },
        'offer-1',
      ),
    ).toBe(false);
    expect(isPushForOffer({ identifier: 'abc', data: { type: 'errand.offer', offerId: 'offer-2' } }, 'offer-1')).toBe(
      false,
    );
    expect(isPushForOffer({ identifier: 'abc', data: { type: 'chat.message' } }, 'offer-1')).toBe(false);
  });
});

describe('the countdown bar', () => {
  it("shows what's left of the whole window, however late the app asked", () => {
    expect(barShare(20, 20)).toBe(1);
    expect(barShare(4, 20)).toBeCloseTo(0.2);
    expect(barShare(0, 20)).toBe(0);
    expect(barShare(25, 20)).toBe(1);
    expect(barShare(5, 0)).toBe(0);
  });

  it('opens the errand taken, unless it waits behind the one they are on', () => {
    expect(afterAccepting(offer)).toBe('/errand/errand-1');
    // Back to back (M10): they stay on the errand they are carrying out; the next one starts after it.
    expect(afterAccepting({ ...offer, backToBack: true })).toBeNull();
    // Two at once (M13): carried now, so it opens like any other.
    expect(afterAccepting({ ...offer, paired: true })).toBe('/errand/errand-1');
  });
});
