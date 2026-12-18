import { StyleSheet, View } from 'react-native';
import { asOffered, customerName } from '@/agent/offer';
import type { User } from '@/api/types';
import { useColors } from '@/theme/theme';
import { fonts } from '@/theme/tokens';
import { Text } from '@/ui/kit';
import { ModalSheet } from '@/ui/modal-sheet';
import { Avatar } from '@/ui/parts';

/**
 * What agents see of the customer before accepting an errand, as an offer shows it: the first name and last
 * initial, the rating agents gave, and errands done. After the prototype's public profile, without what Jiffo
 * doesn't keep for customers: an ID check, compliments and written reviews.
 */
export function AgentsSeeYou({
  visible,
  onClose,
  user,
  stats,
}: {
  visible: boolean;
  onClose: () => void;
  user: Pick<User, 'firstName' | 'lastName'> | null;
  stats: { ratingAvg: number | null; errandsCompleted: number } | null;
}) {
  const c = useColors();
  const seen = user && stats ? asOffered(user, stats) : null;
  return (
    <ModalSheet visible={visible} onClose={onClose} label="How agents see you">
      <View style={styles.head}>
        <Avatar name={user?.firstName} size={96} />
        <Text style={styles.name} accessibilityRole="header">
          {seen ? (customerName(seen) ?? 'A new customer') : '…'}
        </Text>
        <Text variant="sub" tone="ink3">
          Customer
        </Text>
      </View>
      <View style={[styles.stats, { borderColor: c.line }]}>
        <Figure value={seen ? (seen.rating !== null ? `${seen.rating.toFixed(1)} ★` : 'New') : '…'} label="Rating" />
        <View style={[styles.rule, { backgroundColor: c.line }]} />
        <Figure value={seen ? String(seen.completedErrands) : '…'} label="Errands" />
      </View>
      <Text variant="small" tone="ink3" style={styles.center}>
        This is what agents see before they accept your errand. Once one accepts, they see your first name and where the
        errand goes. Your phone number stays hidden: calls and messages go through Jiffo.
      </Text>
    </ModalSheet>
  );
}

function Figure({ value, label }: { value: string; label: string }) {
  return (
    <View style={styles.figure} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text style={styles.value}>{value}</Text>
      <Text variant="note" tone="ink3" style={{ fontFamily: fonts.semibold }}>
        {label}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  head: { alignItems: 'center', gap: 6, paddingTop: 4 },
  name: { fontFamily: fonts.extrabold, fontSize: 27, lineHeight: 30, letterSpacing: -0.54, marginTop: 8 },
  stats: { flexDirection: 'row', borderTopWidth: 1, borderBottomWidth: 1, paddingVertical: 16 },
  figure: { flex: 1, alignItems: 'center', gap: 3 },
  rule: { width: 1, alignSelf: 'stretch' },
  value: {
    fontFamily: fonts.extrabold,
    fontSize: 24,
    lineHeight: 27,
    letterSpacing: -0.48,
    fontVariant: ['tabular-nums'],
  },
  center: { textAlign: 'center' },
});
