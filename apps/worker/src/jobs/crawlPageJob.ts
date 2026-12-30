import { Job } from "bullmq"
import { logRunEvent } from "../lib/runEvents"
import { checkLearnMoreButtons } from "../checks/learnMoreButtonsCheck"
import { checkPageSpeed } from "../checks/pageSpeedCheck"
import { chromium } from "playwright"
import { supabase } from "../lib/supabase"
import { qaQueue } from "../lib/queue"
import {
  postFinalReportToTED,
  // SCAN-ONLY: fix feature disabled — these announced the AI-fix hand-off.
  // postScanCompleteComment,
  // postDetectionSummary,
  precomputeFindingMedia,
  markAllTedTasksCompleted,
  postTedComment,
} from "../lib/tedSync"
import { releaseRunSlot } from "../lib/runSlot"
import { BrowserUnavailableError, isBrowserMissingError } from "../lib/browserCheck"
import { releaseReportGate, PAGES_PART } from "../lib/reportGate"
import { runCrossBrowserCheck } from "../checks/crossBrowserCheck"
import { checkExternalLinks } from "../checks/externalLinkCheck"
import { checkMeta } from "../checks/metaCheck"
import { checkConsoleErrors } from "../checks/consoleErrorCheck"
import { checkDummyContent } from "../checks/dummyContentCheck"
import { checkSpelling } from "../checks/spellingCheck"
import { checkImageCompliance } from "../checks/imageComplianceCheck"
import { checkForms } from "../checks/formTestingCheck"
import { checkWooCommerce } from "../checks/wooCommerceCheck"
import { checkResponsiveVisual } from "../checks/responsiveVisualCheck"
import { checkHeroMedia } from "../checks/heroMediaCheck"
import { checkOptimizedLinks } from "../checks/optimizedLinksCheck"
import { wpPasswordCache } from "../lib/credentialsCache"
import { checkFalseBreakpoints } from "../checks/falseBreakpointCheck"
import { checkBackend } from "../checks/backendCheck"
import { checkReviewReputation } from "../checks/reviewReputationCheck"
import { checkFunctionality } from "../checks/functionalityCheck"
import { checkHamburgerMenu } from "../checks/hamburgerMenuCheck"
import { checkBlogVerification } from "../checks/blogVerificationCheck"
import { checkImageQuality } from "../checks/imageQualityCheck"
import { checkImageRelevance } from "../checks/imageRelevanceCheck"
import { checkMediaCrop } from "../checks/mediaCropCheck"
import { checkBlogSidebar } from "../checks/blogSidebarCheck"
import { gapKeysByScope } from "@qacc/shared"
import { checkPageGaps } from "../checks/gaps/pageGapsCheck"
import { checkResponsiveGaps, RESPONSIVE_KEYS } from "../checks/gaps/responsiveGapsCheck"
import { checkHomepageGaps, HOMEPAGE_KEYS } from "../checks/gaps/homepageGapsCheck"
import { checkVisionGaps, VISION_KEYS, releaseVisionBudget } from "../checks/gaps/visionGapsCheck"
import { checkSafariLayoutDiff, SAFARI_DIFF_KEY, releaseSafariDiffBudget } from "../checks/gaps/safariLayoutDiffCheck"
import { runSiteConsistencyChecks } from "../checks/gaps/siteConsistencyCheck"
import { releaseFacts, sweepFacts } from "../checks/gaps/factsStore"
import { checkGbp } from "../checks/gbpCheck"
import { checkGrammar } from "../checks/grammarCheck"
import { checkAccessibility } from "../checks/accessibilityCheck"
import { checkAccessibilityFeatures } from "../checks/accessibilityFeaturesCheck"
import { checkUrlTabMatching } from "../checks/urlTabMatchingCheck"
import {
  checkPrivacyPolicy,
  checkFooterLogo,
  checkSingleScript,
  checkTopBarAndStickyHeader,
  checkFavicon,
  checkGrowth99ContactForm,
  checkChatbotAndConsultation,
  checkTextShareMetadata,
  checkCallnowLinks,
  checkUrlTabComparison,
  checkSocialShareHeading,
  checkLogoOnChatbot,
} from "../checks/preReleaseSuite"
import {
  checkPluginCount,
  checkPluginUpdatesCredentialFree,
  checkLiveSiteLink,
} from "../checks/postReleaseSuite"
import { checkGsr } from "../checks/gsrCheck"
import {
  timeCheck,
  recordTiming,
  saveTimingReport,
} from "../lib/timingCollector"
import { persistScanCheckResults } from "../lib/runResults"
import { persistRunReport } from "../lib/runReport"
import type { ThemeType } from "../lib/themeType"
import pLimit from "p-limit"
import { gotoResilient, looksBlocked, newRealContext } from "../lib/browserContext"
import { pageEvidence } from "../lib/pageEvidence"
import { markActivity } from "../lib/workerHealth"
import pino from "pino"

// How many browser-owning / HTTP checks may run at once on a single page.
// Sized for the production box (2 vCPU / 4 GB shared with qa-api) and
// multiplied by WORKER_CONCURRENCY, so keep it small unless the box grows.
const CHECK_CONCURRENCY = Math.max(
  1,
  Number(process.env.CHECK_CONCURRENCY || 2),
)

// Wall-clock limit for one attempt at a page. Most Playwright calls the checks
// make (evaluate, waits) have no timeout of their own, so on a frozen browser
// (e.g. the box out of memory) they never settle — and the page, its batch and
// the whole run hang with them. Normal pages take 30–75s; 3 min is ~2.5x the
// slowest seen. On expiry the page's browser is closed (every pending call on
// it rejects) and crawlBatchJob retries the page once.
export const PAGE_TIMEOUT_MS = Math.max(
  30000,
  Number(process.env.PAGE_TIMEOUT_MS || 180000),
)

export class PageTimeoutError extends Error {
  constructor(ms: number) {
    super(`Page timed out after ${Math.round(ms / 1000)}s`)
    this.name = "PageTimeoutError"
  }
}

const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  transport: {
    target: "pino-pretty",
    options: { colorize: true },
  },
})

// When a check throws all the way to the caller, we must NOT swallow it into an
// empty result — an empty result is indistinguishable from "check ran, found
// nothing" and gets reported to the client as a clean pass. Instead we emit a
// tool-lapse finding (title contains "Check Failed" so tedSync's
// isToolLapseFinding() marks the check "could not complete" rather than
// "passed"). The check_factor MUST match what the real check emits so the lapse
// is attributed to the right subtask.
function lapse(checkFactor: string) {
  return (e: any): any[] => {
    const msg = e?.message || String(e)
    logger.error({ checkFactor, error: msg }, "Check threw; recording tool lapse")
    return [
      {
        check_factor: checkFactor,
        title: "Check Failed",
        description: `The ${checkFactor} check encountered an unexpected error: ${msg}. Process aborted gracefully.`,
        context_text: "System Error",
        screenshot_url: null,
        status: "open",
        ai_generated: false,
      },
    ]
  }
}

// QA-gap checks by where they run (registry: packages/shared/src/gapChecks.ts).
const GAP_PAGE_KEYS = gapKeysByScope("page")
const GAP_RUN_KEYS = gapKeysByScope("run")

// Checks that only run on the homepage (see the HOMEPAGE-ONLY block below).
const HOMEPAGE_ONLY_KEYS = new Set([
  ...gapKeysByScope("homepage"),
  "logo_visibility", // vision scope, but judged on the homepage only
  "hero_media", "privacy_policy", "footer_logo", "hamburger_menu", "blog_verification",
  "top_bar_sticky", "favicon", "chatbot_consultation", "logo_chatbot", "text_share",
  "callnow_links", "url_tab_compare", "verify_plugin_updates", "plugin_number",
  "live_site_link", "page_speed", "backend_check", "review_reputation_check",
  "gbp_check", "social_share_heading", "single_script", "gsr_check",
])
// Standalone API checks run as their own jobs, never per page.
// Run-level gap checks (judged once at run end) are not per page either.
// safari_layout_diff only runs on a few key pages, so an unreadable inner page
// must not get a "could not complete" row for it.
const NON_PAGE_KEYS = new Set(["project_plan", "paid_media", "cro_audit", "video_recording", ...GAP_RUN_KEYS, "safari_layout_diff"])

