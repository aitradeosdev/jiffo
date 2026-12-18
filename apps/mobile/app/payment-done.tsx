import { useEffect } from 'react';
import { router } from 'expo-router';
import { VARIANT } from '@/config';

/**
 * Where the payment page sends a customer back to (jiffo://payment-done, from the API's payments/return page).
 * The screen that opened the page (Account, or a sheet to pay with) is still underneath and asks how the payment
 * went, so this only steps back to it; opened on its own, it goes to Account, where the cards are. Agents don't
 * save cards: a link in the agent app goes home.
 */
export default function PaymentDone() {
  useEffect(() => {
    if (VARIANT !== 'customer') router.replace('/home');
    else if (router.canGoBack()) router.back();
    else router.replace('/account');
  }, []);
  return null;
}
