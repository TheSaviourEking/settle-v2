"use client";

import { Amount, Mark, Screen } from "@settle/ui";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError } from "../../../../lib/api";
import { arrivedLine, ngnText, rateText, SETTLED, statusNote, usdText, type Payout } from "../../../../lib/cashout";
import { SEND } from "../../../../lib/copy";
import { toUsd } from "../../../../lib/money";
import { nextTransferPoll, showsBalance, totalMicros, transferWords, type PollPlan, type SendStatus, type Transfer } from "../../../../lib/send";

const POLL_MS = 2_000;
const SOURCES: readonly Source[] = ["cashouts", "sends", "withdrawals"];
const GIVE_UP_MS = 5 * 60_000;

const when = (iso: string): string => new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** A send's or a withdrawal's status. A withdrawal is named by what the person called the address: no crypto words here. */
function TransferStatusScreen({ transfer: t, left, paused, error, again }: { transfer: Transfer; left: string | undefined; paused: boolean; error: string | undefined; again: () => void }) {
  const words = transferWords(t);
  const arrived = t.status === "arrived";
  const back = t.status === "back_in_balance";
  const checking = t.status === "checking";
  // A failed transfer totals 0; the attempted amount plus its cost is what came back.
  const attempted = totalMicros(t.amount, t.networkCost);
  const note = back ? words.back : checking ? SEND.checking : undefined;
  return (
    <Screen className="app-col">
      <TopBar back="/home" />
      <div className="app-viewin">
        <div className="co-status" aria-live="polite" data-testid={t.kind === "send" ? "send-status" : "withdrawal-status"} data-state={t.status}>
          {back ? (
            <>
              <p className="l1">This send didn't go through.</p>
              <p className="co-big">
                <Amount value={toUsd(attempted)} size="hero" />
              </p>
              <p className="l1">is back in your balance.</p>
            </>
          ) : (
            <>
              <p className="l1">{checking ? words.checking : arrived ? words.arrived : words.onItsWay}</p>
              <p className="co-big">
                <Amount value={toUsd(t.amount)} size="hero" />
              </p>
            </>
          )}
          {note ? (
            <p className="note" role="status">
              {note}
            </p>
          ) : null}
          {paused && !arrived && !back ? (
            <p className="note">
              We stopped checking for now. Your money is safe, and we'll tell you the moment it lands.{" "}
              <button type="button" className="stl-btn stl-btn-quiet" onClick={again}>
                Check again
              </button>
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="app-warn app-note">
              {error}
            </p>
          ) : null}
        </div>
        {arrived && words.sameMark ? (
          <div className="seal">
            <span role="img" aria-label={`Payment mark for ${t.serial}`}>
              <Mark seed={t.serial} size={64} />
            </span>
            <div>
              <p className="sn" data-testid="send-serial">
                {t.serial}
              </p>
              <p className="why">{words.sameMark}</p>
            </div>
          </div>
        ) : null}
        <dl className="kv">
          <div>
            <dt>To</dt>
            <dd>{words.to}</dd>
          </div>
          {checking ? (
            <div>
              <dt>Held for this send</dt>
              <dd>{t.display.total}</dd>
            </div>
          ) : back ? (
            <>
              <div className="strong">
                <dt>You paid</dt>
                <dd>$0.00</dd>
              </div>
              <div>
                <dt>Back in your balance</dt>
                <dd>{usdText(attempted)}</dd>
              </div>
            </>
          ) : null}
          {!(arrived && words.sameMark) ? (
            <div>
              <dt>Receipt</dt>
              <dd data-testid="send-serial">{t.serial}</dd>
            </div>
          ) : null}
          {left !== undefined ? (
            <div>
              <dt>Left in your dollars</dt>
              <dd>{usdText(left)}</dd>
            </div>
          ) : null}
        </dl>
        {back ? <p className="small">{SEND.backSmall}</p> : null}
        {checking ? <p className="small">{words.checkingSmall}</p> : null}
        <div className="btns">
          {back ? (
            <Link href={words.retry} className="stl-btn stl-btn-line">
              Try again
            </Link>
          ) : null}
          <Link href="/home" className="stl-btn stl-btn-line">
            Done
          </Link>
        </div>
      </div>
    </Screen>
  );
}

/** Where a serial was found, so each later poll asks only there. */
type Source = "cashouts" | "sends" | "withdrawals";