const sameSiteUrl = (u: string) =>
  String(u || "")
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/$/, "")
    .toLowerCase()

/**
 * A page QACC could not load (DNS/connection error, or a bot-protection page).
 * Instead of running every check against an error page — or recording nothing,
 * which the report would show as a pass — write one "could not complete" row
 * per check that would have run on this page, and mark the page done.
 */
async function recordUnscannablePage(
  runId: string,
  pageId: string,
  pageUrl: string,
  run: any,
  enabledChecks: string[],
  reason: string,
): Promise<void> {
  const isHomepage = sameSiteUrl(pageUrl) === sameSiteUrl(run.site_url)
  const keys = enabledChecks.filter(
    (k) =>
      !NON_PAGE_KEYS.has(k) &&
      (isHomepage || !HOMEPAGE_ONLY_KEYS.has(k)) &&
      // image_relevance never runs on the homepage.
      !(isHomepage && k === "image_relevance"),
  )
  const rows = keys.map((k) => ({
    ...lapse(k)(new Error(`${reason} — ${pageUrl}`))[0],
    page_id: pageId,
    run_id: runId,
  }))
  if (rows.length > 0) {
    const { error } = await supabase.from("findings").insert(rows)
    if (error) logger.error({ pageId, error: error.message }, "Failed to record unscannable page")
  }
  await supabase
    .from("pages")
    .update({ status: "done", progress: 100, current_step: `Could not scan: ${reason}` })
    .eq("id", pageId)
  logger.warn({ runId, pageUrl, reason, checks: keys.length }, "Page not scannable; recorded as could-not-complete")
}

