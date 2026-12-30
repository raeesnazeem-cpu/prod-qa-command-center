import { chooseSite, looksEmptySite, EMPTY_BETA_REASON } from "../preReleaseSite"

const notEmpty = async () => false
const beta = "https://x.gogroth.com"
const live = "https://x.com"

describe("pre-release site choice", () => {
  it("scans the beta before launch, even when a Website URL exists", async () => {
    expect((await chooseSite({ launched: false, liveUrl: live, betaUrl: beta, isEmpty: notEmpty })).url).toBe(beta)
  })
  it("scans the live site once launched", async () => {
    expect((await chooseSite({ launched: true, liveUrl: live, betaUrl: beta, isEmpty: notEmpty })).url).toBe(live)
  })
  it("follows the person's choice over the launch status", async () => {
    expect((await chooseSite({ launched: false, asked: "live", liveUrl: live, betaUrl: beta, isEmpty: notEmpty })).url).toBe(live)
    expect((await chooseSite({ launched: true, asked: "beta", liveUrl: live, betaUrl: beta, isEmpty: notEmpty })).url).toBe(beta)
    expect((await chooseSite({ launched: false, asked: "live", liveUrl: null, betaUrl: beta, isEmpty: notEmpty })).url).toBeNull()
  })
  it("scans nothing on an empty beta and says why", async () => {
    const c = await chooseSite({ launched: false, liveUrl: live, betaUrl: beta, isEmpty: async () => true })
    expect(c).toMatchObject({ url: null, reason: EMPTY_BETA_REASON })
  })
  it("treats a bare WordPress or 404 as empty, but not a blocked or real page", () => {
    expect(looksEmptySite(200, "<head><title>x.gogroth.com</title></head><body><script>var a=1</script></body>")).toBe(true)
    expect(looksEmptySite(404, "")).toBe(true)
    expect(looksEmptySite(403, "")).toBe(false)
    expect(looksEmptySite(200, `<body><p>${"Real page copy. ".repeat(40)}</p></body>`)).toBe(false)
  })
})
