import { useEffect, useState } from 'react';
import { Alert, Platform, Pressable, StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import Constants from 'expo-constants';
import { useSession } from '@/auth/session';
import { errorMessage } from '@/api/client';
import { formatE164 } from '@/auth/phone';
import { useCountryConfig } from '@/api/useCountryConfig';
import { useResource } from '@/api/useResource';
import { useRealtimeEvent } from '@/realtime/realtime';
import { VARIANT } from '@/config';
import { useColors } from '@/theme/theme';
import { fonts } from '@/theme/tokens';
import { Text } from '@/ui/kit';
import { Avatar, Icon } from '@/ui/parts';
import { TabPage } from '@/ui/tab-page';
import { pausedNote, standingFigures, type Standing } from '@/agent/standing';
import { useEmergency } from '@/safety/use-emergency';
import { AgentsSeeYou } from '@/account/agents-see-you';
import type { SavedCard } from '@/payments/cards';
import { PaymentMethods } from '@/payments/payment-methods';

interface Stats {
  ratingAvg: number | null;
  ratingCount: number;
  errandsCompleted: number;
  disputes: number;
}

/**
 * Account, after the prototype: who you are (for customers, with how agents see them), your numbers, how you pay or
 * what you set as an agent, and signing out.
 */
export default function Account() {
  const c = useColors();
  const { api, user, signOut } = useSession();
  const { config } = useCountryConfig();
  const stats = useResource<Stats>('/v1/me/stats');
  // An agent's acceptance rate, completion rate and errands left this week, beside their rating (M9).
  const standing = useResource<Standing>(VARIANT === 'agent' ? '/v1/agent/standing' : null);
  // The customer's saved cards, kept here rather than on a page of their own.
  const cards = useResource<{ cards: SavedCard[] }>(VARIANT === 'agent' ? null : '/v1/payment-methods');
  const [seen, setSeen] = useState(false);
  useRealtimeEvent('offers.paused', standing.reloadSoon);
  // The pause's note goes once it has ended, the screen left open or not.
  const pausedUntil = standing.data?.offersPausedUntil ?? null;
  const [, rerender] = useState(0);
  useEffect(() => {
    const left = pausedUntil ? Date.parse(pausedUntil) - Date.now() : 0;
    if (left <= 0) return;
    const ended = setTimeout(() => rerender((n) => n + 1), Math.min(left + 1_000, 2 ** 31 - 1));
    return () => clearTimeout(ended);
  }, [pausedUntil]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'out' | 'forget' | 'others' | null>(null);
  const [othersDone, setOthersDone] = useState(false);
  const agent = VARIANT === 'agent';
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ') || 'Your account';

  const leave = async (forgetPhone = false) => {
    // One at a time: a plain log-out ending the session first would leave the phone unforgotten.
    if (busy) return;
    setBusy(forgetPhone ? 'forget' : 'out');
    setError(null);
    try {
      await signOut({ forgetPhone });
    } catch (e) {
      setError(errorMessage(e));
      setBusy(null);
    }
  };
  // For a phone being handed on (docs/security-plan.md, A6): asks first, since signing in on it again pauses
  // withdrawals for a while.
  const forgetPhone = () => {
    if (busy) return;
    const message =
      'Use this if someone else will use this phone. Your account forgets it: signing in on it again counts as a new phone, and withdrawals pause for a while, for your safety.';
    if (Platform.OS === 'web') {
      if (window.confirm(message)) void leave(true);
      return;
    }
    Alert.alert('Log out and forget this phone?', message, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Log out and forget', style: 'destructive', onPress: () => void leave(true) },
    ]);
  };
  const leaveOthers = async () => {
    if (busy) return;
    setBusy('others');
    setError(null);
    try {
      await api.post('/v1/auth/logout-others', {});
      setOthersDone(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const s = stats.data;
  return (
    <TabPage
      gap={18}
      refreshing={stats.refreshing}
      onRefresh={() => {
        void standing.refresh();
        void cards.refresh();
        return stats.refresh();
      }}
    >
      {agent ? (
        <View style={styles.acchead}>
          <Avatar name={user?.firstName} size={62} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={styles.name} accessibilityRole="header" numberOfLines={2}>
              {name}
            </Text>
            <Text variant="small" tone="ink3">
              {user ? formatE164(user.phone, config?.country.phonePrefix ?? '') : '…'}
            </Text>
          </View>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${name}. See how agents see you`}
          onPress={() => setSeen(true)}
          style={({ pressed }) => [styles.acchead, pressed && { opacity: 0.6 }]}
        >
          <Avatar name={user?.firstName} size={62} />
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={styles.name} numberOfLines={2}>
              {name}
            </Text>
            <Text variant="small" tone="ink3">
              See how agents see you
            </Text>
          </View>
          <Icon name="chev" size={20} color={c.ink3} />
        </Pressable>
      )}

      <View style={styles.stats}>
        <Stat
          value={s ? (s.ratingAvg !== null ? `${s.ratingAvg.toFixed(1)} ★` : 'New') : '…'}
          label={s?.ratingCount ? `Rating · ${s.ratingCount}` : 'Your rating'}
        />
        <Stat value={s ? String(s.errandsCompleted) : '…'} label={agent ? 'Completed' : 'Errands'} />
        <Stat value={s ? String(s.disputes) : '…'} label="Disputes" />
      </View>
      {agent && standing.data ? (
        <>
          <View style={styles.stats}>
            {standingFigures(standing.data).map((f) => (
              <Stat key={f.label} value={f.value} label={f.label} />
            ))}
          </View>
          {pausedNote(standing.data.offersPausedUntil, Date.now()) ? (
            <Text variant="small" tone="urgent">
              {pausedNote(standing.data.offersPausedUntil, Date.now())}
            </Text>
          ) : null}
        </>
      ) : null}

      {agent ? null : <PaymentMethods cards={cards} />}

      {agent ? (
        <View style={styles.menu}>
          <MenuRow icon="tune" label="Errand preferences" onPress={() => router.push('/preferences')} />
          <MenuRow icon="chart" label="Earnings" onPress={() => router.push('/wallet')} />
          <MenuRow icon="bank" label="Payout account" onPress={() => router.push('/payout-account')} />
          <MenuRow icon="lock" label="App PIN" onPress={() => router.push('/pin')} />
        </View>
      ) : null}

      <EmergencyMenu />

      <View style={[styles.minor, { borderTopColor: c.line }]}>
        <MinorRow
          label={othersDone ? 'Signed out of your other phones' : 'Sign out of other phones'}
          onPress={othersDone ? undefined : leaveOthers}
          busy={busy === 'others'}
        />
        <MinorRow label="Log out" onPress={() => void leave()} busy={busy === 'out'} />
        {agent ? (
          <MinorRow label="Log out and forget this phone" onPress={forgetPhone} busy={busy === 'forget'} />
        ) : null}
      </View>
      {error ? (
        <Text tone="danger" accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : null}
      <Text variant="note" tone="ink3">
        {agent ? 'Jiffo Agent' : 'Jiffo'} {Constants.expoConfig?.version ?? ''}
      </Text>
      {agent ? null : <AgentsSeeYou visible={seen} onClose={() => setSeen(false)} user={user} stats={s} />}
    </TabPage>
  );
}

function Stat({ value, label }: { value: string; label: string }) {
  const c = useColors();
  return (
    <View style={[styles.stat, { backgroundColor: c.surface2 }]} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text style={styles.statValue}>{value}</Text>
      <Text variant="note" tone="ink3">
        {label}
      </Text>
    </View>
  );
}

/** The emergency button, at any time, on no errand (docs/security-plan.md, E9). */
function EmergencyMenu() {
  const { number, press } = useEmergency();
  return (
    <View style={styles.menu}>
      <MenuRow icon="alert" label={`Emergency: call ${number}`} onPress={() => press()} />
    </View>
  );
}

/** .mrow: a big settings row with an icon. */
function MenuRow({ icon, label, onPress }: { icon: string; label: string; onPress: () => void }) {
  const c = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [styles.mrow, pressed && { opacity: 0.6 }]}
    >
      <Icon name={icon} size={22} />
      <Text style={styles.mrowText}>{label}</Text>
      <Icon name="chev" size={18} color={c.ink3} />
    </Pressable>
  );
}

/** .minor: a quiet text row at the bottom of the page. */
function MinorRow({ label, onPress, busy }: { label: string; onPress?: () => void; busy?: boolean }) {
  const c = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !onPress || busy, busy }}
      disabled={!onPress || busy}
      onPress={onPress}
      style={({ pressed }) => [styles.minorRow, (pressed || busy) && { opacity: 0.5 }]}
    >
      <Text style={[styles.minorText, { color: onPress ? c.ink2 : c.ink3 }]}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  acchead: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  name: { fontFamily: fonts.extrabold, fontSize: 25, lineHeight: 29, letterSpacing: -0.5 },
  stats: { flexDirection: 'row', gap: 8 },
  stat: { flex: 1, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 12, gap: 2 },
  statValue: { fontFamily: fonts.extrabold, fontSize: 20, letterSpacing: -0.4, fontVariant: ['tabular-nums'] },
  menu: { paddingVertical: 4 },
  mrow: { flexDirection: 'row', alignItems: 'center', gap: 18, minHeight: 56 },
  mrowText: { flex: 1, fontFamily: fonts.semibold, fontSize: 17.5 },
  minor: { borderTopWidth: 1, paddingTop: 6 },
  minorRow: { minHeight: 46, justifyContent: 'center' },
  minorText: { fontFamily: fonts.medium, fontSize: 15.5 },
});
