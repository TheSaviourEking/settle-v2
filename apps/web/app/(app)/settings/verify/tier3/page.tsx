"use client";

import { Button, Field, Screen } from "@settle/ui";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";
import { IdCapture } from "../../../../../components/IdCapture";
import { TopBar } from "../../../../../components/TopBar";
import { api, ApiError } from "../../../../../lib/api";
import { DOCUMENT_NAME, VERIFY } from "../../../../../lib/copy";
import { canSend, photoParts, type Photos, type Shot } from "../../../../../lib/photos";
import { dailyText, loadFailure, returnPath, tier3Entry, verifyHref, type LimitsView, type VerificationView } from "../../../../../lib/verify";

type Step = "address" | "photos" | "sent" | "review";

interface Address {
  line1: string;
  line2: string;
  city: string;
  state: string;
}

/**
 * Settings › Verify, Tier 3: the address (declared, no proof), then a photo of an ID document and a selfie, sent
 * together as one multipart upload; then "Sent for checking". Only a Tier 2 account with every Tier 2 ID on file
 * and Tier 3 switched on gets here: anyone else goes back to `/settings/verify`, which routes them. Every refusal is
 * the API's message as it comes, under the photos; Send for checking is never disabled by one. The page owns the
 * photos: IdCapture draws them, so after Back the rows show exactly what Send for checking would send. A Tier 2
 * account with a document already with the provider sees "Sent for checking"; with any other open case, the
 * in-review copy (`inReview` does not say which kind).
 */
