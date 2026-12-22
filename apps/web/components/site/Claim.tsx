"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";
import { api, ApiError } from "../../lib/api";
import { linkText } from "../../lib/config";
import { usernameRule } from "../../lib/flow";
import { useLinkOrigin, useOrigins } from "../Origins";

type Status = "idle" | "invalid" | "checking" | "free" | "taken" | "error";

/** Pick a name, see whether it is free, and carry it into sign-up. Nothing is reserved until sign-up ends. */
export function Claim() {
  const router = useRouter();
  const { app } = useOrigins();
  const site = useLinkOrigin();
  const id = useId();
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState("");
  const latest = useRef(0);

  useEffect(() => {
    const ticket = ++latest.current;
    if (value === "") return setStatus("idle");
    if (usernameRule(value)) return setStatus("invalid");
    setStatus("checking");
    const timer = setTimeout(() => {
      api<{ available: boolean }>(`/username/${encodeURIComponent(value)}/available`).then(
        (r) => {
          if (latest.current === ticket) setStatus(r.available ? "free" : "taken");
        },
        (e: unknown) => {
          if (latest.current !== ticket) return;
          setError(e instanceof ApiError ? e.message : "We couldn't check that name. Try again.");
          setStatus("error");
        },
      );
    }, 350);
    return () => clearTimeout(timer);
  }, [value]);

  const help: Record<Status, string> = {
    idle: "3 to 20 letters, numbers or underscores.",
    invalid: usernameRule(value) ?? "",
    checking: "Checking",
    free: `${linkText(site, value)} is free.`,
    taken: `${linkText(site, value)} is taken. Try another name.`,
    error,
  };
  const bad = status === "taken" || status === "error";

  return (
    <form
      className="st-claim-box"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (status !== "free") return;
        const to = `/signup#name=${value}`;
        if (app) window.location.assign(`${app}${to}`);
        else router.push(to);
      }}
    >
      <div className={bad ? "st-fld err" : "st-fld"}>
        <label className="sr" htmlFor={id}>
          Username
        </label>
        <div className="st-inp">
          <span className="st-pre" aria-hidden="true">
            {linkText(site, "")}
          </span>
          <input
            id={id}
            placeholder="yourname"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={20}
            aria-invalid={bad || undefined}
            aria-describedby={`${id}-help`}
            value={value}
            onChange={(e) => setValue(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ""))}
          />
        </div>
        <p className="st-help" id={`${id}-help`} aria-live="polite">
          {help[status]}
        </p>
      </div>
      <button type="submit" className="st-btn st-btn-primary block" disabled={status !== "free"}>
        Get your link
      </button>
    </form>
  );
}
