"use client";

import { ADMIN_ROLE_LABELS, type AdminMe, type SearchView } from "@settle/contracts";
import { Mark } from "@settle/ui";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AdminContext, type AdminSession } from "../../../components/admin/AdminContext";
import { ErrorBanner } from "../../../components/admin/ErrorBanner";
import { KillBanner } from "../../../components/admin/KillBanner";
import { ThemeSeg } from "../../../components/admin/ThemeSeg";
import { Toast } from "../../../components/admin/Toast";
import { ApiError } from "../../../lib/api";
import { adminApi, adminPost, query } from "../../../lib/admin/api";
import { usd } from "../../../lib/admin/format";

const NAV: Array<{ group?: string; items: Array<{ href: string; label: string }> }> = [
  {
    items: [
      { href: "/admin", label: "Overview" },
      { href: "/admin/users", label: "Users" },
      { href: "/admin/ledger", label: "Money movements" },
      { href: "/admin/recon", label: "Reconciliation" },
      { href: "/admin/cases", label: "Compliance cases" },
    ],
  },
  { group: "Settings", items: [{ href: "/admin/fees", label: "Fees and limits" }, { href: "/admin/flags", label: "Feature flags" }] },
  {
    group: "Governance",
    items: [
      { href: "/admin/audit", label: "Audit log" },
      { href: "/admin/team", label: "Team and roles" },
      { href: "/admin/passkeys", label: "Your passkeys" },
    ],
  },
];

const ENV_LABEL: Record<string, string> = { production: "Production", staging: "Staging" };
const ENV = ENV_LABEL[process.env["NEXT_PUBLIC_SETTLE_ENV"] ?? ""] ?? "Local";

const current = (path: string, href: string): boolean => (href === "/admin" ? path === "/admin" : path === href || path.startsWith(`${href}/`));

/** One search result line: a Mark, the main text and a small second line. */
type Hit = { href: string; seed: string; framed: boolean; main: string; sub: string };

function hitsOf(s: SearchView): Array<{ title: string; hits: Hit[] }> {
  const user = (u: string) => `/admin/users/${encodeURIComponent(u)}`;
  return [
    { title: "Users", hits: s.users.map((u) => ({ href: user(u.username), seed: u.username, framed: true, main: u.name, sub: `@${u.username}${u.status === "frozen" ? ", frozen" : ""}` })) },
    { title: "Payments received", hits: s.receipts.map((r) => ({ href: user(r.userName), seed: r.serial, framed: false, main: r.serial, sub: `${usd(r.amount)}, @${r.userName}` })) },
    { title: "Cash-outs", hits: s.payouts.map((p) => ({ href: user(p.userName), seed: p.serial, framed: false, main: p.serial, sub: `${usd(p.amount)}, @${p.userName}` })) },
    { title: "Sends", hits: s.transfers.map((t) => ({ href: user(t.userName), seed: t.serial, framed: false, main: t.serial, sub: `${usd(t.amount)}, @${t.userName}` })) },
    { title: "Deposits", hits: s.deposits.map((d) => ({ href: user(d.userName), seed: d.txHash, framed: false, main: `${d.txHash.slice(0, 10)}…`, sub: `${d.amount === null ? d.status : usd(d.amount)}, @${d.userName}` })) },
  ].filter((g) => g.hits.length > 0);
}