export async function processCrawlPageJob(job: Job) {
  const { runId, pageId, url: pageUrl } = job.data
  const wpPassword = job.data.wpPassword || wpPasswordCache.get(runId)

  if (!runId || !pageId || !pageUrl) {
    throw new Error(
      "Missing required data for crawl_page job (runId, pageId, or url)",
    )
  }

  logger.info({ runId, pageId, pageUrl }, "Processing page crawl")

  // Fetch run settings for conditional checks
  const { data: run, error: runError } = await supabase
    .from("qa_runs")
    .select(
      "status, is_woocommerce, site_url, enabled_checks, project_id, live_site_url, released_site_url, theme_type, run_type, ted_client_id",
    )
    .eq("id", runId)
    .single()

  if (runError || !run) {
    logger.error(
      { runId, error: runError?.message },
      "Failed to fetch run status for crawl_page job",
    )
    throw new Error(`Failed to fetch run status: ${runError?.message}`)
  }

  // Theme type resolved once at scan start (startRunJob) and stored on the run.
  // Threaded into the checks whose logic diverges between a classic PHP theme
  // and a block/FSE theme; everything else ignores it. Absent → "unknown", which
  // every consumer treats as the existing (block) behaviour.
  const themeType: ThemeType = (run.theme_type as ThemeType) || "unknown"

  // Check if run is paused or cancelled
  if (run.status === "paused" || run.status === "cancelled") {
    logger.info(
      { runId, pageId, status: run.status },
      "Run is paused or cancelled. Aborting crawl_page job.",
    )
    return
  }

  const updateProgress = async (progress: number, step: string) => {
    markActivity()
    if (!job.data.overrideChecks) {
      const { error: progressError } = await supabase
        .from("pages")
        .update({ progress, current_step: step })
        .eq("id", pageId)

      if (progressError) {
        logger.error(
          { pageId, error: progressError.message, progress, step },
          "Failed to update page progress in DB",
        )
      }
    }

    const progressChannel = supabase.channel(`run:${runId}`)
    await progressChannel.send({
      type: "broadcast",
      event: "page_progress",
      payload: {
        pageId,
        progress,
        current_step: step,
      },
    })
  }
  const { data: pageData } = await supabase
    .from("pages")
    .select("check_progress")
    .eq("id", pageId)
    .single()

  let currentCheckProgress: Record<string, { progress: number; step: string }> =
    pageData?.check_progress || {}

  // Progress writes are serialised and coalesced.
  //
  // Every update rewrites the WHOLE check_progress object. While checks ran
  // strictly one at a time that was safe, but once they overlap, two
  // unsynchronised writes can land out of order and the older snapshot
  // clobbers the newer one, momentarily dropping a sibling check's progress.
  //
  // Mutating the shared object stays synchronous, so in-memory state is always
  // current. The flush below persists whatever the latest state is, one write
  // at a time, collapsing bursts into a single write — which also keeps the DB
  // chatter down now that many checks report progress concurrently.
  let progressFlush: Promise<void> = Promise.resolve()
  let progressQueued = false

  const flushCheckProgress = (): Promise<void> => {
    // A queued flush has not snapshotted yet, so it will carry our mutation.
    if (progressQueued) return progressFlush

    progressQueued = true
    progressFlush = progressFlush.then(async () => {
      progressQueued = false
      const snapshot = { ...currentCheckProgress }

      const { error: progressError } = await supabase
        .from("pages")
        .update({ check_progress: snapshot })
        .eq("id", pageId)

      if (progressError) {
        logger.error(
          { pageId, error: progressError.message },
          "Failed to update check progress",
        )
      }

      const progressChannel = supabase.channel(`run:${runId}`)
      await progressChannel.send({
        type: "broadcast",
        event: "page_progress",
        payload: {
          pageId,
          check_progress: snapshot,
        },
      })
    })
    // Progress reporting must never break the chain (or the check that awaited
    // it). A rejected link would stall every later flush.
    progressFlush = progressFlush.catch((e: any) => {
      progressQueued = false
      logger.warn(
        { pageId, error: e?.message },
        "check progress flush failed; continuing",
      )
    })
    return progressFlush
  }

  const updateCheckProgress = async (
    checkKey: string,
    progress: number,
    step: string,
  ) => {
    markActivity()
    currentCheckProgress[checkKey] = { progress, step }
    await flushCheckProgress()
  }

  // Set when the page timer fires. When the caller will retry (retryOnTimeout),
  // the retry does the completion increment, so this attempt must not — or the
  // page is counted twice and the run completes early.
  let timedOut = false
  const retryPending = () => timedOut && !!job.data.retryOnTimeout
  // Set when this worker has no usable browser: the page is handed back to the
  // queue untouched — not marked failed, not counted toward completion.
  let browserMissing = false

  try {
    if (!job.data.overrideChecks) {
      logger.info({ pageId }, "Setting page status to processing")
      const { error: statusError } = await supabase
        .from("pages")
        .update({
          status: "processing",
          current_step: "Starting page crawl...",
          progress: 2,
        })
        .eq("id", pageId)

      if (statusError) {
        logger.error(
          { pageId, error: statusError.message },
          "Failed to update page status to processing",
        )
      }
    }

    // Immediate broadcast to update UI
    const initialChannel = supabase.channel(`run:${runId}`)
    await initialChannel.send({
      type: "broadcast",
      event: "page_progress",
      payload: { pageId, progress: 2, current_step: "Starting page crawl..." },
    })

    const enabledChecks = job.data.overrideChecks || run?.enabled_checks || []

    // We only need screenshots if we are doing visual regression, accessibility, or hero media!
    // const needsScreenshots = enabledChecks.some(
    //   (c) => c !== "dead_links" && c !== "project_plan",
    // )
    const needsScreenshots = false

    let screenshots: any = {}

    // We dont capture 3 viewports for the page.
    logger.info({ pageId }, "Skipping 3-viewport screenshot capture")

    if (!job.data.overrideChecks) {
      const { error: updatePageError } = await supabase
        .from("pages")
        .update({
          screenshot_url_desktop: null,
          screenshot_url_tablet: null,
          screenshot_url_mobile: null,
          status: "screenshotted",
        })
        .eq("id", pageId)

      if (updatePageError) {
        logger.error(
          { pageId, error: updatePageError.message },
          "Failed to update page status",
        )
      }
    }

    // Step 3.5: Responsive Visual Check (Check Factor 12)
    let responsiveFindings: any[] = []
    // if (screenshots.desktopBuffer && screenshots.mobileBuffer) {
    //   logger.info({ pageId }, "Running responsive visual check")
    //   responsiveFindings = await checkResponsiveVisual(
    //     screenshots.desktopBuffer,
    //     screenshots.mobileBuffer,
    //     pageUrl,
    //   ).catch((e) => {
    //     logger.error("Responsive visual check failed:", e)
    //     return []
    //   })
    // }

    // Step 4: Run automated checks
    // Step 4: Run automated checks
    logger.info({ pageId }, "Running automated checks")

    const isOnlyFastScanChecks =
      enabledChecks.length > 0 &&
      enabledChecks.every(
        (c: string) => c === "dead_links" || c === "learn_more_buttons",
      )

    let browser: any = null
    let context: any = null
    let page: any = null
    const consoleErrors: string[] = []
    const criticalErrors: string[] = []
    let hasForms = false

    if (!isOnlyFastScanChecks) {
      try {
        browser = await chromium.launch({
          headless: true,
          args: [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
          ],
        })
      } catch (e: any) {
        // A machine with no usable browser: not the page's fault. Hand the job
        // back instead of recording the page as failed (see lib/browserCheck).
        if (isBrowserMissingError(e)) {
          browserMissing = true
          throw new BrowserUnavailableError(String(e?.message || e).split("\n")[0])
        }
        throw e
      }
    }

    let pageTimer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      pageTimer = setTimeout(() => {
        timedOut = true
        logger.warn(
          { pageId, pageUrl, timeoutMs: PAGE_TIMEOUT_MS },
          "Page timed out; closing its browser",
        )
        // Every pending Playwright call on this browser rejects once it closes.
        browser?.close().catch(() => {})
        reject(new PageTimeoutError(PAGE_TIMEOUT_MS))
      }, PAGE_TIMEOUT_MS)
    })
    // The timer can fire before anything awaits the deadline.
    deadline.catch(() => {})

    let evidence = pageEvidence(null, "")

    try {
      if (!isOnlyFastScanChecks) {
        // Real UA + tolerant TLS: a bare context sends "HeadlessChrome", which
        // Cloudflare and other bot filters block on many non-WordPress sites.
        context = await newRealContext(browser)
        page = await context.newPage()

        // Console error check listener must be attached before goto
        page.on("console", (msg: any) => {
          if (
            msg.type() === "error" &&
            consoleErrors.length + criticalErrors.length < 80
          ) {
            consoleErrors.push(msg.text())
          }
        })

        page.on("pageerror", (err: any) => {
          if (consoleErrors.length + criticalErrors.length < 80) {
            criticalErrors.push(err.message)
          }
        })

        await updateProgress(
          10,
          "Navigating to website (this takes a moment)...",
        )
        // Never throws: a timeout still leaves a usable page, and a hard load
        // error gets one retry on domcontentloaded.
        const nav = await gotoResilient(page, pageUrl, { timeout: 60000 })
        if (!nav.ok) {
          logger.warn({ pageUrl, error: nav.error }, "Page could not be loaded")
        }

        // A bot-challenge page (Cloudflare "Just a moment", captcha) is not the
        // site. Give an automatic challenge a few seconds to clear first.
        let blocked = nav.ok && (await looksBlocked(page))
        if (blocked) {
          await page.waitForTimeout(8000).catch(() => {})
          blocked = await looksBlocked(page)
        }

        if (!nav.ok || blocked) {
          const reason = blocked
            ? "the site blocked the scanner (bot protection / captcha page)"
            : `the page could not be loaded (${String(nav.error || "unknown error").split("\n")[0]})`
          // Let BullMQ retry first; only the last attempt records the result.
          const attempts = Number(job.opts?.attempts || 1)
          if ((job.attemptsMade || 0) + 1 < attempts) {
            throw new Error(`Page not scannable: ${reason}`)
          }
          // Record the page as could-not-check for every check that would have
          // run here, so the report says so instead of showing a silent pass.
          await recordUnscannablePage(runId, pageId, pageUrl, run, job.data.overrideChecks || run?.enabled_checks || [], reason)
          return
        }
        await updateProgress(15, "Website loaded, initializing checks...")

        // Taken before any check resizes or clicks the page; uploaded only if something fails.
        evidence = pageEvidence(
          await page.screenshot({ type: "jpeg", quality: 55 }).catch(() => null),
          `${runId}/page_${pageId}.jpg`,
        )

        // Check for forms on page
        try {
          hasForms = (await page.$("form")) !== null
        } catch {
          hasForms = false
        }
      }

      const enabledChecks = job.data.overrideChecks || run?.enabled_checks || []
      const checkPromises: Promise<any[]>[] = []

      // ---------------------------------------------------------------------
      // Check scheduling.
      //
      // Two lanes, because the checks are not interchangeable:
      //
      //   scheduleOnSharedPage — anything that reads or mutates the crawled
      //     `page`. Serial (one at a time), which is exactly how these behaved
      //     before, so no check can observe another's DOM changes. It matters:
      //     hero_media writes marker attributes and drives video playback, and
      //     chatbot_consultation clicks a live widget and screenshots it.
      //
      //   schedule — checks that open their own browser context or are pure
      //     HTTP. These are independent of the shared page and of each other,
      //     and they are the slow ones, so this is where the parallelism pays.
      //
      // The lanes run concurrently with each other; within a lane the limit
      // applies. Concurrency is deliberately small: production runs qa-api and
      // qa-worker on one 2 vCPU / 4 GB box, and WORKER_CONCURRENCY (default 3)
      // means this whole block can already be live three times over. Each
      // browser-owning check costs a context, so a large limit here trades
      // wall-clock for OOM risk rather than buying speed.
      //
      // Previously this array was awaited via `await Promise.all(checkPromises)`
      // after almost every push — 23 times, on an array that was never cleared
      // — so each homepage check effectively ran alone. Off the homepage there
      // was no limit at all, which is the opposite failure. Both are fixed
      // here: one bounded model for every page.
      const concurrentLane = pLimit(CHECK_CONCURRENCY)
      const sharedPageLane = pLimit(1)

      // Each scheduled check is wrapped in timeCheck() so its wall-clock is
      // recorded per run (see lib/checkTimings). The leading `name` labels the
      // timing row — it mirrors the check's lapse() key.
      const schedule = (name: string, factory: () => Promise<any[]>) => {
        checkPromises.push(
          concurrentLane(() => timeCheck(runId, name, pageUrl, factory)),
        )
      }
      const scheduleOnSharedPage = (
        name: string,
        factory: () => Promise<any[]>,
      ) => {
        checkPromises.push(
          sharedPageLane(() => timeCheck(runId, name, pageUrl, factory)),
        )
      }

      // Blog sidebar — FULL SCAN ONLY, every page (silent unless the page is a
      // blog post). Scheduled FIRST on the serial shared-page lane, so it reads
      // the page exactly as crawled: no other check has clicked, submitted a
      // form or navigated it yet. Read-only (one evaluate + a screenshot on
      // fail), so it cannot disturb the checks queued behind it.
      if (enabledChecks.includes("blog_sidebar") && run.run_type === "full_scan" && page) {
        scheduleOnSharedPage("blog_sidebar", () =>
          checkBlogSidebar(page, pageUrl, runId, pageId).catch((e) => {
            logger.error("Blog sidebar check failed:", e)
            return lapse("blog_sidebar")(e)
          }),
        )
      }

      // QA-gap checks.
      //  • Page read — on the shared page, right after blog_sidebar so it sees
      //    the page as crawled. Read-only. Also runs (silently) when only the
      //    run-end checks are enabled: they need every page's facts.
      //  • Tablet/mobile layout — own context, concurrent lane.
      //  • Homepage extras (header widths, Safari, 404, menus) — own contexts.
      {
        const gapEnabled = new Set<string>(enabledChecks)
        const homeForGaps =
          sameSiteUrl(pageUrl) === sameSiteUrl(run.site_url)
        const wantsPageRead =
          GAP_PAGE_KEYS.some((k) => gapEnabled.has(k)) ||
          GAP_RUN_KEYS.some((k) => gapEnabled.has(k)) ||
          (homeForGaps && gapEnabled.has("footer_copyright"))
        if (wantsPageRead && page) {
          scheduleOnSharedPage("qa_gaps_page", () =>
            checkPageGaps(page, {
              runId,
              pageId,
              pageUrl,
              isHome: homeForGaps,
              enabled: gapEnabled,
            }).catch((e) => {
              logger.error("QA-gap page checks failed:", e)
              return GAP_PAGE_KEYS.filter((k) => gapEnabled.has(k)).flatMap((k) => lapse(k)(e))
            }),
          )
        }
        if (RESPONSIVE_KEYS.some((k) => gapEnabled.has(k))) {
          schedule("qa_gaps_responsive", () =>
            checkResponsiveGaps(pageUrl, runId, browser, gapEnabled, homeForGaps).catch((e) => {
              logger.error("QA-gap responsive checks failed:", e)
              return RESPONSIVE_KEYS.filter((k) => gapEnabled.has(k) && k !== "mobile_order").flatMap((k) => lapse(k)(e))
            }),
          )
        }
        if (VISION_KEYS.some((k) => gapEnabled.has(k))) {
          schedule("qa_gaps_vision", () =>
            checkVisionGaps(pageUrl, runId, pageId, browser, gapEnabled, homeForGaps).catch((e) => {
              logger.error("QA-gap vision checks failed:", e)
              return VISION_KEYS.filter((k) => gapEnabled.has(k)).flatMap((k) => lapse(k)(e))
            }),
          )
        }
        if (gapEnabled.has(SAFARI_DIFF_KEY)) {
          // Key pages only (home, contact, about, services); the check decides.
          schedule("qa_gaps_safari_diff", () =>
            checkSafariLayoutDiff(pageUrl, run.site_url, runId, pageId, browser).catch((e) => {
              logger.error("Safari layout diff failed:", e)
              return lapse(SAFARI_DIFF_KEY)(e)
            }),
          )
        }
        if (homeForGaps && HOMEPAGE_KEYS.some((k) => gapEnabled.has(k))) {
          schedule("qa_gaps_homepage", () =>
            checkHomepageGaps(pageUrl, runId, browser, gapEnabled, {
              runType: run.run_type,
              isWoo: !!run.is_woocommerce,
            }).catch((e) => {
              logger.error("QA-gap homepage checks failed:", e)
              return HOMEPAGE_KEYS.filter((k) => gapEnabled.has(k)).flatMap((k) => lapse(k)(e))
            }),
          )
        }
      }

      // Fetch project details and settings for pre-release checks
      let projectName = ""
      let devUrls: string[] = []

      if (
        enabledChecks.includes("text_share") ||
        enabledChecks.includes("url_tab_compare") ||
        enabledChecks.includes("url_matching")
      ) {
        const { data: project } = await supabase
          .from("projects")
          .select("name")
          .eq("id", run.project_id)
          .single()

        projectName = project?.name || ""

        if (enabledChecks.includes("url_tab_compare")) {
          const { data: runPages } = await supabase
            .from("pages")
            .select("url")
            .eq("run_id", runId)
          devUrls = runPages?.map((p) => p.url) || []
        }
      }

      if (enabledChecks.includes("hero_media")) {
        const normalize = (u: string) =>
          u
            .replace(/^https?:\/\//, "")
            .replace(/^www\./, "")
            .replace(/\/$/, "")
            .toLowerCase()
        const isHomepage = normalize(pageUrl) === normalize(run.site_url)

        if (isHomepage) {
          scheduleOnSharedPage("hero_media", () =>
            checkHeroMedia(page, screenshots, runId, async (p, m) => {
              await updateCheckProgress("hero_media", p, m)
              await new Promise((resolve) => setTimeout(resolve, 1500))
            }, themeType).catch((e) => {
              logger.error("Hero media check failed:", e)
              return lapse("hero_media")(e)
            }),
          )
        }
      }

      if (enabledChecks.includes("visual_regression")) {
        // broken_links retired — dead_links (optimizedLinksCheck) supersets it
        // (all assets + cross-page dedup) and is the one TED actually enqueues.
        scheduleOnSharedPage("external_links", () =>
          checkExternalLinks(page, screenshots).catch((e) => {
            logger.error("External links check failed:", e)
            return lapse("external_links")(e)
          }),
        )
        scheduleOnSharedPage("image_compliance", () =>
          checkImageCompliance(page, screenshots).catch((e) => {
            logger.error("Image compliance check failed:", e)
            return lapse("image_compliance")(e)
          }),
        )
      }

      if (enabledChecks.includes("accessibility")) {
        scheduleOnSharedPage("meta_tags", () =>
          checkMeta(page, screenshots).catch((e) => {
            logger.error("Meta check failed:", e)
            return lapse("meta_tags")(e)
          }),
        )
        scheduleOnSharedPage("spelling", () =>
          checkSpelling(page, screenshots).catch((e) => {
            logger.error("Spelling check failed:", e)
            return lapse("spelling")(e)
          }),
        )
        if (hasForms) {
          scheduleOnSharedPage("forms", () =>
            checkForms(page, screenshots, runId).catch((e) => {
              logger.error("Forms check failed:", e)
              return lapse("forms")(e)
            }),
          )
        }
      }

      if (enabledChecks.includes("console_errors")) {
        scheduleOnSharedPage("console_errors", () =>
          checkConsoleErrors(page, screenshots, consoleErrors, criticalErrors).catch((e) => {
            logger.error("Console errors check failed:", e)
            return lapse("console_errors")(e)
          }),
        )
      }

      if (enabledChecks.includes("dead_links")) {
        schedule("dead_links", () =>
          (async () => {
            try {
              return await checkOptimizedLinks(
                page,
                {
                  id: pageId,
                  run_id: runId,
                  site_url: run.site_url,
                  url: pageUrl,
                  isRetry: !!job.data.overrideChecks,
                },
                undefined,
                async (p, m) => {
                  await updateCheckProgress("dead_links", p, m)
                },
              )
            } catch (e) {
              logger.error("Dead links check failed:", e)
              return lapse("dead_links")(e)
            }
          })(),
        )
      }

      // contact_form reaches into sharedBrowser.contexts()[0].pages()[0] — the
      // live crawled page — and fills and submits the form on it. That is the
      // most invasive shared-page mutation in the suite, so it runs on the
      // serial lane where nothing else can observe the page mid-submission.
      if (enabledChecks.includes("contact_form")) {
        scheduleOnSharedPage("contact_form", () =>
          (async () => {
            try {
              return await checkGrowth99ContactForm(
                pageUrl,
                runId,
                pageId,
                browser,
                async (p, m) => {
                  await updateCheckProgress("contact_form", p, m)
                },
                // Post-release scans the LIVE site: submit a real (clearly
                // test-labelled) lead and gate pass/fail on the full
                // fill → submit → thank-you flow, scoped to the contact page.
                run.run_type === "post_release",
                // Homepage gets the run's single test submission; other pages
                // are fallbacks only (max 3 submits per run).
                { siteUrl: run.site_url },
              )
            } catch (e) {
              logger.error("Contact form check failed:", e)
              return lapse("contact_form")(e)
            }
          })(),
        )
      }

      if (enabledChecks.includes("learn_more_buttons")) {
        schedule("learn_more_buttons", () =>
          (async () => {
            try {
              return await checkLearnMoreButtons(
                pageUrl,
                runId,
                pageId,
                async (p, m) => {
                  await updateCheckProgress("learn_more_buttons", p, m)
                },
              )
            } catch (e) {
              logger.error(e, "Learn More Buttons check failed:")
              return lapse("learn_more_buttons")(e)
            }
          })(),
        )
      }

      if (enabledChecks.includes("false_breakpoint")) {
        schedule("false_breakpoint", () =>
          checkFalseBreakpoints(pageUrl, runId, browser, async (p, m) => {
            await updateCheckProgress("false_breakpoint", p, m)
          }).catch((e) => {
            logger.error("False breakpoint check failed:", e)
            return lapse("false_breakpoint")(e)
          }),
        )
      }

      if (enabledChecks.includes("functionality_check")) {
        schedule("functionality_check", () =>
          checkFunctionality(pageUrl, runId, browser, async (p, m) => {
            await updateCheckProgress("functionality_check", p, m)
          }).catch((e) => {
            logger.error("Functionality check failed:", e)
            return lapse("functionality_check")(e)
          }),
        )
      }

      // Dummy / placeholder content — all-pages, shared-page check. Its own
      // gate (not the accessibility composite) so full scan and post-release
      // can run it on every page.
      if (enabledChecks.includes("dummy_content")) {
        scheduleOnSharedPage("dummy_content", () =>
          checkDummyContent(page, screenshots).catch((e) => {
            logger.error("Dummy content check failed:", e)
            return lapse("dummy_content")(e)
          }),
        )
      }

      // Spelling / Grammar / Accessibility — all-pages, shared-page checks.
      if (enabledChecks.includes("spelling")) {
        scheduleOnSharedPage("spelling", () =>
          checkSpelling(page, screenshots).catch((e) => {
            logger.error("Spelling check failed:", e)
            return lapse("spelling")(e)
          }),
        )
      }
      if (enabledChecks.includes("grammar")) {
        scheduleOnSharedPage("grammar", () =>
          checkGrammar(page, screenshots).catch((e) => {
            logger.error("Grammar check failed:", e)
            return lapse("grammar")(e)
          }),
        )
      }
      // URL slug ↔ tab title must describe the same page. Every page except the
      // homepage (its slug is empty). Only the title read touches the shared
      // page; the occasional AI tie-break runs on the concurrent lane so it
      // never holds up the serial shared-page checks.
      if (enabledChecks.includes("url_matching")) {
        const strip = (u: string) =>
          (u || "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "").toLowerCase()
        if (strip(pageUrl) !== strip(run.site_url)) {
          schedule("url_matching", () =>
            (async () => {
              try {
                const meta = await sharedPageLane(() =>
                  page.evaluate(() => ({
                    title: document.title || "",
                    siteName:
                      (document.querySelector('meta[property="og:site_name"]') as HTMLMetaElement)
                        ?.content || "",
                  })),
                )
                return await checkUrlTabMatching(pageUrl, meta.title, [
                  meta.siteName,
                  projectName,
                ])
              } catch (e) {
                logger.error("URL tab matching check failed:", e)
                return lapse("url_matching")(e)
              }
            })(),
          )
        }
      }

      // Accessibility = UserWay widget + HubSpot plan check. It is site-wide, so
      // run it ONCE per run (on the homepage only) with the client name for the
      // HubSpot lookup — not once per crawled page.
      if (enabledChecks.includes("accessibility_check")) {
        const strip = (u: string) =>
          (u || "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "").toLowerCase()
        if (strip(pageUrl) === strip(run.site_url)) {
          scheduleOnSharedPage("accessibility_check", () =>
            checkAccessibility(page, projectName, run.ted_client_id).catch((e) => {
              logger.error("Accessibility check failed:", e)
              return lapse("accessibility_check")(e)
            }),
          )
        }
      }

      // Accessibility for NON-Growth99 sites (full scan with no repo): real page
      // accessibility rules instead of the UserWay widget. Every page.
      if (enabledChecks.includes("accessibility_features")) {
        scheduleOnSharedPage("accessibility_features", () =>
          checkAccessibilityFeatures(page).catch((e) => {
            logger.error("Accessibility features check failed:", e)
            return lapse("accessibility_features")(e)
          }),
        )
      }

      if (enabledChecks.includes("image_quality")) {
        schedule("image_quality", () =>
          checkImageQuality(pageUrl, runId, browser, async (p, m) => {
            await updateCheckProgress("image_quality", p, m)
          }).catch((e) => {
            logger.error("Image quality check failed:", e)
            return lapse("image_quality")(e)
          }),
        )
      }

      // Image relevance — FULL SCAN ONLY, service pages only. The run_type guard
      // is deliberate: only FULL_SCAN_CHECKS lists this key, but a retry's
      // overrideChecks or a hand-built run must still never run it elsewhere.
      // Never on the homepage; the check itself decides which other pages are
      // service pages and stays silent on the rest.
      if (enabledChecks.includes("image_relevance") && run.run_type === "full_scan") {
        const strip = (u: string) =>
          (u || "").replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "").toLowerCase()
        if (strip(pageUrl) !== strip(run.site_url)) {
          schedule("image_relevance", () =>
            checkImageRelevance(
              pageUrl,
              runId,
              pageId,
              run.site_url,
              browser,
              async (p, m) => {
                await updateCheckProgress("image_relevance", p, m)
              },
              // Brand hint so "Botox | Nuvo Clinic" reads as "Botox".
              projectName ? [projectName] : [],
            ).catch((e) => {
              logger.error("Image relevance check failed:", e)
              return lapse("image_relevance")(e)
            }),
          )
        }
      }

      // Media crop — FULL SCAN ONLY, every page. Same run_type guard as
      // image_relevance: only FULL_SCAN_CHECKS lists it, but a retry's
      // overrideChecks must never run it elsewhere. Scan only, no fix.
      if (enabledChecks.includes("media_crop") && run.run_type === "full_scan") {
        schedule("media_crop", () =>
          checkMediaCrop(pageUrl, runId, pageId, browser, async (p, m) => {
            await updateCheckProgress("media_crop", p, m)
          }).catch((e) => {
            logger.error("Media crop check failed:", e)
            return lapse("media_crop")(e)
          }),
        )
      }

      if (run?.is_woocommerce && enabledChecks.includes("woocommerce")) {
        schedule("woocommerce", () =>
          (async () => {
            // newPage() and close() are inside the try/catch: both can throw
            // (a dead context, a page that never settles), and an escaping
            // rejection here would take down the whole page's result set
            // rather than being recorded as this one check's lapse.
            let wooPage: Awaited<ReturnType<typeof context.newPage>> | null = null
            try {
              wooPage = await context.newPage()
              return await checkWooCommerce(wooPage, run.site_url, run)
            } catch (e) {
              logger.error("WooCommerce check failed:", e)
              return lapse("woocommerce")(e)
            } finally {
              await wooPage?.close().catch(() => {})
            }
          })(),
        )
      }

      const normalizeUrl = (u: string) =>
        u
          .replace(/^https?:\/\//, "")
          .replace(/^www\./, "")
          .replace(/\/$/, "")
          .toLowerCase()
      const isHomepage = normalizeUrl(pageUrl) === normalizeUrl(run.site_url)

      // --- HOMEPAGE-ONLY CHECKS ---
      if (isHomepage) {
        if (enabledChecks.includes("privacy_policy")) {
          schedule("privacy_policy", () =>
            checkPrivacyPolicy(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("privacy_policy", p, m)
              },
            ).catch((e) => {
              logger.error("Privacy policy check failed:", e)
              return lapse("privacy_policy")(e)
            }),
          )
        }
        if (enabledChecks.includes("footer_logo")) {
          schedule("footer_logo", () =>
            checkFooterLogo(pageUrl, runId, pageId, browser, async (p, m) => {
              await updateCheckProgress("footer_logo", p, m)
            }).catch((e) => {
              logger.error("Footer logo check failed:", e)
              return lapse("footer_logo")(e)
            }),
          )
        }

        if (enabledChecks.includes("hamburger_menu")) {
          schedule("hamburger_menu", () =>
            checkHamburgerMenu(
              pageUrl,
              runId,
              browser,
              async (p, m) => {
                await updateCheckProgress("hamburger_menu", p, m)
              },
              themeType,
            ).catch((e) => {
              logger.error("Hamburger menu check failed:", e)
              return lapse("hamburger_menu")(e)
            }),
          )
        }

        if (enabledChecks.includes("blog_verification")) {
          schedule("blog_verification", () =>
            checkBlogVerification(
              pageUrl,
              runId,
              run.live_site_url,
              run.project_id,
              async (p, m) => {
                await updateCheckProgress("blog_verification", p, m)
              },
              run.ted_client_id,
            ).catch((e) => {
              logger.error("Blog verification check failed:", e)
              return lapse("blog_verification")(e)
            }),
          )
        }

        // video_recording is NOT a per-page check. It is a post-verification
        // barrier (video_recording_check) that runs after every other check
        // passes — see apps/worker/src/jobs/videoRecordingJob.ts.

        // single_script is dispatched at the end of this block, not here — the
        // `&& false` copy that used to sit at this spot was unreachable.

        if (enabledChecks.includes("top_bar_sticky")) {
          schedule("top_bar_sticky", () =>
            checkTopBarAndStickyHeader(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("top_bar_sticky", p, m)
              },
              themeType,
            ).catch((e) => {
              logger.error("Top bar & sticky header check failed:", e)
              return lapse("top_bar_sticky")(e)
            }),
          )
        }
        if (enabledChecks.includes("favicon")) {
          schedule("favicon", () =>
            checkFavicon(pageUrl, runId, pageId, browser, async (p, m) => {
              await updateCheckProgress("favicon", p, m)
            }).catch((e) => {
              logger.error("Favicon check failed:", e)
              return lapse("favicon")(e)
            }),
          )
        }

        if (enabledChecks.includes("chatbot_consultation")) {
          scheduleOnSharedPage("chatbot_consultation", () =>
            checkChatbotAndConsultation(page, runId, {
              projectId: run.project_id,
              projectName,
              siteUrl: run.site_url,
            }).catch((e) => {
              logger.error("Chatbot consultation check failed:", e)
              return lapse("chatbot_consultation")(e)
            }),
          )
        }

        if (enabledChecks.includes("logo_chatbot")) {
          schedule("logo_chatbot", () =>
            checkLogoOnChatbot(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("logo_chatbot", p, m)
              },
              run.project_id,
            ).catch((e) => {
              logger.error("Logo on chatbot check failed:", e)
              return lapse("logo_chatbot")(e)
            }),
          )
        }

        if (enabledChecks.includes("text_share")) {
          scheduleOnSharedPage("text_share", () =>
            checkTextShareMetadata(page, projectName).catch((e) => {
              logger.error("Text share metadata check failed:", e)
              return lapse("text_share")(e)
            }),
          )
        }

        if (enabledChecks.includes("callnow_links")) {
          schedule("callnow_links", () =>
            checkCallnowLinks(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("callnow_links", p, m)
              },
            ).catch((e) => {
              logger.error("Callnow & Links check failed:", e)
              return lapse("callnow_links")(e)
            }),
          )
        }

        if (enabledChecks.includes("url_tab_compare") && run.live_site_url) {
          schedule("url_tab_compare", () =>
            checkUrlTabComparison(
              pageUrl,
              run.live_site_url,
              runId,
              pageId,
              devUrls,
              async (p, m) => {
                await updateCheckProgress("url_tab_compare", p, m)
              },
            ).catch((e) => {
              logger.error("URL Tab Comparison check failed:", e)
              return lapse("url_tab_compare")(e)
            }),
          )
        }

        if (enabledChecks.includes("verify_plugin_updates")) {
          schedule("verify_plugin_updates", () =>
            checkPluginUpdatesCredentialFree(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("verify_plugin_updates", p, m)
              },
            ).catch((e) => {
              logger.error("Plugin updates check failed:", e)
              return lapse("verify_plugin_updates")(e)
            }),
          )
        }

        if (enabledChecks.includes("plugin_number")) {
          schedule("plugin_number", () =>
            checkPluginCount(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("plugin_number", p, m)
              },
            ).catch((e) => {
              logger.error("Plugin count check failed:", e)
              return lapse("plugin_number")(e)
            }),
          )
        }

        if (enabledChecks.includes("live_site_link")) {
          schedule("live_site_link", () =>
            checkLiveSiteLink(
              {
                notesUrl: run.live_site_url,
                releasedUrl: run.released_site_url,
                fallbackUrl: pageUrl,
              },
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("live_site_link", p, m)
              },
            ).catch((e) => {
              logger.error("Live site link check failed:", e)
              return lapse("live_site_link")(e)
            }),
          )
        }

        if (enabledChecks.includes("page_speed")) {
          schedule("page_speed", () =>
            checkPageSpeed(pageUrl, runId, pageId, async (p, m) => {
              await updateCheckProgress("page_speed", p, m)
            }).catch((e) => {
              logger.error("Page speed check failed:", e)
              return lapse("page_speed")(e)
            }),
          )
        }

        if (enabledChecks.includes("backend_check")) {
          schedule("backend_check", () =>
            checkBackend(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("backend_check", p, m)
              },
              run.project_id,
              run.ted_client_id,
            ).catch((e) => {
              logger.error("Backend check failed:", e)
              return lapse("backend_check")(e)
            }),
          )
        }

        if (enabledChecks.includes("review_reputation_check")) {
          schedule("review_reputation_check", () =>
            checkReviewReputation(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("review_reputation_check", p, m)
              },
            ).catch((e) => {
              logger.error("Review & reputation check failed:", e)
              return lapse("review_reputation_check")(e)
            }),
          )
        }

        if (enabledChecks.includes("gbp_check")) {
          schedule("gbp_check", () =>
            checkGbp(
              run.project_id,
              run.live_site_url || run.site_url,
              async (p, m) => {
                await updateCheckProgress("gbp_check", p, m)
              },
              run.ted_client_id,
            ).catch((e) => {
              logger.error("GBP check failed:", e)
              return lapse("gbp_check")(e)
            }),
          )
        }

        if (enabledChecks.includes("social_share_heading")) {
          schedule("social_share_heading", () =>
            checkSocialShareHeading(
              pageUrl,
              runId,
              pageId,
              browser,
              async (p, m) => {
                await updateCheckProgress("social_share_heading", p, m)
              },
            ).catch((e) => {
              logger.error("Social share heading check failed:", e)
              return lapse("social_share_heading")(e)
            }),
          )
        }

        if (enabledChecks.includes("single_script")) {
          schedule("single_script", () =>
            checkSingleScript(pageUrl, runId, pageId, browser, async (p, m) => {
              await updateCheckProgress("single_script", p, m)
            }).catch((e) => {
              logger.error("Single script check failed:", e)
              return lapse("single_script")(e)
            }),
          )
        }

        if (enabledChecks.includes("gsr_check")) {
          schedule("gsr_check", () =>
            checkGsr(
              page,
              { url: run.live_site_url || pageUrl },
              async (p, m) => {
                await updateCheckProgress("gsr_check", p, m)
              },
            )
              .then((res) => {
                updateCheckProgress("gsr_check", 100, "Done").catch(() => {})
                return res
              })
              .catch((err) => {
                logger.error("GSR check failed:", err)
                updateCheckProgress(
                  "gsr_check",
                  100,
                  `Failed: ${err.message}`,
                ).catch(() => {})
                return lapse("gsr_check")(err)
              }),
          )
        }
      }

      // --- ALL-PAGES CHECKS ---

      // Attach a .then to stream findings into DB the instant each individual check finishes

      // Each check's findings are written as soon as that check resolves. The
      // whole body is guarded: one check's insert (or a check that rejected
      // outright rather than returning a lapse) must not reject Promise.all
      // below and fail the entire page, discarding every other check's work.
      const streamingPromises = checkPromises.map((p) =>
        p
          .then(async (results) => {
            // A check that settles after the page timed out belongs to a dead
            // attempt; the retry writes its own findings.
            if (timedOut) return
            if (results && results.length > 0) {
              const findingsToInsert = (await evidence(results)).map((f) => ({
                ...f,
                page_id: pageId,
                run_id: runId,
              }))

              const isGsrCheck =
                findingsToInsert[0]?.check_factor === "gsr_check"
              if (isGsrCheck) {
                await supabase
                  .from("findings")
                  .delete()
                  .eq("run_id", runId)
                  .eq("page_id", pageId)
                  .eq("check_factor", "gsr_check")
              }

              const { error: insertError } = await supabase
                .from("findings")
                .insert(findingsToInsert)
              if (insertError) {
                logger.error(
                  { pageId, error: insertError.message },
                  "Failed to stream insert finding",
                )
              }
            }
          })
          .catch((e: any) => {
            logger.error(
              { pageId, error: e?.message },
              "Check or its finding insert threw; other checks continue",
            )
          }),
      )

      // Wait for all streamed checks to finish, or the page timer — a check
      // stuck outside the browser (closing it frees the rest) must not hang us.
      await Promise.race([Promise.all(streamingPromises), deadline])

      // Insert responsive findings immediately since they resolve synchronously
      if (responsiveFindings && responsiveFindings.length > 0) {
        const responsiveToInsert = responsiveFindings.map((f) => ({
          ...f,
          page_id: pageId,
          run_id: runId,
        }))
        await supabase.from("findings").insert(responsiveToInsert)
      }

      // Add AI Check jobs decoupled to perform asynchronously
      // const pageText = await page
      //   .evaluate(() => document.body.innerText)
      //   .catch(() => "")

      // qaQueue
      //   .add("run_ai_checks", {
      //     runId,
      //     pageId,
      //     pageUrl,
      //     pageText,
      //     enabled_checks: run?.enabled_checks || [],
      //   })
      //   .catch((e) => logger.error("Failed to queue run_ai_checks:", e))

      // Step 5: Update page status to 'done'
      if (!job.data.overrideChecks) {
        await supabase
          .from("pages")
          .update({
            status: "done",
            progress: 100,
            current_step: "All checks complete",
          })
          .eq("id", pageId)
        // Raw-events line for TED's run log: which page just finished.
        await logRunEvent({
          runId,
          kind: "page.done",
          status: "info",
          message: `Page checked: ${pageUrl}`,
          detail: { pageId, url: pageUrl },
        })
      } else {
        // If it's an override, we only mark the specific check as done in check_progress
        const checkKey = job.data.overrideChecks[0]
        if (checkKey) {
          const { data: pageData } = await supabase
            .from("pages")
            .select("check_progress")
            .eq("id", pageId)
            .single()
          if (pageData) {
            const updatedCheckProgress = {
              ...(pageData.check_progress || {}),
              [checkKey]: {
                progress: 100,
                status: "done",
                step: "Check complete",
              },
            }
            await supabase
              .from("pages")
              .update({ check_progress: updatedCheckProgress })
              .eq("id", pageId)
          }
        }
      }
    } finally {
      clearTimeout(pageTimer)
      if (browser) {
        await browser
          .close()
          .catch((e: any) =>
            logger.error({ err: e }, "Failed to close browser"),
          )
      }
    }
  } catch (error: any) {
    // Once the timer fired, whatever surfaced (often "Target closed" from the
    // browser we shut) is the timeout — report it as such so the caller retries.
    if (timedOut && !(error instanceof PageTimeoutError)) {
      error = new PageTimeoutError(PAGE_TIMEOUT_MS)
    }
    logger.error(
      { runId, pageUrl, error: error.message },
      "Error during page crawl",
    )

    if (browserMissing) {
      // Put the page back to pending so a healthy worker scans it from scratch.
      if (pageId && !job.data.overrideChecks)
        await supabase
          .from("pages")
          .update({ status: "pending", progress: 0, current_step: "Waiting for a worker with a browser" })
          .eq("id", pageId)
      throw error
    }

    if (pageId) {
      const errorMessage = error.message.split("\n")[0] || "Unknown error"
      if (!job.data.overrideChecks) {
        await supabase
          .from("pages")
          .update({
            status: "failed",
            current_step: `Error: ${errorMessage}`,
          })
          .eq("id", pageId)
      } else {
        const checkKey = job.data.overrideChecks[0]
        if (checkKey) {
          const { data: pageData } = await supabase
            .from("pages")
            .select("check_progress")
            .eq("id", pageId)
            .single()
          if (pageData) {
            const updatedCheckProgress = {
              ...(pageData.check_progress || {}),
              [checkKey]: {
                progress: 0,
                status: "failed",
                step: `Error: ${errorMessage}`,
              },
            }
            await supabase
              .from("pages")
              .update({ check_progress: updatedCheckProgress })
              .eq("id", pageId)
          }
        }
      }
    }

    throw error
  } finally {
    if (!job.data.overrideChecks && !retryPending() && !browserMissing) {
      // Step 6 & 7: Atomically increment pages_processed and check for run completion
      const { data: isComplete, error: rpcError } = await supabase.rpc(
        "increment_and_check_completion",
        { run_id_param: runId },
      )

      if (rpcError) {
        logger.warn(
          { runId, error: rpcError.message },
          "RPC increment_and_check_completion failed, falling back",
        )

        // Fallback: use old increment RPC
        await supabase.rpc("increment_pages_processed", { run_id_param: runId })

        // Fallback: check completion separately
        const { data: runCheck } = await supabase
          .from("qa_runs")
          .select("pages_processed, pages_total, status")
          .eq("id", runId)
          .single()

        if (
          runCheck &&
          runCheck.status === "running" &&
          runCheck.pages_total > 0 &&
          runCheck.pages_processed >= runCheck.pages_total
        ) {
          await supabase
            .from("qa_runs")
            .update({
              status: "completed",
              completed_at: new Date().toISOString(),
            })
            .eq("id", runId)

          logger.info({ runId }, "Run marked as completed (fallback)")

          // Pages done. Finalize now unless an API check is still running —
          // then that check finalizes when it finishes (see reportGate).
          if ((await releaseReportGate(runId, PAGES_PART)) !== "wait") {
            await finalizeRun(runId)
          }
        }
      } else if (isComplete) {
        logger.info({ runId }, "Run marked as completed")

        // Pages done. Finalize now unless an API check is still running —
        // then that check finalizes when it finishes (see reportGate).
        if ((await releaseReportGate(runId, PAGES_PART)) !== "wait") {
          await finalizeRun(runId)
        }
      }

      // Step 8: Broadcast progress update
      const finalChannel = supabase.channel(`run:${runId}`)
      await finalChannel.send({
        type: "broadcast",
        event: "progress",
        payload: {
          pageUrl,
          status: "done",
          pageId,
        },
      })

      const spinnerChannel = supabase.channel(`spinner-clear-${runId}`)
      await spinnerChannel.send({
        type: "broadcast",
        event: "progress",
        payload: { pageId, status: "done" },
      })
    }

    logger.info({ pageId, runId }, "Page crawl lifecycle finished")
  }
}

