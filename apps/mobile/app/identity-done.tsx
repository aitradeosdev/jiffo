import { useEffect } from 'react';
import { router } from 'expo-router';
import { VARIANT } from '@/config';

/**
 * Where an identity provider's page sends an agent back to (jiffo-agent://identity-done, from the API's
 * identity/done page). The identity screen that opened the page is still underneath and takes it from there, so
 * this only steps back to it; opened on its own, it goes to that screen. Customers don't check their ID: a link
 * from a check they started before goes home.
 */
export default function IdentityDone() {
  useEffect(() => {
    if (VARIANT !== 'agent') router.replace('/home');
    else if (router.canGoBack()) router.back();
    else router.replace('/apply/identity');
  }, []);
  return null;
}
