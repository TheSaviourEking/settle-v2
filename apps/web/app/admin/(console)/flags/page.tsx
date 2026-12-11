"use client";

import { ADMIN_ROLE_LABELS, type ConfigHistoryRow, type FeatureFlags } from "@settle/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useAdmin } from "../../../../components/admin/AdminContext";
import { Chip } from "../../../../components/admin/Chip";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { Table, Th } from "../../../../components/admin/Table";
import { useFlags } from "../../../../components/admin/useFlags";
import { watDateTime } from "../../../../lib/admin/format";
import { FLAG_INFO, flagDiff, flagWord, historyOf, type FlagKey } from "../../../../lib/admin/settings";

/** A flag's state: a kill switch Paused or Running, any other flag On or Off. */
function FlagState({ k, on }: { k: FlagKey; on: boolean }) {
  const kill = FLAG_INFO[k].kill !== undefined;
  return <Chip state={kill ? (on ? "failed" : "on") : on ? "on" : "off"} label={flagWord(k, on)} />;
}

function lastChanged(history: ConfigHistoryRow[], k: FlagKey): string {
  const h = historyOf(history, [k])[0];
  return h ? `${h.actor}, ${watDateTime(h.at)}` : "";
}

/** Feature flags (`vFlags` in the drawing): global only, the two kill switches in their own section. */
export default function Flags() {
  const { me } = useAdmin();
  const router = useRouter();
  const { data, failed, reload } = useFlags();
  const flags = data?.view.kinds.feature_flags;
  const keys = flags ? (Object.keys(FLAG_INFO) as FlagKey[]) : [];
  const kills = keys.filter((k) => FLAG_INFO[k].kill);
  const others = keys.filter((k) => !FLAG_INFO[k].kill);
  const pending = flags?.scheduled ? flagDiff(flags.value, flags.scheduled.value as FeatureFlags) : [];
  const readOnly = data !== null && !data.view.actions.includes("config.flags");

  const rows = (list: FlagKey[]) =>
    list.map((k) => (
      <tr key={k} tabIndex={-1} onClick={(e) => !(e.target as HTMLElement).closest("a") && router.push(`/admin/flags/${k}`)} style={{ cursor: "pointer" }}>
        <td>
          <Link className="fkey" href={`/admin/flags/${k}`}>
            {k}
          </Link>
          {FLAG_INFO[k].kill ? <span className="small"> kill switch</span> : null}
        </td>
        <td className="ink2 trunc" style={{ maxWidth: "44ch" }}>
          {FLAG_INFO[k].desc}
        </td>
        <td>{flags ? <FlagState k={k} on={flags.value[k]} /> : null}</td>
        <td className="ink2">{data ? lastChanged(data.history, k) : ""}</td>
      </tr>
    ));
  const head = (
    <>
      <Th>Key</Th>
      <Th>Description</Th>
      <Th>Value</Th>
      <Th>Last changed</Th>
    </>
  );

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load feature flags" body="Nothing has changed. Try again." onRetry={() => void reload()} /> : null}
      <div className="ph">
        <div>
          <h1>Feature flags</h1>
          <p className="sub">Settings evaluated on the server and the same for everyone. Flags roll out finished work and switch operations off in an emergency. They never hide half-built features.</p>
        </div>
      </div>
      {flags?.scheduled && pending.length ? (
        <div className="ro" role="note">
          <b>A flag change is scheduled</b>
          <p>
            {pending.map((p) => `${p.key} turns ${p.to ? "On" : "Off"}`).join(", ")} at {watDateTime(flags.scheduled.at)} WAT. Pausing payouts or sends cancels it.
          </p>
        </div>
      ) : null}
      <div className="sect">
        <h2>Kill switches</h2>
        <span className="small">For emergencies. They take effect now.</span>
      </div>
      <Table free label="Kill switches" head={head}>
        {rows(kills)}
      </Table>
      <div className="sect">
        <h2>Flags</h2>
      </div>
      <Table free label="Flags" head={head}>
        {rows(others)}
      </Table>
      {readOnly ? (
        <p className="small" style={{ marginTop: 12 }}>
          Viewing as {ADMIN_ROLE_LABELS[me.role]}. Changing flags needs Owner or Operations.
        </p>
      ) : null}
    </div>
  );
}