/**
 * Run-level wrap-up once EVERY part of the run is done (all pages + any
 * standalone API checks): cross-browser check, result snapshot, timings,
 * screenshot precompute, then the TED report. Called exactly once
 * per run — by the last page, or by the last API check (see reportGate).
 */
export async function finalizeRun(runId: string): Promise<void> {
  const { data: run } = await supabase
    .from("qa_runs")
    .select("site_url, run_type, ted_task_id")
    .eq("id", runId)
    .single()
  if (!run) return

  // Run-level QA-gap checks (cross-page consistency). Before the TED report
  // so their findings are in it. Best-effort: a failure writes lapse rows.
  const gapStart = Date.now()
  await runGapSiteChecks(runId).catch((e) =>
    logger.error({ runId, error: e?.message }, "QA-gap site checks failed"),
  )
  recordTiming(runId, "qa_gaps_site", run.site_url, Date.now() - gapStart)

  // Run-level cross-browser visual check (no-op unless enabled). Runs
  // before the TED report so its findings are included in the summary.
  const cbStart = Date.now()
  await runCrossBrowserCheck(runId).catch((e) =>
    logger.error("Cross-browser check failed:", e),
  )
  recordTiming(runId, "cross_browser", run.site_url, Date.now() - cbStart)

  // Persist the per-check result snapshot (pass/fail + duration) for the
  // TED Site Audit history — MUST run before saveTimingReport clears the
  // in-memory timings. Best-effort.
  await persistScanCheckResults(runId)

  // Analytics only: log + persist per-check timings. Never posted to TED.
  await saveTimingReport(runId)

  // Prepare inlined screenshots now (scan time), so the report is just string
  // assembly, not network I/O on the critical path. Best-effort.
  await precomputeFindingMedia(runId).catch((e) =>
    logger.error("Screenshot precompute failed:", e),
  )

  // Store the full report for TED's Site Audit page — every run, with or
  // without a TED task. Best-effort.
  await persistRunReport(runId, "scan")

  // Post the final QA report back to TED (idempotent — see tedSync).
  if (run.ted_task_id) {
    const report = await postFinalReportToTED(runId, run.ted_task_id).catch(
      (e) => {
        logger.error("TED Sync failed:", e)
        return null
      },
    )
    await logRunEvent({
      runId,
      tedTaskId: run.ted_task_id,
      kind: report ? "report.posted" : "report.failed",
      status: report ? "ok" : "failed",
      message: report
        ? `Results posted to TED (${report.issueCount} issue${report.issueCount === 1 ? "" : "s"})`
        : "Could not post the results to TED",
      detail: report ? { issues: report.issueCount, hasIssues: report.hasIssues } : {},
    })
    // SCAN-ONLY: the scan report is the final word. Close out the TED tasks.
    // (Was: maybeTriggerAiFix — queued the AI fix when there were issues.)
    await finishRunAfterReport(runId, run.ted_task_id, report)
  }

  // Full scans have no task dependency: one triggered without a
  // ted_task_id never enters the block above, so finishRunAfterReport — the
  // ONLY place a full_scan releases the global run slot — is never reached
  // and the slot leaks until the staleness steal, blocking the next scan.
  // Release it here too. Idempotent: a no-op if it was already freed
  // (ted_task_id path) or is held by another run.
  if (run.run_type === "full_scan") {
    await releaseRunSlot(runId).catch(() => {})
  }
}

