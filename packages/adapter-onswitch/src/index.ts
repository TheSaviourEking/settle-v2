import type { BankDirectory, WalletProvider } from "@settle/ports";
import { createBanks } from "./banks.js";
import { createHttp, type HttpConfig } from "./http.js";
import { createWallet } from "./wallet.js";
import { silentLogger } from "./http.js";

export type { Logger } from "./http.js";
export { verifyOnSwitchWebhook, onSwitchWebhookToHints } from "./webhook.js";

export type OnSwitchConfig = HttpConfig;

export function createOnSwitch(cfg: OnSwitchConfig): { banks: BankDirectory; wallet: WalletProvider } {
  const http = createHttp(cfg);
  return { banks: createBanks(http), wallet: createWallet(http, cfg.logger ?? silentLogger) };
}
