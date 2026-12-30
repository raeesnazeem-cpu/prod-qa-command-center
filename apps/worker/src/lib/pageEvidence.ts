// Failed findings with no picture of their own get the page's screenshot, so a
// report can be checked by eye. One upload per page, only when something failed.
import { isRealDefect } from "@qacc/shared"
import { uploadScreenshot } from "./supabaseStorage"

export function pageEvidence(shot: Buffer | null, path: string) {
  let url: Promise<string | null> | null = null
  return async (findings: any[]): Promise<any[]> => {
    if (!shot) return findings
    const needs = (f: any) => !f.screenshot_url && isRealDefect(f)
    if (!findings.some(needs)) return findings
    url ??= uploadScreenshot(shot, path).catch(() => null)
    const u = await url
    return u ? findings.map((f) => (needs(f) ? { ...f, screenshot_url: u } : f)) : findings
  }
}
