import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHttpQuotaPools,
  formatUnavailableHttpQuotaAccount,
  isHttpQuotaCardSource,
  parseHttpQuotaWindowDurationMins,
  splitQuotaWindowLabel,
  type HttpQuotaSource,
} from "./httpQuotaCards";

const CHECKED_AT = IsoDateTime.make("2026-12-10T00:00:00.000Z");
const NOW = Date.parse("2026-12-10T00:00:00.000Z");

function makeSource(overrides: Partial<HttpQuotaSource> = {}): HttpQuotaSource {
  return {
    id: UsageLimitSourceId.make("zai"),
    key: "env:zai",
    kind: "http",
    label: "Z.ai Coding Plan",
    checkedAt: CHECKED_AT,
    accounts: [],
    quotaAccounts: [],
    ...overrides,
  };
}

describe("httpQuotaCards", () => {
  it("enables quota cards only for configured HTTP usage sources", () => {
    expect(isHttpQuotaCardSource({ id: UsageLimitSourceId.make("zai") })).toBe(true);
    expect(isHttpQuotaCardSource({ id: UsageLimitSourceId.make("silk") })).toBe(false);
    expect(isHttpQuotaCardSource({ id: UsageLimitSourceId.make("zai-mux") })).toBe(false);
    expect(isHttpQuotaCardSource({ id: UsageLimitSourceId.make("other") })).toBe(false);
  });

  it("parses hour and week durations from window id suffixes", () => {
    expect(parseHttpQuotaWindowDurationMins("tokens-5-hours")).toBe(300);
    expect(parseHttpQuotaWindowDurationMins("tokens-1-hour")).toBe(60);
    expect(parseHttpQuotaWindowDurationMins("weekly-1-week")).toBe(10_080);
    expect(parseHttpQuotaWindowDurationMins("biweekly-2-weeks")).toBe(20_160);
    expect(parseHttpQuotaWindowDurationMins("credits")).toBeUndefined();
    expect(parseHttpQuotaWindowDurationMins("tokens-5-days")).toBeUndefined();
  });

  it("preserves original account order, attaches parsed windowDurationMins, and separates unavailable accounts", () => {
    const source = makeSource({
      quotaAccounts: [
        {
          id: "second-alphabetically-z",
          label: "Zeta",
          windows: [
            {
              id: "session-5-hours",
              kind: "session",
              label: "Credits (5 hours)",
              usedPercent: 20,
              resetsAt: IsoDateTime.make("2026-12-10T04:00:00.000Z"),
            },
          ],
        },
        {
          id: "first-alphabetically-a",
          label: "Alpha",
          windows: [
            {
              id: "session-5-hours",
              kind: "session",
              label: "Credits (5 hours)",
              usedPercent: 50,
              resetsAt: IsoDateTime.make("2026-12-10T01:00:00.000Z"),
            },
          ],
        },
        {
          id: "offline",
          label: "Backup · quota unavailable",
          windows: [],
        },
        {
          id: "empty",
          label: "Empty Account",
          windows: [],
        },
      ],
    });

    const { pools, unavailable } = buildHttpQuotaPools(source, NOW);
    expect(pools).toHaveLength(1);

    const windowPool = pools[0]!.windows[0]!;
    expect(windowPool.columns.map((column) => column.account.displayName)).toEqual([
      "Zeta",
      "Alpha",
    ]);
    expect(windowPool.columns[0]?.window?.windowDurationMins).toBe(300);
    expect(windowPool.columns[1]?.window?.windowDurationMins).toBe(300);
    expect(windowPool.pace).not.toBeNull();

    expect(unavailable.map((account) => account.displayName)).toEqual([
      "Backup · quota unavailable",
      "Empty Account",
    ]);
  });

  it("splits multiline window labels into title and subtitle", () => {
    expect(splitQuotaWindowLabel("Balance -0.06$\nLimit 50.00$")).toEqual({
      title: "Balance -0.06$",
      subtitle: "Limit 50.00$",
    });
    expect(splitQuotaWindowLabel("Plan 18.42$\nLine 1\nLine 2")).toEqual({
      title: "Plan 18.42$",
      subtitle: "Line 1\nLine 2",
    });
    expect(splitQuotaWindowLabel("Credits (5 hours)")).toEqual({
      title: "Credits (5 hours)",
    });
  });

  it("formats unavailable account fallback text without duplicating existing unavailable suffixes", () => {
    const emptyLimits = { checkedAt: CHECKED_AT, windows: [] };
    expect(
      formatUnavailableHttpQuotaAccount({
        key: "env:zai:a",
        displayName: "Alpha · quota unavailable",
        limits: emptyLimits,
      }),
    ).toBe("Alpha · quota unavailable");
    expect(
      formatUnavailableHttpQuotaAccount({
        key: "env:zai:s",
        displayName: "Zai · balance unavailable",
        limits: emptyLimits,
      }),
    ).toBe("Zai · balance unavailable");
    expect(
      formatUnavailableHttpQuotaAccount({
        key: "env:zai:b",
        displayName: "Beta",
        limits: emptyLimits,
      }),
    ).toBe("Beta · No limits reported.");
  });
});