/**
 * The run-end QA-gap checks: compare every page's collected facts (factsStore)
 * and write the findings against the homepage row. Releases the facts.
 */
async function runGapSiteChecks(runId: string): Promise<void> {
  sweepFacts()
  try {
    const { data: run } = await supabase
      .from("qa_runs")
      .select("id, site_url, live_site_url, run_type, enabled_checks")
      .eq("id", runId)
      .single()
    const enabled = new Set<string>(run?.enabled_checks || [])
    if (!run || !GAP_RUN_KEYS.some((k) => enabled.has(k))) return
    const { data: pages } = await supabase.from("pages").select("id, url").eq("run_id", runId)
    const list = pages || []
    if (list.length === 0) return
    const home = list.find((p: any) => sameSiteUrl(p.url) === sameSiteUrl(run.site_url)) || list[0]
    let findings: any[]
    try {
      findings = await runSiteConsistencyChecks(run as any, enabled, list.map((p: any) => p.url))
    } catch (e: any) {
      findings = GAP_RUN_KEYS.filter((k) => enabled.has(k)).flatMap((k) => lapse(k)(e))
    }
    if (findings.length) {
      const rows = findings.map((f) => ({ ...f, page_id: home.id, run_id: runId }))
      const { error } = await supabase.from("findings").insert(rows)
      if (error) logger.error({ runId, error: error.message }, "QA-gap site checks: insert failed")
    }
  } finally {
    releaseFacts(runId)
    releaseVisionBudget(runId)
    releaseSafariDiffBudget(runId)
  }
}

