import { describe, expect, it } from 'vitest';
import {
  applyBps,
  assertKobo,
  commission,
  commissionBpsFor,
  formatNaira,
  suggestedFee,
  holdsEarnings,
  nairaToKobo,
  serviceFee,
  splitFeeEscrow,
} from '../src/money';
import { CountrySettingsSchema, NIGERIA_DEFAULT_SETTINGS, publicSettings } from '../src/settings';
import { normaliseIdNumber, yearsOld } from '../src/identity';

describe('money', () => {
  it('converts naira to whole kobo', () => {
    expect(nairaToKobo(1500)).toBe(150_000);
    expect(nairaToKobo(0.1 + 0.2)).toBe(30);
  });

  it('rejects fractional or negative kobo', () => {
    expect(() => assertKobo(1.5)).toThrow(RangeError);
    expect(() => assertKobo(-1)).toThrow(RangeError);
  });

  it('applies basis points with half-up rounding', () => {
    expect(applyBps(150_000, 1_500)).toBe(22_500);
    expect(applyBps(5, 1_000)).toBe(1); // 0.5 kobo rounds up
    expect(applyBps(4, 1_000)).toBe(0);
  });

  it('holds the service fee between its minimum and cap', () => {
    const rule = NIGERIA_DEFAULT_SETTINGS.fees;
    expect(serviceFee(150_000, rule)).toBe(15_000);
    expect(serviceFee(50_000, rule)).toBe(10_000); // minimum
    expect(serviceFee(5_000_000, rule)).toBe(100_000); // cap
  });

  it('charges commission on the errand fee only', () => {
    expect(commission(200_000, NIGERIA_DEFAULT_SETTINGS.fees.commissionBps.bronze)).toBe(30_000);
  });

  it('uses the launch commission while it is on', () => {
    const fees = NIGERIA_DEFAULT_SETTINGS.fees;
    expect(commissionBpsFor(fees, 'gold')).toBe(1_000);
    expect(commissionBpsFor({ ...fees, launchCommissionBps: 500 }, 'gold')).toBe(500);
  });

  it('splits the fee escrow so the parts add up', () => {
    const split = splitFeeEscrow({ feeKobo: 250_001, serviceFeeKobo: 25_000, commissionBps: 1_500 });
    expect(split).toEqual({ agentKobo: 212_501, commissionKobo: 37_500, serviceFeeKobo: 25_000, escrowKobo: 275_001 });
    expect(split.agentKobo + split.commissionKobo + split.serviceFeeKobo).toBe(split.escrowKobo);
  });

  it('holds earnings for Bronze only', () => {
    expect(holdsEarnings('bronze')).toBe(true);
    expect(holdsEarnings('silver')).toBe(false);
  });

  it('suggests a fee from distance, in ₦100 steps, never below the minimum', () => {
    const pricing = NIGERIA_DEFAULT_SETTINGS.pricing; // ₦500 base, ₦200 per km, ₦1,000 minimum
    expect(suggestedFee(pricing, 0)).toBe(100_000);
    expect(suggestedFee(pricing, 5_000)).toBe(150_000);
    expect(suggestedFee(pricing, 5_250)).toBe(160_000); // ₦1,550 rounds up to ₦1,600
  });

  it('formats naira for display', () => {
    expect(formatNaira(150_000)).toBe('₦1,500');
    expect(formatNaira(150_050)).toBe('₦1,500.50');
  });
});

