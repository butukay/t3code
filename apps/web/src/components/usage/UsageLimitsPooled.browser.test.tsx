import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, IsoDateTime, UsageLimitSourceId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const CHECKED_AT = IsoDateTime.make("2026-12-10T00:00:00.000Z");
const NOW = Date.parse("2026-12-10T00:00:00.000Z");

it("renders silk and zai-mux HTTP quota sources as quota cards with subtitles, fallbacks, and popovers", async () => {
  const presentations = new Map([
    [
      EnvironmentId.make("primary"),
      {
        entry: { target: { label: "Local" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("silk"),
              kind: "http" as const,
              label: "Silk Compute",
              checkedAt: CHECKED_AT,
              accounts: [],
              quotaAccounts: [
                {
                  id: "silk",
                  label: "Silk Compute",
                  windows: [
                    {
                      id: "credits",
                      kind: "session" as const,
                      label: "Balance -0.06$\nLimit 50.00$",
                      usedPercent: 100,
                    },
                    {
                      id: "plan",
                      kind: "monthly" as const,
                      label: "Plan 18.42$\nLimit 200.00$",
                      usedPercent: 91,
                    },
                  ],
                },
              ],
            },
            {
              id: UsageLimitSourceId.make("zai-mux"),
              kind: "http" as const,
              label: "Z.ai Coding Plan",
              checkedAt: CHECKED_AT,
              accounts: [],
              quotaAccounts: [
                {
                  id: "a",
                  label: "Account A",
                  windows: [
                    {
                      id: "tokens-5-hours",
                      kind: "session" as const,
                      label: "Credits (5 hours)",
                      usedPercent: 11,
                      resetsAt: IsoDateTime.make("2026-12-10T04:00:00.000Z"),
                    },
                  ],
                },
                {
                  id: "b",
                  label: "Account B · quota unavailable",
                  windows: [],
                },
                {
                  id: "c",
                  label: "Account C",
                  windows: [],
                },
              ],
            },
            {
              id: UsageLimitSourceId.make("other"),
              kind: "http" as const,
              label: "Other HTTP Source",
              checkedAt: CHECKED_AT,
              accounts: [],
              quotaAccounts: [
                {
                  id: "plain",
                  label: "Plain Account",
                  windows: [
                    {
                      id: "daily",
                      kind: "session" as const,
                      label: "Daily",
                      usedPercent: 25,
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  ]);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled presentations={presentations} now={NOW} />
    </RegistryContext.Provider>,
  );

  await expect
    .element(screen.getByRole("heading", { name: "Silk Compute", exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Balance -0.06$", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Limit 50.00$", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Plan 18.42$", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Limit 200.00$", { exact: true })).toBeVisible();

  await expect
    .element(screen.getByRole("heading", { name: "Z.ai Coding Plan", exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Credits (5 hours)", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Account B · quota unavailable", { exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByText("Account C · No limits reported.", { exact: true }))
    .toBeVisible();

  await expect
    .element(screen.getByRole("heading", { name: "Other HTTP Source", exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Plain Account", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("75% left", { exact: true })).toBeVisible();

  await screen.getByRole("button", { name: /Account A: 89% left/ }).click();
  await expect.element(page.getByText("Even pace", { exact: true })).toBeVisible();
  await expect.element(page.getByText("80% left by now", { exact: true })).toBeVisible();
});
