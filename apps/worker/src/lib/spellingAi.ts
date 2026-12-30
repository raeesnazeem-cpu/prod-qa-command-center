// AI second opinion on the words the dictionary could not place.
import { completeText } from "./aiFallback"

/**
 * Ask the AI which of these words are real mistakes. Returns the lower-cased
 * mistakes, or null when the AI is unavailable or unreadable: the caller then
 * keeps every word, so an outage never hides a real error.
 */
export async function aiRealMistakes(
  words: { word: string; context: string }[],
): Promise<Set<string> | null> {
  if (words.length === 0) return new Set()
  try {
    const { text } = await completeText(
      "You proof-read med-spa and medical websites. Medical, cosmetic, drug, brand and SEO terms are correct words.",
      `Which of these words are real spelling mistakes (typos, or two words run together)? Judge each in its context.\n` +
        words.map((w) => `- ${w.word} :: ${w.context.slice(0, 120)}`).join("\n") +
        `\nReply with STRICT JSON only: {"mistakes":["word"]}`,
    )
    const parsed = JSON.parse(String(text || "").match(/\{[\s\S]*\}/)?.[0] || "null")
    if (!Array.isArray(parsed?.mistakes)) return null
    return new Set(parsed.mistakes.map((m: unknown) => String(m).toLowerCase()))
  } catch {
    return null
  }
}
