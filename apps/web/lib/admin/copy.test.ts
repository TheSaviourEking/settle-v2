import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ADMIN_ERROR_COPY, CONFIRM, adminErrorText, loopLabel, whoText } from "./copy";

const design = readFileSync(fileURLToPath(new URL("../../../../docs/v2/design/settle-admin.html", import.meta.url)), "utf8");

describe("console copy", () => {
  it("console error copy never mentions --note", () => {
    for (const [code, text] of Object.entries(ADMIN_ERROR_COPY)) {
      const shown = typeof text === "function" ? text({ max: "500", kind: "phone" }) : text;
      expect(shown, code).not.toMatch(/--\w/);
    }
    // An unknown code never passes a command-line text through.
    expect(adminErrorText("SOMETHING_NEW", "Add --note \"...\" to say why.")).not.toContain("--note");
    expect(adminErrorText("ADMIN_REASON_REQUIRED", "pass --note")).toBe(CONFIRM.emptyReason);
  });

  it("the empty-reason error copy matches the design", () => {
    expect(CONFIRM.emptyReason).toBe("Add a reason. Every change in the console says why.");
    expect(design).toContain(CONFIRM.emptyReason);
    expect(design).toContain(CONFIRM.reasonLabel);
    expect(adminErrorText("ADMIN_REASON_REQUIRED")).toBe(CONFIRM.emptyReason);
    expect(adminErrorText("ADMIN_REASON_REQUIRED", undefined, { max: "500" })).toBe("Keep the reason under 500 characters.");
    expect(adminErrorText("ADMIN_REASON_PII")).toBe("Name things by id: a reason can't hold an ID, account or phone number, a date or an email.");
  });

  it("a conflict shows the server's own words, which name what is in the way", () => {
    const said = "Case D-1042 already has a pending adjustment, ADJ-1001. Decide or cancel it first.";
    expect(adminErrorText("CONFLICT", said)).toBe(said);
    // Unfit or missing text falls back to the console's own line.
    expect(adminErrorText("CONFLICT", "Pass --note to say why.")).toBe("That has already been done. Nothing was changed.");
    expect(adminErrorText("CONFLICT")).toBe("That has already been done. Nothing was changed.");
  });

  it("names the system and the command line, never a broken admin", () => {
    expect(whoText({ system: true })).toBe("System");
    expect(whoText({ cli: "ops-cli:dev" })).toBe("Command line");
    expect(whoText({ name: "Ifeoma Nwosu", role: "operations" })).toBe("Ifeoma Nwosu");
  });

  it("labels worker loops in plain words", () => {
    expect(loopLabel("payouts")).toBe("Payout tracking");
    expect(loopLabel("sanctions")).toBe("Screening lists");
    expect(loopLabel("unknown_loop")).toBe("unknown_loop");
  });
});
