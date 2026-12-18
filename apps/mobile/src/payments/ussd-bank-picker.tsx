import { ActivityIndicator, View } from 'react-native';
import { useResource } from '@/api/useResource';
import { useColors } from '@/theme/theme';
import { Button, Text } from '@/ui/kit';
import { ModalSheet } from '@/ui/modal-sheet';
import { Icon, List, Row } from '@/ui/parts';
import type { UssdBank } from './bank-pay';

/** The bank to pay from by USSD, picked from a sheet of those the payments provider takes codes from. */
export function UssdBankPicker({
  visible,
  onClose,
  selected,
  onPick,
}: {
  visible: boolean;
  onClose: () => void;
  /** The bank's code chosen now. */
  selected: string | null;
  onPick: (bank: UssdBank) => void;
}) {
  return (
    <ModalSheet visible={visible} onClose={onClose} label="Choose your bank">
      {visible ? (
        <UssdBanks
          selected={selected}
          onPick={(bank) => {
            onPick(bank);
            onClose();
          }}
        />
      ) : null}
    </ModalSheet>
  );
}

/** The banks the customer can pay from by USSD, to pick one: inside a sheet of its own or another's. */
export function UssdBanks({ selected, onPick }: { selected: string | null; onPick: (bank: UssdBank) => void }) {
  const c = useColors();
  const banks = useResource<{ banks: UssdBank[] }>('/v1/payment-methods/ussd-banks');
  return (
    <View style={{ gap: 14 }}>
      <View style={{ gap: 4 }}>
        <Text variant="heading" accessibilityRole="header">
          Pay by USSD
        </Text>
        <Text variant="sub" tone="ink3">
          Choose the bank you&apos;ll pay from. You dial its code from the phone number you use with that bank.
        </Text>
      </View>
      {banks.data ? (
        banks.data.banks.length ? (
          <List>
            {banks.data.banks.map((bank) => (
              <Row
                key={bank.code}
                icon="bank"
                title={bank.name}
                selected={selected === bank.code}
                onPress={() => onPick(bank)}
                right={selected === bank.code ? <Icon name="check" size={20} color={c.brandInk} /> : <View />}
              />
            ))}
          </List>
        ) : (
          <Text tone="ink3">No bank takes USSD payments right now. Choose another way to pay.</Text>
        )
      ) : banks.error ? (
        <View style={{ gap: 12 }}>
          <Text tone="danger" accessibilityLiveRegion="polite">
            {banks.error}
          </Text>
          <Button label="Try again" onPress={() => banks.reload()} />
        </View>
      ) : (
        <ActivityIndicator style={{ paddingVertical: 24 }} />
      )}
    </View>
  );
}
