"use client";

import { Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError, postJson } from "../../../../lib/api";
import type { CashoutOptions } from "../../../../lib/cashout";
import { joinIdNames } from "../../../../lib/copy";
import { loadFailure, missingIdLine, missingLede, type VerificationView } from "../../../../lib/verify";

type Bank = CashoutOptions["bankAccounts"][number];

/** One way back in: what it is, what is on file, and what it is for. */
function Way({ k, v, sub, add }: { k: string; v: string; sub: string; add?: boolean }) {
  return (
    <div className="pf" data-testid="recovery-way">
      <div className="pf-r">
        <span className="k">{k}</span>
        <span className={`v${add ? " off" : ""}`}>{v}</span>
        {add ? (
          <Link href="/settings/verify" className="stl-btn stl-btn-quiet">
            Add
          </Link>
        ) : null}
      </div>
      <p className="small">{sub}</p>
    </div>
  );
}

/**
 * Settings › Recovery: the ways back in, and the twice-yearly check-up ("They're all still mine"). A Tier 2 account
 * missing an ID is asked for it here, the only place besides Settings › Verify that names it (D20).
 */
export default function Recovery() {
  const router = useRouter();
  const [view, setView] = useState<VerificationView>();
  const [banks, setBanks] = useState<Bank[]>();
  const [error, setError] = useState<string>();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [checkError, setCheckError] = useState<string>();

  useEffect(() => {
    Promise.all([api<VerificationView>("/verify"), api<CashoutOptions>("/cashout/options").catch(() => undefined)])
      .then(([v, o]) => {
        setView(v);
        setBanks(o?.bankAccounts ?? []);
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
        else setError(loadFailure(e));
      });
  }, [router]);

  async function checkUp() {
    if (busy || checked) return;
    setBusy(true);
    setCheckError(undefined);
    try {
      await postJson<{ checkedAt: string }>("/me/recovery-checkup", {});
      setChecked(true);
    } catch (e) {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") router.replace("/signin");
      else setCheckError("We couldn't save your check-up. Nothing changed, and your money is safe. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (error || !view || !banks) {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        {error ? (
          <div className="home-err">
            <p role="alert" className="app-warn">
              {error}
            </p>
          </div>
        ) : (
          <p aria-live="polite" className="home-err">
            Loading
          </p>
        )}
      </Screen>
    );
  }

  const ids = joinIdNames(view.idKinds.length > 0 ? view.idKinds : ["nin", "bvn"]);
  const verified = view.tier >= 2;
  const missing = verified ? view.missing : [];
  return (
    <Screen className="app-col">
      <TopBar back="/settings" />
      <div className="app-viewin">
        <div className="flowhead">
          <h1>Recovery</h1>
          <Link href="/settings" className="stl-btn stl-btn-quiet">
            Back
          </Link>
        </div>
        <p className="lede">If you lose your phone or email, these get you back in.</p>
        <h2 className="st-h">Ways back in</h2>
        <div className="pfs">
          {banks.map((b) => (
            <Way key={b.id} k="Bank account" v={`${b.bankName} ···${b.last4}`} sub="Name verified with the bank. Always a way back in." />
          ))}
          {missing.length > 0 ? (
            <Way k={ids} v={missingIdLine(missing)} sub={missingLede(view)} add />
          ) : verified ? (
            <Way k={ids} v="Verified" sub="Gets you back in within minutes." />
          ) : (
            <Way k={ids} v="Not added" sub={view.recoveryPhoto ? "Add them to get back in within minutes, without a photo of your ID." : "Add them to get back in within minutes."} add />
          )}
        </div>
        <h2 className="st-h why-h">Recovery check-up</h2>
        <p className="small">Twice a year, check these are still yours. It takes ten seconds.</p>
        {checked ? (
          <p className="small" role="status">
            Check-up done.
          </p>
        ) : null}
        {checkError ? (
          <p className="fmsg" role="alert">
            {checkError}
          </p>
        ) : null}
        <div className="btns ck-act">
          <button type="button" className="stl-btn stl-btn-line" disabled={busy || checked} onClick={() => void checkUp()}>
            {checked ? "Checked today" : "They're all still mine"}
          </button>
        </div>
        <h2 className="st-h why-h">If you lose access</h2>
        <ol className="del-list">
          <li>
            <b>Show it&apos;s you</b> with your bank account, then your {joinIdNames(["nin"])} or {joinIdNames(["bvn"])}
            {view.recoveryPhoto ? ", or a photo of your ID." : "."}
          </li>
          <li>
            <b>Set a new email or phone.</b> We tell the old ones straight away.
          </li>
          <li>
            <b>Money waits 24 hours</b> before it can leave, so a change that isn&apos;t yours can be stopped.
          </li>
        </ol>
      </div>
    </Screen>
  );
}
