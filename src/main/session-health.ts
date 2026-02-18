import type { Session } from "electron";

interface ActiveTabSnapshot {
  tabId: string;
  url: string;
  title: string;
}

export async function getSessionCookieSummary(
  ses: Session,
  opts?: { topDomains?: number }
): Promise<Record<string, unknown>> {
  const cookies = await ses.cookies.get({});
  const topDomains = Math.max(5, Math.min(Number(opts?.topDomains ?? 40), 200));
  const byDomain = new Map<string, { count: number; authLike: number; secure: number }>();
  for (const cookie of cookies) {
    const domain = String(cookie.domain ?? "").replace(/^\./, "").toLowerCase();
    if (!domain) continue;
    const name = String(cookie.name ?? "").toLowerCase();
    const isAuthLike = /(auth|sess|sid|token|account|user|login|mail)/.test(name);
    const current = byDomain.get(domain) ?? { count: 0, authLike: 0, secure: 0 };
    current.count += 1;
    if (isAuthLike) current.authLike += 1;
    if (cookie.secure) current.secure += 1;
    byDomain.set(domain, current);
  }

  const domains = Array.from(byDomain.entries())
    .map(([domain, info]) => ({
      domain,
      cookieCount: info.count,
      authLikeCookieCount: info.authLike,
      secureCookieCount: info.secure,
    }))
    .sort((a, b) => b.cookieCount - a.cookieCount)
    .slice(0, topDomains);

  return {
    totalCookies: cookies.length,
    domainCount: byDomain.size,
    topDomains: domains,
    likelyAccountDomains: domains.filter((d) => d.authLikeCookieCount > 0).slice(0, 20),
    generatedAt: new Date().toISOString(),
  };
}

export async function getSessionHealth(
  ses: Session,
  activeTab: ActiveTabSnapshot | null
): Promise<Record<string, unknown>> {
  const summary = await getSessionCookieSummary(ses, { topDomains: 25 });
  const providers = ["yahoo.com", "mail.yahoo.com", "google.com", "mail.google.com", "outlook.live.com"];
  const likely = ((summary.topDomains as Array<{ domain: string }>) ?? [])
    .filter((d) => providers.some((p) => d.domain.includes(p)))
    .map((d) => d.domain);
  return {
    generatedAt: new Date().toISOString(),
    activeTab,
    likelyAuthenticatedProviders: likely,
    ...summary,
  };
}
