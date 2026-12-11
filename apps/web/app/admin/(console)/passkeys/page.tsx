"use client";

import type { AdminPage, PasskeyView } from "@settle/contracts";
import { useCallback, useEffect, useState } from "react";
import { useAdmin } from "../../../../components/admin/AdminContext";
import { ConfirmInPlace } from "../../../../components/admin/ConfirmInPlace";
import { ErrorBanner } from "../../../../components/admin/ErrorBanner";
import { Table, Th } from "../../../../components/admin/Table";
import { ApiError } from "../../../../lib/api";
import { adminApi } from "../../../../lib/admin/api";
import { SIGNIN } from "../../../../lib/admin/copy";
import { watDate, watDateTime } from "../../../../lib/admin/format";
import { passkeyAdd, passkeyCancelled } from "../../../../lib/admin/passkey";

/** Your passkeys (`vPasskeys` in the drawing): the signed-in admin's own, add one and revoke one, never the last. */
export default function Passkeys() {
  const { toast } = useAdmin();
  const [page, setPage] = useState<AdminPage<PasskeyView> | null>(null);
  const [failed, setFailed] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [revoking, setRevoking] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPage(await adminApi<AdminPage<PasskeyView>>("/passkeys"));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const keys = page?.items ?? [];
  const last = keys.length <= 1;

  const add = async (name: string) => {
    try {
      await passkeyAdd(name);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError("PASSKEY", passkeyCancelled(e) ? SIGNIN.cancelled : "That passkey couldn't be added. Try again, or use another security key or device.", 0);
    }
    setAddOpen(false);
    toast("Passkey added");
    await load();
  };

  const revoke = async (k: PasskeyView, reason: string) => {
    await adminApi(`/passkeys/${k.id}`, { method: "DELETE", body: JSON.stringify({ reason }) });
    setRevoking(null);
    toast("Passkey revoked");
    await load();
  };

  return (
    <div className="view">
      {failed ? <ErrorBanner title="Couldn’t load your passkeys" body="Nothing has changed. Try again." onRetry={() => void load()} /> : null}
      <div className="ph">
        <div>
          <h1>Your passkeys</h1>
          <p className="sub">Passkeys sign you in to Settle Admin: a security key, or the one built into your phone or laptop. Add a second one so losing a device never locks you out.</p>
        </div>
        <div className="acts">
          <button type="button" className="btn sm btn-ink" onClick={() => setAddOpen(true)}>
            Add a passkey
          </button>
        </div>
      </div>
      <ConfirmInPlace
        open={addOpen}
        title="Add a passkey"
        why="Your browser asks for a security key, or for the fingerprint, face or PIN of this device. Give it a name you will recognise."
        fieldLabel="Name"
        placeholder="For example: YubiKey, desk drawer"
        emptyError="Name the passkey first."
        button="Add a passkey"
        sudo
        onConfirm={add}
        onCancel={() => setAddOpen(false)}
      />
      <Table
        free
        label="Your passkeys"
        head={
          <>
            <Th>Name</Th>
            <Th>Added</Th>
            <Th>Last used</Th>
            <th scope="col">
              <span className="sr">Action</span>
            </th>
          </>
        }
      >
        {keys.map((k) => (
          <tr key={k.id}>
              <td>
                <b style={{ fontWeight: 450 }}>{k.label}</b>
              </td>
              <td className="ink2">{watDate(k.createdAt)}</td>
              <td className="ink2">{k.lastUsedAt ? watDateTime(k.lastUsedAt) : "Not yet"}</td>
              <td className="r">
                <button type="button" className="btn sm btn-quiet" disabled={last} onClick={() => setRevoking(k.id)}>
                  Revoke
                </button>
              </td>
          </tr>
        ))}
      </Table>
      {keys
        .filter((k) => k.id === revoking && !last)
        .map((k) => (
          <ConfirmInPlace
            key={k.id}
            open
            title={`Revoke ${k.label}?`}
            why="It can't be used to sign in again. Other passkeys keep working."
            button="Revoke"
            placeholder="Why, for example: Lost the key"
            sudo
            onConfirm={(reason) => revoke(k, reason)}
            onCancel={() => setRevoking(null)}
          />
        ))}
      {page && last ? (
        <div className="ro" role="note" style={{ marginTop: 16 }}>
          <p>You can&apos;t remove your last passkey.</p>
        </div>
      ) : null}
    </div>
  );
}