/**
 * Build the "AI hit a 429" note for the full-scan TED comment, or "" if no AI
 * check lapsed on a rate limit this run. Reads the persisted lapse findings so
 * it catches BOTH the text chain (grammar) and vision 429s, regardless of the
 * in-memory circuit-breaker state. Returns which checks were affected so the
 * client knows exactly what "could not complete" for an AI-quota reason.
 */
async function buildAi429Note(runId: string): Promise<string> {
  try {
    const { data: hits } = await supabase
      .from("findings")
      .select("check_factor,description")
      .eq("run_id", runId)
      .ilike("description", "%429%")
    const affected = new Set<string>()
    for (const f of hits || []) {
      const d = String((f as any).description || "")
      // Require 429 in an AI-quota context so a literal "429" in page copy (a
      // price, a phone fragment) never trips this.
      if (
        /\b429\b/.test(d) &&
        /(quota|resource_exhausted|circuit open|rate.?limit|ai (error|unavailable))/i.test(d)
      )
        affected.add(String((f as any).check_factor || "").trim() || "an AI check")
    }
    if (affected.size === 0) return ""
    const list = [...affected].join(", ")
    return (
      `<p>⚠️ <strong>AI rate limit (HTTP 429):</strong> the AI model hit its quota during this scan, ` +
      `so the following AI-backed check(s) could not be fully verified: <code>${list}</code>. ` +
      `Re-run once the quota resets, or configure a higher-tier AI key.</p>`
    )
  } catch {
    return ""
  }
}

