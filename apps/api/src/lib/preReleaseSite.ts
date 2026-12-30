// Which site pre-release QA scans. Before launch it is the beta site; once the
// launch task is Completed the beta is stale, so the live site is scanned.
export interface SiteChoice {
  url: string | null
  source: string
  /** Why nothing is scanned, when url is null. */
  reason?: string
}

export const EMPTY_BETA_REASON =
  "The beta site is empty or not found, so nothing was scanned. If the site is already live, mark the launch task Completed and trigger again; otherwise correct the Beta site URL in TED."

export const NO_LIVE_REASON =
  "You chose the live site, but the TED client page has no Website URL. Add it and trigger again."

/** A 404/410, or a homepage with almost no visible text (a bare WordPress). */
export function looksEmptySite(status: number, html: string): boolean {
  if (status === 404 || status === 410) return true
  if (status !== 200) return false // bot protection, 5xx: let the scan report it
  const text = html
    .replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  return text.length < 300
}

export async function isEmptySite(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/128 Safari/537.36" },
      signal: AbortSignal.timeout(20000),
    })
    return looksEmptySite(r.status, await r.text())
  } catch {
    return false // unreachable from here is not proof; the scan says why
  }
}

export async function chooseSite(opts: {
  launched: boolean
  liveUrl: string | null
  betaUrl: string | null
  /** What the person picked in TED (trigger.targetSite); absent means decide here. */
  asked?: string | null
  isEmpty?: (url: string) => Promise<boolean>
}): Promise<SiteChoice> {
  const asked = String(opts.asked || "").toLowerCase()
  if (asked === "live") {
    return opts.liveUrl
      ? { url: opts.liveUrl, source: "live site, chosen in TED" }
      : { url: null, source: "", reason: NO_LIVE_REASON }
  }
  if (asked !== "beta" && opts.launched && opts.liveUrl) {
    return { url: opts.liveUrl, source: "live site, because the launch task is Completed" }
  }
  if (!opts.betaUrl) return { url: null, source: "" }
  if (await (opts.isEmpty || isEmptySite)(opts.betaUrl)) {
    return { url: null, source: "", reason: EMPTY_BETA_REASON }
  }
  return { url: opts.betaUrl, source: "TED client page (Beta site URL)" }
}
