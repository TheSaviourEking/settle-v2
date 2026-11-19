import type { BankDirectory, OfframpProvider, WalletProvider } from "@settle/ports";
import { createBanks } from "./banks.js";
import { createHttp, type HttpConfig } from "./http.js";
import { createOfframp } from "./offramp.js";
import { createWallet } from "./wallet.js";
import { silentLogger } from "./http.js";

export type { Logger } from "./http.js";
export { verifyOnSwitchWebhook, onSwitchWebhookToHints } from "./webhook.js";

export type OnSwitchConfig = HttpConfig & {
  /** Wallet webhook URL registered on every created wallet: `${PUBLIC_API_URL}/v1/hooks/onswitch`, e.g. `https://{host}/api/v1/hooks/onswitch`. */
  callbackUrl: string;
  /** Developer-fee recipient sent on quotes (the quote port carries none). Initiate takes its own from the caller. */
  feeRecipient?: string;
};

export function createOnSwitch(cfg: OnSwitchConfig): { banks: BankDirectory; wallet: WalletProvider; offramp: OfframpProvider } {
  const http = createHttp(cfg);
  const log = cfg.logger ?? silentLogger;
  return {
    banks: createBanks(http),
    wallet: createWallet(http, log, cfg.callbackUrl),
    offramp: createOfframp(http, log, cfg.callbackUrl, cfg.feeRecipient),
  };
}