describe('country settings', () => {
  it('reads settings saved before the withdrawal limit and the transfer account timer existed', () => {
    const old = structuredClone(NIGERIA_DEFAULT_SETTINGS) as {
      limits: Partial<typeof NIGERIA_DEFAULT_SETTINGS.limits>;
      timers: Partial<typeof NIGERIA_DEFAULT_SETTINGS.timers>;
    };
    delete old.limits.minWithdrawalKobo;
    delete old.timers.depositAccountMinutes;
    const parsed = CountrySettingsSchema.parse(old);
    expect(parsed.limits.minWithdrawalKobo).toBe(10_000);
    expect(parsed.timers.depositAccountMinutes).toBe(30);
  });

  it('reads settings saved with the wallet top-up limits of before, leaving them out', () => {
    const old = { ...structuredClone(NIGERIA_DEFAULT_SETTINGS), limits: {} as Record<string, unknown> };
    Object.assign(old.limits, NIGERIA_DEFAULT_SETTINGS.limits, { minDepositKobo: 10_000, maxDepositKobo: null });
    const parsed = CountrySettingsSchema.parse(old);
    expect(parsed.limits).not.toHaveProperty('minDepositKobo');
    expect(parsed.limits).not.toHaveProperty('maxDepositKobo');
  });

  it('reads settings saved before saved cards existed', () => {
    const old = structuredClone(NIGERIA_DEFAULT_SETTINGS) as {
      limits: Partial<typeof NIGERIA_DEFAULT_SETTINGS.limits>;
    };
    delete old.limits.cardCheckKobo;
    delete old.limits.maxSavedCards;
    delete old.limits.cardChecksPerDay;
    const parsed = CountrySettingsSchema.parse(old);
    expect(parsed.limits).toMatchObject({ cardCheckKobo: 5_000, maxSavedCards: 5, cardChecksPerDay: 5 });
  });

  it('keeps the card check small and the card limits sensible', () => {
    const withLimits = (limits: Partial<typeof NIGERIA_DEFAULT_SETTINGS.limits>) =>
      CountrySettingsSchema.safeParse({
        ...NIGERIA_DEFAULT_SETTINGS,
        limits: { ...NIGERIA_DEFAULT_SETTINGS.limits, ...limits },
      }).success;
    expect(withLimits({ cardCheckKobo: 0 })).toBe(false);
    expect(withLimits({ cardCheckKobo: 100_001 })).toBe(false);
    expect(withLimits({ cardCheckKobo: 100_000 })).toBe(true);
    expect(withLimits({ maxSavedCards: 0 })).toBe(false);
    expect(withLimits({ maxSavedCards: 21 })).toBe(false);
    expect(withLimits({ cardChecksPerDay: 0 })).toBe(false);
    expect(withLimits({ cardChecksPerDay: 51 })).toBe(false);
  });

  it('accepts the Nigerian defaults', () => {
    expect(CountrySettingsSchema.parse(NIGERIA_DEFAULT_SETTINGS)).toEqual(NIGERIA_DEFAULT_SETTINGS);
  });

  it('rejects a service fee minimum above its cap', () => {
    const bad = structuredClone(NIGERIA_DEFAULT_SETTINGS);
    bad.fees.serviceFeeMinKobo = 200_000;
    expect(CountrySettingsSchema.safeParse(bad).success).toBe(false);
  });

  it('keeps limits and the identity provider out of the public settings', () => {
    const pub = publicSettings(NIGERIA_DEFAULT_SETTINGS);
    expect(pub).not.toHaveProperty('limits');
    expect(pub.identity).not.toHaveProperty('provider');
    expect(pub.fees).not.toHaveProperty('commissionBps');
    // Customers have no wallet: only agents' withdrawals have a smallest amount.
    expect(pub.wallet).toEqual({ minWithdrawalKobo: 10_000 });
    // What adding a card costs and how many a customer can keep, for the app to say; not the daily try limit.
    expect(pub.cards).toEqual({ checkKobo: 5_000, maxSaved: 5 });
    // Whether urgent errands are offered one agent at a time, so the customer's app says how it's matched.
    expect(pub.matching).toEqual({ boardRadiusKm: 10, offers: true });
  });
});

describe('ID numbers', () => {
  it('normalises spacing and checks the format', () => {
    expect(normaliseIdNumber('nin', '2201 384 5576')).toBe('22013845576');
    expect(normaliseIdNumber('nin', '2201')).toBeNull();
    expect(normaliseIdNumber('drivers_licence', 'lag12345aa12')).toBe('LAG12345AA12');
  });

  it('counts a birthday only once it has come', () => {
    const on = (iso: string) => new Date(`${iso}T12:00:00Z`);
    expect(yearsOld('2008-06-15', on('2026-06-14'))).toBe(17);
    expect(yearsOld('2008-06-15', on('2026-06-15'))).toBe(18);
    expect(yearsOld('2008-02-29', on('2026-02-28'))).toBe(17);
    expect(yearsOld('2008-02-29', on('2026-03-01'))).toBe(18);
  });
});

describe('settings saved when customers checked their ID', () => {
  it('still read, without the customer check, its IDs or the ways to add money they named', () => {
    const old = structuredClone(NIGERIA_DEFAULT_SETTINGS) as unknown as Record<string, Record<string, unknown>>;
    old.identity = { ...old.identity, customerCheck: true, customerIdTypes: ['nin', 'drivers_licence'] };
    old.topUps = { oneTimeAccount: true, fixedAccount: true };
    const read = CountrySettingsSchema.parse(old) as unknown as Record<string, Record<string, unknown>>;
    expect(read.identity).not.toHaveProperty('customerCheck');
    expect(read.identity).not.toHaveProperty('customerIdTypes');
    expect(read).not.toHaveProperty('topUps');
    expect(read.identity!.agentIdTypes).toEqual(['nin', 'bvn']);
  });

  it('tell neither app of a customer check', () => {
    const shown = publicSettings(NIGERIA_DEFAULT_SETTINGS) as unknown as Record<string, Record<string, unknown>>;
    expect(shown.identity).toEqual({ agentIdTypes: ['nin', 'bvn'], agentCheck: true });
    expect(shown).not.toHaveProperty('topUps');
  });
});
