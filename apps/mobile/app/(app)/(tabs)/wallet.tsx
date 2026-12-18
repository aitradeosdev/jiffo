import { Redirect } from 'expo-router';
import { VARIANT } from '@/config';
import { AgentEarnings } from '@/agent/earnings';
import { useNoScreenCapture } from '@/ui/no-screen-capture';

/**
 * The agent app's Earnings tab. Customers have no wallet: they pay for each errand by card or from their bank, and
 * get money back the way they paid. An old link here takes them home.
 */
export default function WalletTab() {
  // Money, ID or a PIN on screen: no screenshots or screen recording (docs/security-plan.md, A9).
  useNoScreenCapture('wallet');
  return VARIANT === 'agent' ? <AgentEarnings /> : <Redirect href="/home" />;
}
