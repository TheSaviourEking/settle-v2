import type { BankDirectory, WalletProvider } from "@settle/ports";
import { createBanks } from "./banks.js";
import { createHttp, type HttpConfig } from "./http.js";
import { createWallet } from "./wallet.js";
import { silentLogger } from "./http.js";

export type { Logger } from "./http.js";
export { verifyOnSwitchWebhook, onSwitchWebhookToHints } from "./webhook.js";

export type OnSwitchConfig = HttpConfig & {
  /** Wallet webhook URL registered on every created wallet: `${PUBLIC_API_URL}/v1/hooks/onswitch`, e.g. `https://{host}/api/v1/hooks/onswitch`. */
  callbackUrl: string;
};

export function createOnSwitch(cfg: OnSwitchConfig): { banks: BankDirectory; wallet: WalletProvider } {
  const http = createHttp(cfg);
  return { banks: createBanks(http), wallet: createWallet(http, cfg.logger ?? silentLogger, cfg.callbackUrl) };
}
