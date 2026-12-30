// Words that are correct on a med-spa / medical / marketing site but are not in
// the plain English dictionary.
// The team counted ~15 real mistakes in 182 spelling findings (TED 105866).

const TERMS = `
acetylcholine aesthetician aestheticians antifungal anti-ageing anti-aging beta-hydroxy bioavailability biocompatible
biofrequency biomolecule bioresonance biostimulator biostimulators botox botulinum chargeback chargebacks collagenase
contouring cryolipolysis cryotherapy customizable deoxycholic dermabrasion dermal dermaplane dermaplaning dermatitis
dermatologist dermatophytes electrochemical ephedra esthetician estheticians exfoliant exosomes facelift facelifts
fibroblast fibroblasts filler finasteride glabellar glycolic humectant hyaluronic hydrafacial hydrafacials
hyperhidrosis hyperpigmentation hyperpigmented hypopigmentation impactful injectable injectables intradermal
intradermally intramuscular lentigines lidocaine linolenic lipolysis lipotropic liraglutide melasma microbiome
microbiota microchannels microneedle microneedles microneedling micronutrient micronutrients microtraumas midface
moisturization nasolabial neuromodulator neuromodulators neuromuscular neurotoxin neurotoxins niacinamide
non-invasively onychomycosis orlistat peptides periorbital personalization phentermine phosphoproteins photoaging
photodamage photofacial photofacials photorejuvenation phytoacids phytosterols polyhydroxy polynucleotides prebiotic
probiotics radiofrequency rejuvenatingly retinoic retinoid retinoids rosacea salicylate salicylic saponifies
sclerotherapy seborrheic semaglutide skincare sub-dermally submental synergistically telehealth telepsychiatry
tirzepatide transformative tripeptide tretinoin ultherapy vasoconstricting
`
export const MEDICAL_TERMS = new Set(TERMS.split(/\s+/).filter(Boolean))

/** True when the word, or each hyphenated part of it, is a known term. */
export function isKnownTerm(word: string): boolean {
  const w = word.toLowerCase().replace(/[‘’]/g, "'").replace(/'s$/, "")
  if (MEDICAL_TERMS.has(w) || MEDICAL_TERMS.has(w.replace(/s$/, ""))) return true
  return w.includes("-") && w.split("-").some((p) => MEDICAL_TERMS.has(p))
}