function Tier3Flow() {
  const router = useRouter();
  const ret = returnPath(useSearchParams().get("return"));
  const [limits, setLimits] = useState<LimitsView>();
  const [step, setStep] = useState<Step>();
  const [address, setAddress] = useState<Address>({ line1: "", line2: "", city: "", state: "" });
  const [addressError, setAddressError] = useState<string>();
  const [photos, setPhotos] = useState<Photos>({});
  const [preparing, setPreparing] = useState<Shot[]>([]);
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string>();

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

  useEffect(() => {
    Promise.all([api<VerificationView>("/verify"), api<LimitsView>("/limits")])
      .then(([v, l]) => {
        const entry = tier3Entry(v);
        if (entry === "away") return router.replace(verifyHref(ret));
        setLimits(l);
        setStep(entry);
      })
      .catch((e: unknown) => {
        if (!signedOut(e)) setLoadError(loadFailure(e));
      });
  }, [router, ret, signedOut]);

  function toPhotos(e: FormEvent) {
    e.preventDefault();
    if (!address.line1.trim() || !address.city.trim() || !address.state.trim()) return setAddressError(VERIFY.addressMissing);
    setAddressError(undefined);
    setStep("photos");
  }

  async function send() {
    if (busy || !canSend(photos, preparing)) return;
    setBusy(true);
    setMessage(undefined);
    const form = new FormData();
    for (const p of photoParts(photos)) form.set(p.name, p.blob, p.filename);
    const line2 = address.line2.trim();
    form.set("address", JSON.stringify({ line1: address.line1.trim(), ...(line2 ? { line2 } : {}), city: address.city.trim(), state: address.state.trim(), country: "NG" }));
    try {
      await api<{ checkId: string }>("/verify/document", { method: "POST", body: form });
      setStep("sent");
    } catch (e) {
      if (signedOut(e)) return;
      setMessage(e instanceof ApiError && e.status > 0 ? e.message : `We couldn't send your photos right now. ${VERIFY.safe} Try again.`);
    } finally {
      setBusy(false);
    }
  }

  if (loadError || !limits || !step) {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        {loadError ? (
          <div className="home-err">
            <p role="alert" className="app-warn">
              {loadError}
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

  const tier3 = limits.tiers.find((t) => t.tier === 3);
  const tier3Daily = tier3 ? dailyText(tier3.dailyUsd) : "";

  if (step === "review") {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        <div className="app-viewin" key="review">
          <div className="flowhead">
            <h1>Verify</h1>
            <Link href="/settings/limits" className="stl-btn stl-btn-quiet">
              Done
            </Link>
          </div>
          <p className="small">
            <span className="chip pending">Checking</span>
          </p>
          <h2 className="title" data-testid="verify-state">
            {VERIFY.reviewTitle}
          </h2>
          <p className="lede">{VERIFY.reviewLede}</p>
          <div className="su-foot">
            <Link href="/settings/limits" className="stl-btn stl-btn-line">
              Back to limits
            </Link>
          </div>
        </div>
      </Screen>
    );
  }

  if (step === "sent") {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        <div className="app-viewin" key="sent">
          <div className="flowhead">
            <h1>Tier 3</h1>
            <Link href="/settings/limits" className="stl-btn stl-btn-quiet">
              Done
            </Link>
          </div>
          <p className="small">
            <span className="chip pending">Checking</span>
          </p>
          <h2 className="title" data-testid="verify-state">
            {VERIFY.tier3SentTitle}
          </h2>
          <p className="lede">{VERIFY.tier3SentLede}</p>
          <dl className="kv">
            <div>
              <dt>Your limit now</dt>
              <dd>{dailyText(limits.out.dailyUsd)} a day</dd>
            </div>
            <div>
              <dt>If the check passes</dt>
              <dd>{tier3Daily} a day</dd>
            </div>
            <div>
              <dt>Getting paid</dt>
              <dd>Works as normal</dd>
            </div>
          </dl>
          <div className="su-foot">
            <Link href="/settings/limits" className="stl-btn stl-btn-line">
              Back to limits
            </Link>
          </div>
        </div>
      </Screen>
    );
  }

  if (step === "photos") {
    return (
      <Screen className="app-col">
        <TopBar back="/settings" />
        <div className="app-viewin" key="photos">
          <div className="flowhead">
            <h1>Tier 3</h1>
            <button type="button" className="stl-btn stl-btn-quiet" onClick={() => setStep("address")}>
              Back
            </button>
          </div>
          <p className="small">2 of 2</p>
          <h2 className="title">A photo of your {DOCUMENT_NAME}</h2>
          <p className="lede">{VERIFY.tier3PhotoLede}</p>
          <IdCapture photos={photos} onChange={setPhotos} onPreparing={setPreparing} {...(message ? { message } : {})} />
          <div className="su-foot">
            <Button block disabled={busy || !canSend(photos, preparing)} onClick={() => void send()}>
              {busy ? "Sending" : "Send for checking"}
            </Button>
          </div>
        </div>
      </Screen>
    );
  }

  const field = (key: keyof Address, label: string, autoComplete: string, placeholder: string) => (
    <Field
      label={label}
      name={key}
      autoComplete={autoComplete}
      placeholder={placeholder}
      value={address[key]}
      onChange={(e) => {
        setAddress((a) => ({ ...a, [key]: e.target.value }));
        setAddressError(undefined);
      }}
    />
  );
  return (
    <Screen className="app-col">
      <TopBar back="/settings" />
      <form className="app-viewin" key="address" onSubmit={toPhotos} noValidate>
        <div className="flowhead">
          <h1>Tier 3</h1>
          <Link href="/settings/limits" className="stl-btn stl-btn-quiet">
            Back
          </Link>
        </div>
        <p className="small">1 of 2</p>
        <h2 className="title">Raise your limit to {tier3Daily} a day</h2>
        <p className="lede">{VERIFY.tier3Lede}</p>
        {field("line1", "Street address", "address-line1", "12 Admiralty Way")}
        {field("line2", "Flat, floor or landmark (optional)", "address-line2", "Flat 4")}
        {field("city", "City", "address-level2", "Lekki")}
        {field("state", "State", "address-level1", "Lagos")}
        <dl className="kv">
          <div>
            <dt>Country</dt>
            <dd>Nigeria</dd>
          </div>
        </dl>
        <p className="small">{VERIFY.tier3AddressNote}</p>
        {addressError ? (
          <p className="fmsg" role="alert">
            {addressError}
          </p>
        ) : null}
        <div className="su-foot">
          <Button type="submit" block>
            Continue
          </Button>
        </div>
      </form>
    </Screen>
  );
}

export default function Tier3() {
  return (
    <Suspense fallback={null}>
      <Tier3Flow />
    </Suspense>
  );
}
