import { ADMIN_PERMISSION_KEYS, can, type AdminRole } from "@settle/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { UserActions } from "./UserActions";

const actionsOf = (role: AdminRole) => ADMIN_PERMISSION_KEYS.filter((p) => can(role, p));
const html = (role: AdminRole, frozen = false) =>
  renderToStaticMarkup(<UserActions actions={actionsOf(role)} frozen={frozen} lockout onOpen={() => {}} />);

describe("<UserActions>", () => {
  it("a role without a permission sees no button for it", () => {
    expect(html("operations")).toContain("Freeze user");
    expect(html("support")).not.toContain("Freeze user");
    expect(html("support")).toContain("Add internal note");
    expect(html("support", true)).not.toContain("Unfreeze user");
    expect(html("operations", true)).toContain("Unfreeze user");
    const ro = html("read_only");
    expect(ro).not.toContain("<button");
    expect(ro).toContain("Read-only. Actions need Support or above.");
  });
});
