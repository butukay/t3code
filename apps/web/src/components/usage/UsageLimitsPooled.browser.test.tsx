import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const now = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={now}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});

const CHECKED_AT = IsoDateTime.make("2026-12-10T00:00:00.000Z");
const NOW = Date.parse("2026-12-10T00:00:00.000Z");

it("renders zai HTTP quota source as quota cards with subtitles, fallbacks, and popovers", async () => {
  const presentations = new Map([
    [
      EnvironmentId.make("primary"),
      {
        entry: { target: { label: "Local" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("zai"),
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
                      label: "Credits (5 hours)\nLimit 28000",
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
    .element(screen.getByRole("heading", { name: "Z.ai Coding Plan", exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Credits (5 hours)", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Limit 28000", { exact: true })).toBeVisible();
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