/**
 * Close out a run after its TED report is posted. QACC is scan-only: the scan
 * report is the final word, so there is no fix pass to hand off to.
 * - report === null  → the report didn't post (duplicate path / error): do nothing.
 * - full_scan        → post "scan complete", free the run slot, change no TED status.
 * - everything else  → close out the TED tasks (issues found or not).
 * (Was maybeTriggerAiFix, which queued the ai_fix_run job when there were issues.)
 */
async function finishRunAfterReport(
  runId: string,
  tedTaskId: string,
  report: { hasIssues: boolean; issueCount: number } | null,
): Promise<void> {
  if (!report) return

  // Full scan: the scan report has ALREADY been posted, so the scan is done
  // here — do NOT change any TED status (a full scan is ad-hoc). Free the
  // global run slot here, since we skip markAllTedTasksCompleted which
  // normally releases it.
  const { data: fsRun } = await supabase
    .from("qa_runs")
    .select("run_type")
    .eq("id", runId)
    .single()
  if (fsRun?.run_type === "full_scan") {
    await releaseRunSlot(runId).catch(() => {})
    // If any AI-backed check lapsed because the model hit a 429 (quota / rate
    // limit), say so explicitly. Otherwise those checks render as a bare "could
    // not complete" with no hint it was an AI quota problem. Read from the
    // persisted lapse findings (authoritative) — the in-memory circuit breaker
    // is already cleared by the releaseRunSlot above and never tracked vision
    // 429s anyway.
    const ai429Note = await buildAi429Note(runId)
    await postTedComment(
      tedTaskId,
      // SCAN-ONLY: was `... Review the results above. To apply automated (GitOps) fixes, use <em>Send to Fix</em>.`
      `<p>✅ <strong>Full scan complete.</strong> Review the results above.</p>${ai429Note}`,
      `ext:qacc-fullscan-scandone-${runId}`,
      { runId },
    ).catch(() => {})
    logger.info({ runId }, "full_scan: scan report posted.")
    return
  }

  // SCAN-ONLY: fix feature disabled — QACC only scans and reports findings.
  // The scan report is final, so the run always ends here: close out the TED
  // tasks so the flow can advance (and the video barrier can run).
  await markAllTedTasksCompleted(runId, tedTaskId)

  // SCAN-ONLY: the old AI-fix hand-off, kept for later.
  // // If the AI-fix module is off, the run is finished here — close out the TED
  // // tasks so nothing is left "In Progress" and the flow can advance.
  // if (process.env.AI_FIX_MODULE_ENABLED !== "true") {
  //   await markAllTedTasksCompleted(runId, tedTaskId)
  //   return
  // }
  //
  // if (report.hasIssues) {
  //   // Real issues → hand off to the AI-fix pass. It posts the ONE combined
  //   // section-wise report (issue → fix → pass) and then calls
  //   // markAllTedTasksCompleted itself, so tasks close AFTER the fix.
  //   await postScanCompleteComment(tedTaskId, runId)
  //   // Break the ~5-min silence: post the DETECTION summary ("here's what we
  //   // found") to the main thread now, before the fix pass runs. This is a plain
  //   // comment — it carries no aiAssigned flag and does NOT complete the task;
  //   // the end-of-run fix summary still owns both of those (Task 2, unchanged).
  //   await postDetectionSummary(runId, tedTaskId)
  //   qaQueue
  //     .add("ai_fix_run", { runId, tedTaskId })
  //     .catch((e) => logger.error("Failed to queue ai_fix_run:", e))
  // } else {
  //   // Everything passed — postFinalReportToTED already posted the section-wise
  //   // report (each check named + how it passed), so there's nothing to add here.
  //   // No fix pass runs; just close out the TED tasks.
  //   await markAllTedTasksCompleted(runId, tedTaskId)
  // }
}
