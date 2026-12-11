/* ============================================================================
   FILE: server/services/keyService.js      LAYER: Services

   IN PLAIN ENGLISH
   Handles the "DataMall key" box in the app:
     1. tidies the pasted key (removes spaces and quotes)
     2. asks DataMall whether the key works, before saving anything
     3. saves it to .env and tells the traffic service to switch to live data
   Saving an empty key removes it (the app goes back to demo data).
   ============================================================================ */

import { cleanKey } from '../config.js';
import { isValidKey } from '../adapters/datamall.js';
import { ValidationError } from '../lib/errors.js';

export function createKeyService({ config, saveKeyToEnv, onKeyChanged, checkKey = isValidKey }) {
  return {
    hasKey: () => Boolean(config.datamallKey),

    async setKey(raw) {
      const key = cleanKey(raw);
      if (key && !/^[A-Za-z0-9+/=_-]{8,200}$/.test(key)) {
        throw new ValidationError('That does not look like a DataMall key.');
      }
      if (key && !(await checkKey(key))) {
        throw new ValidationError('DataMall rejected this key. Check it and try again.');
      }
      saveKeyToEnv(key);
      config.datamallKey = key;
      onKeyChanged();
      return { hasKey: Boolean(key) };
    },
  };
}
