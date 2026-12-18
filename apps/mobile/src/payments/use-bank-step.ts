import { useCallback } from 'react';
import { Platform } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { useSession } from '@/auth/session';
import { settleCheck } from './cards';
import type { BankResult, BankStep } from './errand-pay';
import { cardReturnUrl } from './return-url';

/**
 * Takes the customer through their bank's page for a card charge on an errand, then asks the API how it went:
 * paid, still pending, or failed. The API asks the provider, so no webhook needs to have come.
 */
export function useBankStep() {
  const { api } = useSession();
  return useCallback(
    async (errandId: string, step: BankStep): Promise<BankResult['status']> => {
      if (Platform.OS === 'web') {
        // The page opens in another tab: asked about once the customer says they are back.
        await WebBrowser.openBrowserAsync(step.actionUrl);
        if (!window.confirm('Confirm the payment on the page that opened, then come back and press OK.')) {
          return 'pending';
        }
      } else {
        // Closes by itself if the page sends the customer back; closed by hand, the payment may still have gone
        // through, so it is asked about either way.
        await WebBrowser.openAuthSessionAsync(step.actionUrl, cardReturnUrl());
      }
      const result = await settleCheck(() =>
        api.post<BankResult>(`/v1/errands/${errandId}/payments/confirm`, { reference: step.reference }),
      );
      return result.status;
    },
    [api],
  );
}
