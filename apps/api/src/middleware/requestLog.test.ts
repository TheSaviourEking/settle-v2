import { createLogger } from "@settle/observability";
import { describe, expect, it } from "vitest";
import { useApi } from "../testing/harness.js";

const lines: string[] = [];
const api = useApi({}, { logger: createLogger({ service: "api", env: "ci", sink: (l) => void lines.push(l) }) });

describe("access log", () => {
  it("skips the orchestrator probes (still echoing a request id) but logs other requests", async () => {
    lines.length = 0;
    const res = await api.call("GET", "/v1/healthz");
    expect(res.headers.get("x-request-id")).toBeTruthy();
    await api.call("GET", "/v1/readyz");
    expect(lines.filter((l) => l.includes("http.request"))).toEqual([]);
    await api.call("GET", "/v1/public/nobody");
    expect(lines.filter((l) => l.includes("http.request")).length).toBe(1);
  });
});
