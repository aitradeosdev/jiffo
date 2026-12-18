import { Platform } from 'react-native';
import { CARD_RETURN_PATH } from './cards';

/**
 * Where a payment page sends the customer back to: the app's own link on a phone; on the web build, this same
 * site (the API allows that only outside production).
 */
export const cardReturnUrl = () =>
  Platform.OS === 'web' ? `${window.location.origin}/${CARD_RETURN_PATH}` : `jiffo://${CARD_RETURN_PATH}`;
