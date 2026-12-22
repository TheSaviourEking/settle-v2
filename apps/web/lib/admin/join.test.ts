import { describe, expect, it } from "vitest";
import { joinTokenOf } from "./join";

describe("joinTokenOf", () => {
  it("reads the token from the fragment, where no server ever sees it", () => {
    expect(joinTokenOf("https://admin.x.test/admin/join#t=Abc_123-x")).toEqual({ token: "Abc_123-x", clean: "/admin/join" });
  });

  it("takes no token from the query string, and always gives the path without query or fragment", () => {
    expect(joinTokenOf("https://admin.x.test/admin/join?t=Old_1")).toEqual({ token: "", clean: "/admin/join" });
    expect(joinTokenOf("https://admin.x.test/admin/join?t=Old_1#t=New_2")).toEqual({ token: "New_2", clean: "/admin/join" });
    expect(joinTokenOf("https://admin.x.test/admin/join")).toEqual({ token: "", clean: "/admin/join" });
    expect(joinTokenOf("https://admin.x.test/admin/join#other")).toEqual({ token: "", clean: "/admin/join" });
  });
});
