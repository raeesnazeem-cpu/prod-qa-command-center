import { isKnownTerm } from "../../lib/spellingTerms"

describe("spelling terms", () => {
  it.each(["hyaluronic", "rosacea-prone", "microneedling", "semaglutide", "anti-ageing", "hydrafacials", "fibroblast's"])(
    "accepts %s", (w) => expect(isKnownTerm(w)).toBe(true))
  it.each(["changesthis", "optionswe", "fordepends", "dedicatedare", "treatmentoptions", "ulra-tiny"])(
    "still flags %s", (w) => expect(isKnownTerm(w)).toBe(false))
})
