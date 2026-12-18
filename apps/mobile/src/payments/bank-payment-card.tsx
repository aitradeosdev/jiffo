import { useEffect, useState } from 'react';
import { Linking, Platform, StyleSheet, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { timeLabel } from '@/errands/when';
import { naira } from '@/money';
import { useColors } from '@/theme/theme';
import { fonts } from '@/theme/tokens';
import { Button, Text } from '@/ui/kit';
import { Icon } from '@/ui/parts';
import { accountExpired, dialUrl, paymentFor, type BankPayment } from './bank-pay';

/**
 * How to pay a payment from the bank the errand waits for: the account number to transfer to, or the USSD code to
 * dial, with the exact amount. It goes away once the money is in. `outcome`: what happens then, in a sentence.
 */
export function BankPaymentCard({
  payment,
  outcome,
  onRenew,
  renewing,
  compact,
}: {
  payment: BankPayment;
  outcome: string;
  /** Asks for a new account number once this one has closed. */
  onRenew?: () => void;
  renewing?: boolean;
  /** Inside another card, where a full-size account number doesn't fit on one line. */
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  // An account number closes while it is on screen: looked at again every half minute.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!payment.expiresAt) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [payment.expiresAt]);
  useEffect(() => setCopied(false), [payment.reference]);
  const amount = naira(payment.amountKobo);
  const what = paymentFor(payment);

  if (payment.transfer) {
    const closed = accountExpired(payment, now);
    const until = payment.expiresAt ? timeLabel(new Date(payment.expiresAt)) : null;
    return (
      <View style={{ gap: 12 }} accessibilityLiveRegion="polite">
        <Text variant="label">
          Transfer {amount} for {what}
        </Text>
        <AccountCard
          number={payment.transfer.accountNumber}
          bank={payment.transfer.bankName}
          name={payment.transfer.accountName}
          copied={copied}
          onCopied={() => setCopied(true)}
          compact={compact}
        />
        <Steps
          lines={[
            `Send exactly ${amount} from any bank app to the account above.`,
            `It usually shows here within a minute. ${outcome}`,
            closed
              ? `This account number has closed. If you already sent the money, it still counts. If not, ${onRenew ? 'get a new one' : 'pay another way'}.`
              : `This account number is for this payment only${until ? `, open until ${until}` : ''}.`,
          ]}
          live={1}
          alert={closed ? 2 : undefined}
        />
        {closed && onRenew ? (
          <Button kind="secondary" label="Get a new account number" onPress={onRenew} loading={renewing} />
        ) : null}
      </View>
    );
  }

  const code = payment.ussd!.code;
  return (
    <View style={{ gap: 12 }} accessibilityLiveRegion="polite">
      <Text variant="label">
        Dial to pay {amount} for {what}
      </Text>
      <CodeCard code={code} bank={payment.ussd!.bankName} copied={copied} onCopied={() => setCopied(true)} />
      <Steps
        lines={[
          `Dial the code from the phone number you use with ${payment.ussd!.bankName}.`,
          `Follow your bank's steps to approve ${amount}.`,
          `It shows here once your bank confirms it. ${outcome}`,
        ]}
        live={2}
      />
    </View>
  );
}

/** An account number to transfer to, large, with a copy button. */
export function AccountCard({
  number,
  bank,
  name,
  copied,
  onCopied,
  compact,
}: {
  number: string;
  bank: string;
  name: string;
  copied: boolean;
  onCopied: () => void;
  /** A smaller number, for a narrow space. */
  compact?: boolean;
}) {
  const c = useColors();
  const copy = async () => {
    await Clipboard.setStringAsync(number);
    onCopied();
  };
  return (
    <View style={[styles.big, { backgroundColor: c.surface2 }]}>
      <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
        <Text style={[styles.small, { color: c.ink3 }]}>{bank} · account number</Text>
        <Text
          style={[styles.number, compact && styles.numberCompact]}
          accessibilityLabel={`Account number ${number.split('').join(' ')}`}
        >
          {number.replace(/(\d{3})(\d{3})(\d+)/, '$1 $2 $3')}
        </Text>
        <Text style={[styles.small, { color: c.ink3 }]}>{name}</Text>
      </View>
      <Button
        kind="secondary"
        small
        label={copied ? 'Copied' : 'Copy'}
        icon={<Icon name={copied ? 'check' : 'copy'} size={16} />}
        onPress={copy}
        style={{ backgroundColor: c.surface }}
      />
    </View>
  );
}

/**
 * A USSD code, large, to copy, and on Android to dial straight from here. iPhones don't open codes with * or # from
 * an app, so there it is typed in the Phone app.
 */
function CodeCard({
  code,
  bank,
  copied,
  onCopied,
}: {
  code: string;
  bank: string;
  copied: boolean;
  onCopied: () => void;
}) {
  const c = useColors();
  const dial = Platform.OS === 'android';
  const copy = async () => {
    await Clipboard.setStringAsync(code);
    onCopied();
  };
  return (
    <View style={[styles.big, { backgroundColor: c.surface2, flexDirection: 'column', alignItems: 'stretch' }]}>
      <View style={{ gap: 4 }}>
        <Text style={[styles.small, { color: c.ink3 }]}>{bank} · USSD code</Text>
        <Text style={styles.number} accessibilityLabel={`Code ${code.split('').join(' ')}`} selectable>
          {code}
        </Text>
        {dial ? null : (
          <Text style={[styles.small, { color: c.ink3 }]}>Copy it, then paste it into your Phone app to dial.</Text>
        )}
      </View>
      <View style={{ flexDirection: 'row', gap: 8 }}>
        {dial ? (
          <Button
            small
            label="Dial"
            icon={<Icon name="phone" size={16} color={c.onInk} />}
            onPress={() => void Linking.openURL(dialUrl(code)).catch(() => undefined)}
            style={{ flex: 1 }}
          />
        ) : null}
        <Button
          kind="secondary"
          small
          label={copied ? 'Copied' : 'Copy code'}
          icon={<Icon name={copied ? 'check' : 'copy'} size={16} />}
          onPress={copy}
          style={{ flex: 1, backgroundColor: c.surface }}
        />
      </View>
    </View>
  );
}

/** Numbered steps. `live` is read out when it changes; `alert` is shown as a warning. */
export function Steps({ lines, live, alert }: { lines: string[]; live?: number; alert?: number }) {
  const c = useColors();
  return (
    <View style={styles.steps}>
      {lines.map((line, i) => (
        <View key={i} style={styles.step}>
          <Text style={[styles.stepNum, { color: c.ink2 }]}>{i + 1}.</Text>
          <Text
            style={[styles.stepText, { color: i === alert ? c.danger : c.ink2 }]}
            accessibilityLiveRegion={i === live ? 'polite' : undefined}
          >
            {line}
          </Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  big: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, borderRadius: 14 },
  small: { fontFamily: fonts.semibold, fontSize: 13 },
  number: {
    fontFamily: fonts.extrabold,
    fontSize: 30,
    lineHeight: 34,
    letterSpacing: 0.9,
    fontVariant: ['tabular-nums'],
  },
  numberCompact: { fontSize: 23, lineHeight: 28, letterSpacing: 0.5 },
  steps: { gap: 8, paddingLeft: 4 },
  step: { flexDirection: 'row', gap: 8 },
  stepNum: { fontSize: 14.5, lineHeight: 21, width: 16 },
  stepText: { flex: 1, fontSize: 14.5, lineHeight: 21 },
});
