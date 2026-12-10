"use client";

import { Amount, Button, Coin, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { TopBar } from "../../../../components/TopBar";
import { api, ApiError, postJson } from "../../../../lib/api";
import { ID_NAMES, linkSupport, VERIFY, type IdKind } from "../../../../lib/copy";
import { toUsd } from "../../../../lib/money";
import {
  dailyText,
  loadFailure,
  missingIdLine,
  missingLede,
  returnPath,
  RETURN_LABEL,
  verifiedDaily,
  verifiedLine,
  verifyBody,
  verifyEntry,
  verifyMoreLine,
  verifyRefusal,
  type LimitsView,
  type VerificationView,
  type VerifyRefusal,
} from "../../../../lib/verify";

/** `fresh`: the limits held were read after the tier was raised (false when that re-read failed). */
type Stage = { at: "form"; missing: IdKind[] } | { at: "review" } | { at: "off" } | { at: "verified"; tier: number; fresh: boolean };

interface Loaded {
  view: VerificationView;
  limits: LimitsView;
  me: { username: string; displayName: string };
}

/** Text with the support address as a mailto link (shown as text too). */
function WithSupport({ text }: { text: string }) {
  return (
    <>
      {linkSupport(text).map((p, i) =>
        typeof p === "string" ? (
          p
        ) : (
          <a key={i} className="linkish" href={`mailto:${p.email}`}>
            {p.email}
          </a>
        ),
      )}
    </>
  );
}

/** One 11-digit ID field. A refusal for this field replaces its help line. */
function IdField({ kind, value, onChange, help, error }: { kind: IdKind; value: string; onChange: (v: string) => void; help: string; error: string | undefined }) {
  const id = useId();
  return (
    <div className="stl-field">
      <label className="stl-field-label" htmlFor={id}>
        {ID_NAMES[kind]}
      </label>
      <input
        id={id}
        name={kind}
        className="stl-field-input"
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        placeholder="11 digits"
        maxLength={11}
        value={value}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-note`}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 11))}
      />
      <p id={`${id}-note`} className={error ? "stl-field-note stl-field-error" : "stl-field-note"} role={error ? "alert" : undefined}>
        {error ? <WithSupport text={error} /> : help}
      </p>
    </div>
  );
}

function VerifyFlow() {
  const router = useRouter();
  const ret = returnPath(useSearchParams().get("return"));
  const [data, setData] = useState<Loaded>();
  const [stage, setStage] = useState<Stage>();
  const [loadError, setLoadError] = useState<string>();
  const [typed, setTyped] = useState({ nin: "", bvn: "" });
  const [refusal, setRefusal] = useState<VerifyRefusal>();
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);

  const signedOut = useCallback(
    (e: unknown): boolean => {
      if (e instanceof ApiError && e.code === "UNAUTHENTICATED") {
        router.replace("/signin");
        return true;
      }
      return false;
    },
    [router],
  );

  const read = useCallback(async (): Promise<Loaded> => {
    const [view, limits, me] = await Promise.all([api<VerificationView>("/verify"), api<LimitsView>("/limits"), api<Loaded["me"]>("/me")]);
    return { view, limits, me };
  }, []);

  useEffect(() => {
    read()
      .then((d) => {
        const entry = verifyEntry(d.view);
        if (entry.at === "tier3") return router.replace(`/settings/verify/tier3${ret ? `?return=${ret}` : ""}`);
        setData(d);
        setStage(
          entry.at === "missing"
            ? { at: "form", missing: entry.missing }
            : entry.at === "form"
              ? { at: "form", missing: [] }
              : entry.at === "verified"
                ? { ...entry, fresh: true }
                : entry,
        );
      })
      .catch((e: unknown) => {
        if (!signedOut(e)) setLoadError(loadFailure(e));
      });
  }, [read, router, ret, signedOut]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || !data) return;
    setBusy(true);
    setRefusal(undefined);
    setNote(undefined);
    try {
      const r = await postJson<{ tier: number } | { review: true }>("/verify/id", verifyBody(data.view.idKinds, typed));
      if ("review" in r) {
        setStage({ at: "review" });
      } else if (r.tier >= 2) {
        // The new limit as the API now says it. If that read fails, the Stage never shows the old figure.
        const fresh = await read().catch(() => null);
        if (fresh) setData(fresh);
        setStage({ at: "verified", tier: r.tier, fresh: fresh !== null });
      } else {
        // `{ tier: 1 }`: kept, but nothing was raised. The form asks for what the rules now want.
        const tier1 = data.limits.tiers.find((t) => t.tier === 1)?.dailyUsd ?? data.limits.out.dailyUsd;
        setNote(verifyMoreLine(tier1));
        const fresh = await read().catch(() => data);
        setData(fresh);
      }
    } catch (err) {
      if (!signedOut(err)) setRefusal(verifyRefusal(err));
    } finally {
      setBusy(false);
    }
  }

  const back = ret ?? "/settings/limits";

  if (loadError) {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        <div className="home-err">
          <p role="alert" className="app-warn">
            {loadError}
          </p>
        </div>
      </Screen>
    );
  }
  if (!data || !stage) {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        <p aria-live="polite" className="home-err">
          Loading
        </p>
      </Screen>
    );
  }

  if (stage.at === "verified") {
    const daily = verifiedDaily(data.limits, stage.tier, stage.fresh);
    const kinds: IdKind[] = data.view.idKinds.length > 0 ? data.view.idKinds : ["nin", "bvn"];
    return (
      <Screen className="app-col">
        <div className="app-viewin" key="verified">
          <div className="dn-stage">
            <Coin seed={data.me.username} size={200} />
          </div>
          <h1 className="dn-h">Verified</h1>
          {daily !== null ? (
            <>
              <p className="wl-sub">Your daily limit is now</p>
              <div className="dn-fig" data-testid="verified-daily">
                <Amount value={toUsd(daily)} size="hero" />
              </div>
            </>
          ) : null}
          <p className="small">{verifiedLine(stage.tier, kinds, data.me.displayName, daily)}</p>
          <div className="wl-actions">
            {ret ? (
              <Button block onClick={() => router.push(ret)}>
                {RETURN_LABEL[ret]}
              </Button>
            ) : (
              <Button block onClick={() => router.push("/settings/limits")}>
                Done
              </Button>
            )}
          </div>
        </div>
      </Screen>
    );
  }

  const panel = (title: string, lede: string) => (
    <Screen className="app-col">
      <TopBar back="/settings" />
      <div className="app-viewin" key={stage.at}>
        <div className="flowhead">
          <h1>{stage.at === "review" ? "Verify" : "Tier 2"}</h1>
          <Link href={back} className="stl-btn stl-btn-quiet">
            Back
          </Link>
        </div>
        {stage.at === "review" ? (
          <p className="small">
            <span className="chip pending">Checking</span>
          </p>
        ) : null}
        <h2 className="title" data-testid="verify-state">
          {title}
        </h2>
        <p className="lede">{lede}</p>
        <div className="su-foot">
          <Link href="/settings/limits" className="stl-btn stl-btn-line">
            Back to limits
          </Link>
        </div>
      </div>
    </Screen>
  );
  if (stage.at === "review") return panel(VERIFY.reviewTitle, VERIFY.reviewLede);
  if (stage.at === "off") return panel(VERIFY.offTitle, VERIFY.offLede);

  const kinds = data.view.idKinds;
  const missing = stage.missing;
  const tier2 = data.limits.tiers.find((t) => t.tier === 2);
  const help = (k: IdKind): string => (missing.length > 0 && !missing.includes(k) ? VERIFY.heldHelp(k) : VERIFY.help[k]);
  return (
    <Screen className="app-col">
      <TopBar back="/settings" />
      <form className="app-viewin" key="form" onSubmit={(e) => void submit(e)} noValidate>
        <div className="flowhead">
          <h1>Tier 2</h1>
          <Link href={back} className="stl-btn stl-btn-quiet">
            Back
          </Link>
        </div>
        <h2 className="title" data-testid="verify-state">
          {missing.length > 0 ? missingIdLine(missing) : `Raise your limit to ${tier2 ? dailyText(tier2.dailyUsd) : ""} a day`}
        </h2>
        <p className="lede">{missing.length > 0 ? missingLede(data.view) : VERIFY.formLede(kinds)}</p>
        {kinds.map((k) => (
          <IdField
            key={k}
            kind={k}
            value={typed[k]}
            help={help(k)}
            error={refusal?.field === k ? refusal.text : undefined}
            onChange={(v) => {
              setTyped((t) => ({ ...t, [k]: v }));
              if (refusal?.field === k) setRefusal(undefined);
            }}
          />
        ))}
        <p className="small tv-under">{VERIFY.under(kinds)}</p>
        {refusal && refusal.field === null ? (
          <p className="fmsg" role="alert">
            <WithSupport text={refusal.text} />
          </p>
        ) : null}
        {note ? (
          <p className="fmsg calm" role="status">
            {note}
          </p>
        ) : busy ? (
          <p className="fmsg calm" role="status">
            <span className="chip pending">Checking</span>
          </p>
        ) : null}
        <Button type="submit" block disabled={busy}>
          Verify
        </Button>
        <h2 className="st-h why-h">{VERIFY.whyTitle}</h2>
        <p className="small">{VERIFY.why}</p>
        <ul className="del-list">
          <li>
            <b>What we keep:</b> {VERIFY.keep}
          </li>
          <li>
            <b>What they can&apos;t do:</b> {VERIFY.cant}
          </li>
        </ul>
      </form>
    </Screen>
  );
}

/**
 * Settings › Verify: the one way in to a higher limit (D20). An open check shows the in-review state at any tier;
 * otherwise it routes by tier. Tier 1 gets the Tier 2 form; Tier 2 missing an ID is asked for it; Tier 2 with nothing
 * missing goes on to Tier 3; Tier 3 is done. `?return=` (one of
 * the three money flows) becomes "Back to {flow}" once verified.
 */
export default function Verify() {
  return (
    <Suspense fallback={null}>
      <VerifyFlow />
    </Suspense>
  );
}