/** A cash-out's, send's or withdrawal's status and receipt. Polls every 2 s for up to 5 minutes, or until it has settled. */
export default function ActivityStatusPage() {
  const router = useRouter();
  const { serial } = useParams<{ serial: string }>();
  const [payout, setPayout] = useState<Payout>();
  const [transfer, setTransfer] = useState<Transfer>();
  const [left, setLeft] = useState<string>(); // the balance, once a send has settled
  const [error, setError] = useState<string>();
  const [paused, setPaused] = useState(false); // polling stopped at the 5 minute mark
  const [round, setRound] = useState(0); // bumped to start polling again
  const source = useRef<Source | undefined>(undefined);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = Date.now();
    let lastStatus: SendStatus | undefined; // the balance is read again only when a transfer's status changes
    // The current plan: kept when a fetch fails, so one failed poll while checking neither speeds up nor gives up early.
    let plan: PollPlan = { everyMs: POLL_MS, giveUpMs: GIVE_UP_MS };

    /** The serial is a cash-out, a send or a withdrawal: asked in that order until one knows it, then only there. */
    async function find(): Promise<Payout | Transfer> {
      for (const s of source.current ? [source.current] : SOURCES) {
        try {
          const found = await api<Payout | Transfer>(`/${s}/${encodeURIComponent(serial)}`);
          source.current = s;
          return found;
        } catch (e) {
          if (!(e instanceof ApiError && e.code === "NOT_FOUND") || source.current) throw e;
        }
      }
      throw new ApiError("NOT_FOUND", "We couldn't find that.", 404);
    }

    async function poll(): Promise<void> {
      try {
        const found = await find();
        if (stopped) return;
        setError(undefined);
        setPaused(false);
        if (source.current === "cashouts") {
          const p = found as Payout;
          setPayout(p);
          if (SETTLED.includes(p.state)) return;
        } else {
          const t = found as Transfer;
          setTransfer(t);
          if (showsBalance(t.status) && t.status !== lastStatus) {
            api<{ balance: string }>("/me")
              .then((m) => !stopped && setLeft(m.balance))
              .catch(() => {});
          }
          lastStatus = t.status;
          // On its way: fast. Being checked: slowly, since it can still arrive or come back. Settled: stop.
          const next = nextTransferPoll(plan, t.status);
          if (!next) return;
          plan = next;
        }
      } catch (e) {
        if (stopped) return;
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") return router.replace("/signin");
        if (e instanceof ApiError && e.code === "NOT_FOUND") return setError("We couldn't find that.");
        setError(e instanceof ApiError ? e.message : "Something went wrong. Try again.");
      }
      // A failed fetch lands here with the plan unchanged (nextTransferPoll's `undefined` case).
      if (Date.now() - started >= plan.giveUpMs) return setPaused(true);
      timer = setTimeout(() => void poll(), plan.everyMs);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [serial, router, round]);

  const again = useCallback(() => setRound((n) => n + 1), []);

  if (transfer) return <TransferStatusScreen transfer={transfer} left={left} paused={paused} error={error} again={again} />;

  if (!payout) {
    return (
      <Screen className="app-col">
        <TopBar back="/home" />
        {error ? (
          <div className="home-err">
            <p role="alert" className="app-warn">
              {error}
            </p>
            <div className="btns">
              <Link href="/home" className="stl-btn stl-btn-line">
                Back to Home
              </Link>
            </div>
          </div>
        ) : (
          <p aria-live="polite" className="home-err">
            Loading
          </p>
        )}
      </Screen>
    );
  }

  const note = statusNote(payout.state, payout.amountUsd, payout.bank);
  const arrived = payout.state === "arrived";
  const back = payout.state === "back_in_balance";
  const headline = arrived ? arrivedLine(payout.bank, payout.seconds) : back ? undefined : `On its way to ${payout.bank}`;
  const figure = back ? (
    <Amount value={toUsd(payout.amountUsd)} size="hero" />
  ) : (
    <span data-testid="ngn-figure">{ngnText(arrived && payout.ngnOut !== null ? payout.ngnOut : payout.ngnNet)}</span>
  );

  return (
    <Screen className="app-col">
      <TopBar back="/home" />
      <div className="app-viewin">
        <div className="co-status" aria-live="polite" data-testid="payout-status" data-state={payout.state}>
          {headline ? <p className="l1">{headline}</p> : null}
          <p className="co-big">{figure}</p>
          {note ? (
            <p className="note" role="status">
              {note}
            </p>
          ) : null}
          {paused && !arrived && !back ? (
            <p className="note">
              We stopped checking for now. Your money is safe, and we'll tell you the moment it lands.{" "}
              <button type="button" className="stl-btn stl-btn-quiet" onClick={again}>
                Check again
              </button>
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="app-warn app-note">
              {error}
            </p>
          ) : null}
        </div>
        <dl className="kv">
          <div>
            <dt>You cashed out</dt>
            <dd>{usdText(payout.amountUsd)}</dd>
          </div>
          <div>
            <dt>Rate</dt>
            <dd>$1 = ₦{rateText(payout.effectiveRate)}</dd>
          </div>
          <div>
            <dt>To</dt>
            <dd>{payout.bank}</dd>
          </div>
          <div>
            <dt>Started</dt>
            <dd>{when(payout.createdAt)}</dd>
          </div>
          <div>
            <dt>Receipt</dt>
            <dd data-testid="payout-serial">{payout.serial}</dd>
          </div>
        </dl>
        <div className="btns">
          {back ? (
            <Link href="/cash-out" className="stl-btn stl-btn-line">
              Try again
            </Link>
          ) : null}
          <Link href="/home" className="stl-btn stl-btn-line">
            Done
          </Link>
        </div>
      </div>
    </Screen>
  );
}
