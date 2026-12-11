import type { AdminPermission } from "@settle/contracts";
import { USER } from "../../lib/admin/copy";

export type UserAction = "freeze" | "unlock" | "reprovision" | "note";

/**
 * The user page's action bar. Each button shows only when its permission is in the view's `actions`: the api lists
 * what this admin's role may do to this user now (freeze or unfreeze by state, unlock only during a lockout).
 */
export function UserActions({ actions, frozen, lockout, onOpen }: { actions: readonly AdminPermission[]; frozen: boolean; lockout: boolean; onOpen: (a: UserAction) => void }) {
  const has = (p: AdminPermission) => actions.includes(p);
  const btn = (a: UserAction, label: string, disabled = false) => (
    <button key={a} type="button" className="btn sm btn-line" onClick={() => onOpen(a)} disabled={disabled} {...(disabled ? { title: "Not locked out" } : {})}>
      {label}
    </button>
  );
  const shown = [
    frozen ? (has("users.unfreeze") ? btn("freeze", USER.unfreeze) : null) : has("users.freeze") ? btn("freeze", USER.freeze) : null,
    has("codes.unlock") ? btn("unlock", USER.unlock, !lockout) : null,
    has("wallet.reprovision") ? btn("reprovision", USER.reprovision) : null,
    has("notes.add") ? btn("note", USER.note) : null,
  ].filter((x) => x !== null);
  return (
    <div className="uacts">
      {shown}
      {shown.length === 0 ? (
        <span className="small" style={{ alignSelf: "center" }}>
          {USER.readOnly}
        </span>
      ) : null}
    </div>
  );
}
