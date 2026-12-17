// SPDX-License-Identifier: AGPL-3.0-only
import type { Store } from "../store";
import type {
  ApiKeySpendLookup,
  ApiKeySpendWindow,
} from "../web/routes/apiKeys";

/**
 * #6789: ONE spend reader for every surface that shows a key's credit (the
 * Provider Accounts list, the picker's available keys, the home's shared list,
 * and since #6978 the low-credit notice), so they cannot diverge.
 * A list asks with its window and gets one reader for the whole list
 * (#6789 Task 6, rung 2); one key asks with none.
 */
export function createApiKeySpendSource(
  store: Pick<Store, "turns">
): (window?: ApiKeySpendWindow) => ApiKeySpendLookup {
  return (window?: ApiKeySpendWindow): ApiKeySpendLookup =>
    window
      ? store.turns.apiKeySpendReader(window.sinceMs)
      : (apiKeyId, fromMs, toMs) =>
          store.turns.sumApiKeyCost(apiKeyId, fromMs, toMs);
}