/** The top bar's search: users by name or username, payments by serial, provider references and transaction hashes. */
function Search() {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  /** The highlighted result, moved with the arrow keys; Enter opens it. */
  const [active, setActive] = useState(0);
  const [found, setFound] = useState<SearchView | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key === "/" && t && !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const term = q.trim();
    if (!term) {
      setFound(null);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      adminApi<SearchView>(`/search${query({ q: term })}`).then(
        (s) => {
          if (!live) return;
          setFound(s);
          setActive(0);
        },
        () => live && setFound(null),
      );
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);

  const groups = found ? hitsOf(found) : [];
  const flat = groups.flatMap((g) => g.hits);
  const go = (href: string) => {
    setOpen(false);
    setQ("");
    router.push(href);
  };
  return (
    <div className="search" role="search">
      <label className="sr" htmlFor="adm-q">
        Search users, payments and provider references
      </label>
      <input
        ref={input}
        id="adm-q"
        type="search"
        autoComplete="off"
        spellCheck={false}
        placeholder="Search users, payments, provider refs"
        aria-controls="adm-sres"
        aria-expanded={open && q.trim() !== ""}
        {...(open && flat[active] ? { "aria-activedescendant": `adm-opt-${active}` } : {})}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setOpen(false);
            input.current?.blur();
          }
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && flat.length) {
            e.preventDefault();
            setOpen(true);
            setActive((i) => (i + (e.key === "ArrowDown" ? 1 : flat.length - 1)) % flat.length);
          }
          const chosen = flat[active];
          if (e.key === "Enter" && chosen) {
            e.preventDefault();
            go(chosen.href);
          }
        }}
      />
      <kbd aria-hidden="true">/</kbd>
      <div className={open && q.trim() ? "sres on" : "sres"} id="adm-sres" role="listbox" aria-label="Search results">
        {found && groups.length === 0 ? <p className="none">Nothing matches “{q.trim()}”.</p> : null}
        {groups.map((g) => (
          <div key={g.title}>
            <h4>{g.title}</h4>
            {g.hits.map((h) => {
              const i = flat.indexOf(h);
              return (
              <a
                key={`${g.title}${h.main}${h.sub}`}
                id={`adm-opt-${i}`}
                href={h.href}
                role="option"
                aria-selected={i === active}
                onMouseEnter={() => setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  go(h.href);
                }}
              >
                <Mark seed={h.seed} size={24} framed={h.framed} />
                <span>{h.main}</span>
                <span className="s">{h.sub}</span>
              </a>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

/** The signed-in admin, with sign out. */
function Me({ me }: { me: AdminMe }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const signOut = async () => {
    await adminPost("/auth/signout").catch(() => undefined);
    window.location.assign("/admin/signin");
  };
  return (
    <div style={{ position: "relative" }}>
      <button type="button" className="me" aria-expanded={open} aria-controls="adm-me" onClick={() => setOpen(!open)}>
        <Mark seed={me.id} size={30} framed />
        <span className="nm">
          <b>{me.name}</b>
          <span>{ADMIN_ROLE_LABELS[me.role]}</span>
        </span>
      </button>
      <div className={open ? "pop on" : "pop"} id="adm-me">
        <p>
          Signed in as {me.email}, {ADMIN_ROLE_LABELS[me.role]}.
        </p>
        <div className="roles">
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              router.push("/admin/passkeys");
            }}
          >
            Your passkeys
          </button>
          <button type="button" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}

/** The console around every signed-in page: nav, top bar (search, environment, theme, who you are) and main. */
export default function ConsoleLayout({ children }: { children: ReactNode }) {
  const path = usePathname();
  const [me, setMe] = useState<AdminMe | null>(null);
  const [meFailed, setMeFailed] = useState(false);
  const [menu, setMenu] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [killTick, setKillTick] = useState(0);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const loadMe = useCallback(() => {
    setMeFailed(false);
    adminApi<AdminMe>("/me").then(setMe, (e: unknown) => {
      // An ended session already sends the browser to sign in (adminApi); anything else gets a banner and a retry.
      if (!(e instanceof ApiError && e.code === "ADMIN_SESSION_EXPIRED")) setMeFailed(true);
    });
  }, []);
  useEffect(loadMe, [loadMe]);
  useEffect(() => setMenu(false), [path]);

  const toast = useCallback((m: string) => {
    setToastMsg(m);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), 3600);
  }, []);
  const session = useMemo<AdminSession | null>(
    () => (me ? { me, toast, setSudoUntil: (sudoUntil: string) => setMe((m) => (m ? { ...m, sudoUntil } : m)), killChanged: () => setKillTick((n) => n + 1) } : null),
    [me, toast],
  );

  return (
    <div className="app">
      <nav className={menu ? "nav on" : "nav"} id="adm-nav" aria-label="Console">
        <Link className="logo" href="/admin" aria-label="Settle Admin, overview">
          <Mark seed="settle" size={20} />
          <span className="wm">Settle</span>
          <span className="ad">Admin</span>
        </Link>
        {NAV.map((g, i) => (
          <div key={g.group ?? i} style={{ display: "contents" }}>
            {g.group ? <div className="navg">{g.group}</div> : null}
            {g.items.map((n) => (
              <Link key={n.href} href={n.href} {...(current(path, n.href) ? { "aria-current": "page" as const } : {})}>
                {n.label}
              </Link>
            ))}
          </div>
        ))}
        <div className="navfoot">Times in WAT, Lagos.</div>
      </nav>
      <div style={{ minWidth: 0 }}>
        <header className="top">
          <button type="button" className="menu-btn" aria-expanded={menu} aria-controls="adm-nav" onClick={() => setMenu(!menu)}>
            Menu
          </button>
          <Search />
          <div className="top-r">
            <span className="env" title={ENV === "Production" ? "You are changing live money settings" : undefined}>
              {ENV}
            </span>
            <ThemeSeg />
            {me ? <Me me={me} /> : null}
          </div>
        </header>
        <main className="main" id="main" tabIndex={-1}>
          {me ? <KillBanner tick={`${path}:${killTick}`} /> : null}
          {meFailed ? <ErrorBanner title="Couldn’t load your session" body="Nothing has changed. Check your connection and try again." onRetry={loadMe} /> : null}
          {session ? <AdminContext.Provider value={session}>{children}</AdminContext.Provider> : null}
        </main>
      </div>
      <Toast message={toastMsg} />
    </div>
  );
}
