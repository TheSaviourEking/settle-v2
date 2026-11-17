#!/usr/bin/env node
// Settle V2: OnSwitch live wallet checks. Run it yourself; it moves real money (small amounts).
//
//   ONSWITCH_LIVE_KEY=... BENEFICIARY_ID=... node docs/v2/onswitch-live-checks/run.mjs
//
// BENEFICIARY_ID: an OnSwitch beneficiary id for YOUR OWN Nigerian bank account
// (create it once with POST /beneficiary/create, after POST /institution/lookup).
// Every step that moves money asks you to type "yes" first. Nothing is retried automatically.
// Output goes to ./onswitch-live-results-<timestamp>.json (private keys are written to a
// separate file with mode 600; move them somewhere safe or delete them after the test).

import { writeFileSync, chmodSync } from "node:fs";
import { randomUUID } from "node:crypto";
import readline from "node:readline/promises";

const KEY = process.env.ONSWITCH_LIVE_KEY;
const BENEFICIARY_ID = process.env.BENEFICIARY_ID;
const BASE = "https://api.onswitch.xyz";
if (!KEY) { console.error("Set ONSWITCH_LIVE_KEY"); process.exit(1); }

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const results = { started: new Date().toISOString(), steps: [] };
const keysFile = `onswitch-test-wallet-keys-${stamp}.json`;
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(name, method, path, body) {
  const t0 = Date.now();
  const res = await fetch(BASE + path, {
    method,
    headers: { "x-service-key": KEY, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  const safe = JSON.parse(JSON.stringify(json, (k, v) => (k === "private_key" ? "<saved separately>" : v)));
  results.steps.push({ name, method, path, request: body, status: res.status, ms: Date.now() - t0, response: safe });
  save();
  console.log(`${name.padEnd(28)} ${res.status}  ${(json.message || "").slice(0, 90)}`);
  return { status: res.status, json };
}
function save() { writeFileSync(`onswitch-live-results-${stamp}.json`, JSON.stringify(results, null, 2)); }
async function confirm(q) { return (await rl.question(`\n${q}\nType "yes" to continue, anything else to skip: `)).trim() === "yes"; }
function stableBalance(b) {
  // Reality check from 2026-11-16: `balance` and `balance_in_usd` include ETH/SOL gas tokens.
  return (b?.data?.breakdown || []).filter((x) => /:(usdc|usdt)$/.test(x.id)).reduce((s, x) => s + (x.balance || 0), 0);
}
async function waitForBalance(walletId, min, label, minutes = 20) {
  for (let i = 0; i < minutes * 4; i++) {
    const b = await call(`${label}_balance_${i}`, "GET", `/wallet/${walletId}/balance`);
    const s = stableBalance(b.json);
    console.log(`   ${label}: stablecoin ${s.toFixed(6)}, balance field ${b.json?.data?.balance}, balance_in_usd ${b.json?.data?.balance_in_usd}`);
    if (s >= min) return s;
    await sleep(15000);
  }
  return null;
}
async function pollStatus(reference, label, minutes = 15) {
  let last;
  for (let i = 0; i < minutes * 4; i++) {
    const s = await call(`${label}_status_${i}`, "GET", `/payment/status?reference=${reference}`);
    const st = s.json?.data?.status;
    if (st !== last) console.log(`   ${label}: ${st}  meta=${JSON.stringify(s.json?.data?.meta || {})}`);
    last = st;
    if (["COMPLETED", "FAILED", "REVERSED", "BLOCKED"].includes(st)) return st;
    await sleep(15000);
  }
  return last;
}

try {
  // 1. Two fresh test wallets (no money moves).
  if (!(await confirm("Step 1: create two new test wallets (A and B) on the LIVE account?"))) process.exit(0);
  const A = await call("create_wallet_A", "POST", "/wallet/create", { name: "Settle V2 live check A" });
  const B = await call("create_wallet_B", "POST", "/wallet/create", { name: "Settle V2 live check B" });
  const a = A.json.data, b = B.json.data;
  writeFileSync(keysFile, JSON.stringify({ A: { id: a.id, private_key: a.private_key }, B: { id: b.id, private_key: b.private_key } }, null, 2));
  chmodSync(keysFile, 0o600);
  results.wallets = { A: { id: a.id, address: a.address }, B: { id: b.id, address: b.address } };
  console.log(`\nWallet A Base address: ${a.address?.BASE}\nWallet A Solana address: ${a.address?.SOLANA}`);
  console.log(`Address networks returned: ${Object.keys(a.address || {}).join(", ")}`);
  await call("export_check_A_exists", "GET", `/wallet/${a.id}`);

  // 2. You fund wallet A.
  console.log("\nStep 2: from your own wallet, send 5 USDC on Base to wallet A's Base address above.");
  await rl.question("Press Enter once you've sent it. ");
  results.receivedA = await waitForBalance(a.id, 4.9, "A");
  await call("webhook_history_after_receive", "GET", "/webhook/history?type=RECEIVE&limit=5");

  // 3. A -> B transfer, same chain. Questions: on-chain or internal? fee? status lifecycle?
  if (await confirm("Step 3: transfer 1 USDC from A to B's Base address (real on-chain cost ~$0.05)?")) {
    await call("fee_estimate_base", "POST", "/wallet/fee", { wallet_id: a.id, amount: 1, asset: "base:usdc" });
    const t = await call("transfer_A_to_B_base", "POST", "/wallet/transfer", { wallet_id: a.id, amount: 1, asset: "base:usdc", recipient: b.address.BASE });
    const ref = t.json?.data?.reference;
    for (let i = 0; i < 12 && ref; i++) { await sleep(10000); const l = await call(`transfer_lookup_${i}`, "GET", `/wallet/${a.id}/transaction/${ref}`); if (l.json?.data?.status !== "processing") break; }
    await waitForBalance(b.id, 0.9, "B", 10);
  }

  // 4. Cross-chain: A (funded on Base) -> B's Solana address.
  if (await confirm("Step 4: transfer 1 USDC from A to B's SOLANA address (cross-chain from a Base balance)?")) {
    await call("transfer_A_to_B_solana", "POST", "/wallet/transfer", { wallet_id: a.id, amount: 1, asset: "solana:usdc", recipient: b.address.SOLANA });
    await waitForBalance(b.id, 1.9, "B", 10);
  }

  // 5. Wallet-funded cash-out to YOUR bank, plus duplicate-reference check.
  if (BENEFICIARY_ID && (await confirm("Step 5: cash out 1.5 USDC from wallet A to your own bank (BENEFICIARY_ID)?"))) {
    const reference = randomUUID();
    const body = { amount: 1.5, wallet: a.id, country: "NG", asset: "base:usdc", currency: "NGN", channel: "BANK", reference, beneficiary: { id: BENEFICIARY_ID }, sender_name: "Settle", narration: "Settle V2 live check", reason: "SERVICE_CHARGES" };
    await call("offramp_quote_wallet", "POST", "/offramp/quote", { amount: 1.5, wallet: a.id, country: "NG", asset: "base:usdc" });
    const o = await call("offramp_from_wallet", "POST", "/offramp/initiate", body);
    await call("offramp_duplicate_ref", "POST", "/offramp/initiate", body);
    if (o.json?.data?.reference) results.offrampFinal = await pollStatus(reference, "offramp");
    await waitForBalance(a.id, 0, "A_after_offramp", 1);
    console.log("   Check your bank app: sender name shown, narration shown, naira amount vs quote.");
    results.bankObservation = await rl.question("   What did your bank show (sender / narration / amount)? ");
  }

  // 6. Collect naira into wallet B (you pay by bank transfer).
  if (await confirm("Step 6: start a ₦2,000 bank-transfer collection into wallet B (you then pay it from your bank)?")) {
    const reference = randomUUID();
    const on = await call("onramp_into_wallet_B", "POST", "/onramp/initiate", { amount: 2000, country: "NG", currency: "NGN", channel: "BANK", asset: "base:usdc", reference, beneficiary: { wallet: b.id } });
    console.log("   Pay exactly this:", JSON.stringify(on.json?.data?.deposit));
    await rl.question("   Press Enter once you've paid. ");
    results.onrampFinal = await pollStatus(reference, "onramp", 20);
    await waitForBalance(b.id, 2.5, "B_after_onramp", 5);
  }

  // 7. Static (auto cash-out) address: initiate only, no money sent.
  if (BENEFICIARY_ID && (await confirm("Step 7: request a static deposit address for your bank (no money sent)?"))) {
    for (const asset of ["solana:usdc", "base:usdc"]) {
      await call(`static_${asset}_1`, "POST", "/offramp/initiate", { amount: 5, country: "NG", asset, static: true, reference: randomUUID(), beneficiary: { id: BENEFICIARY_ID } });
      await call(`static_${asset}_2`, "POST", "/offramp/initiate", { amount: 5, country: "NG", asset, static: true, reference: randomUUID(), beneficiary: { id: BENEFICIARY_ID } });
    }
  }

  // 8. Leftovers: send what remains back to you.
  const back = (await rl.question("\nStep 8: paste your own Base address to sweep A and B back to you (or leave blank to skip): ")).trim();
  if (back) for (const [n, w] of [["A", a], ["B", b]]) await call(`sweep_${n}`, "POST", "/wallet/transfer", { wallet_id: w.id, full_balance: true, asset: "base:usdc", recipient: back });
} finally {
  results.finished = new Date().toISOString(); save(); rl.close();
  console.log(`\nResults: onswitch-live-results-${stamp}.json   Wallet keys: ${keysFile} (mode 600)`);
}
