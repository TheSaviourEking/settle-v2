import { describe, expect, it } from "vitest";
import { joinTokenOf } from "./join";

describe("joinTokenOf", () => {
  it("reads the token from the fragment, where no server ever sees it", () => {
    expect(joinTokenOf("https://admin.x.test/admin/join#t=Abc_123-x")).toEqual({ token: "Abc_123-x", clean: "/admin/join" });
  });

  it("still opens an old ?t= link, and always gives the path without query or fragment", () => {
    expect(joinTokenOf("https://admin.x.test/admin/join?t=Old_1")).toEqual({ token: "Old_1", clean: "/admin/join" });
    expect(joinTokenOf("https://admin.x.test/admin/join")).toEqual({ token: "", clean: "/admin/join" });
    expect(joinTokenOf("https://admin.x.test/admin/join#other")).toEqual({ token: "", clean: "/admin/join" });
  });
});
