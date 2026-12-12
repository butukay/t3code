import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  collectHttpQuotaSources,
  collectLimitPools,
  type LimitAccount,
  type LimitPool,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";

export type HttpQuotaSource = ReturnType<typeof collectHttpQuotaSources>[number];

export const QUOTA_CARD_SOURCES = new Set<string>(["zai"]);

const WINDOW_DURATION_PATTERN = /-(\d+)-(hours?|weeks?)$/;
const UNAVAILABLE_SUFFIX_PATTERN = / · (quota|balance) unavailable$/;

export function isHttpQuotaCardSource(source: Pick<HttpQuotaSource, "id">): boolean {
  return QUOTA_CARD_SOURCES.has(source.id);
}

export function parseHttpQuotaWindowDurationMins(windowId: string): number | undefined {
  const match = WINDOW_DURATION_PATTERN.exec(windowId);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2];
  if (!Number.isFinite(amount) || !unit) return undefined;
  const minutesPerUnit = unit.startsWith("hour") ? 60 : 7 * 24 * 60;
  return amount * minutesPerUnit;
}

export function buildHttpQuotaPools(
  source: HttpQuotaSource,
  now: number,
): {
  readonly pools: readonly LimitPool[];
  readonly unavailable: readonly LimitAccount[];
} {
  const driver = ProviderDriverKind.make(source.id);
  const accounts: LimitAccount[] = (source.quotaAccounts ?? []).map((account) => ({
    key: `${source.key}:${account.id}`,
    driver,
    displayName: account.label,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: source.label,
    redeem: null,
    limits: {
      checkedAt: source.checkedAt,
      windows: account.windows.map((window) => {
        const windowDurationMins = parseHttpQuotaWindowDurationMins(window.id);
        return windowDurationMins === undefined ? window : { ...window, windowDurationMins };
      }),
    },
  }));
  const available = accounts.filter((account) => account.limits.windows.length > 0);
  const unavailable = accounts.filter((account) => account.limits.windows.length === 0);
  const order = new Map(available.map((account, index) => [account.key, index]));
  const pools = collectLimitPools(available, now).map((provider) => ({
    ...provider,
    windows: provider.windows.map((pool) => ({
      ...pool,
      columns: [...pool.columns].sort(
        (left, right) => (order.get(left.account.key) ?? 0) - (order.get(right.account.key) ?? 0),
      ),
    })),
  }));
  return { pools, unavailable };
}

export function splitQuotaWindowLabel(label: string): {
  readonly title: string;
  readonly subtitle?: string;
} {
  const newline = label.indexOf("\n");
  if (newline === -1) return { title: label };
  return {
    title: label.slice(0, newline),
    subtitle: label.slice(newline + 1),
  };
}

export function formatUnavailableHttpQuotaAccount(
  account: Pick<LimitAccount, "key" | "displayName" | "limits">,
  resolve?: Parameters<typeof limitsNotice>[1],
): string {
  const displayName = account.displayName ?? account.key;
  if (UNAVAILABLE_SUFFIX_PATTERN.test(displayName)) return displayName;
  const notice = limitsNotice(account.limits, resolve);
  return notice ? `${displayName} · ${notice}` : displayName;
}
