import { Page as PlaywrightPage } from 'playwright';
import { Finding } from '@qacc/shared';
import { looksBlocked } from '../lib/browserContext';
import { isKnownTerm } from '../lib/spellingTerms';
import { aiRealMistakes } from '../lib/spellingAi';

// Work caps so a giant page (endless feed, 50k-node product grid) can't stall
// the shared-page lane: elements inspected, and text collected.
const MAX_ELEMENTS = 15000;
const MAX_TEXT_CHARS = 200000;

// Building an nspell instance parses the entire English hunspell dictionary —
// tens of MB of work. It used to happen inside checkSpelling(), i.e. once per
// page, which made spelling by far the most expensive per-page check in a
// multi-page crawl. The dictionary is immutable and the allowlist is static, so
// one instance is built lazily and shared by every page in the process.
//
// Held as a promise so concurrent callers await the same build instead of
// racing to start their own.
let spellPromise: Promise<any> | null = null;

// Optimization: these are immutable lookup tables. They were previously
// re-allocated on every call — techAllowlist once per getSpeller() build and
// allowlistSet once per checkSpelling() page — even though their contents never
// change. Hoisting them to module scope builds each exactly once per process.
// Neither is mutated after construction (techAllowlist is only iterated to seed
// the speller; allowlistSet is only read via .has), so this is purely an
// alloc/GC win with no functional change.
const techAllowlist = ['WordPress', 'Elementor', 'plugin', 'monorepo', 'QACC', 'Vite'];

const allowlistSet = new Set([
  'wordpress', 'elementor', 'plugin', 'plugins', 'woocommerce', 'shopify',
  'backend', 'frontend', 'api', 'seo', 'js', 'css', 'html', 'react', 'vue',
  'angular', 'node', 'app', 'online', 'website', 'startup', 'web', 'login',
  'signup', 'dashboard', 'ecommerce', 'blog', 'vlog', 'cdn', 'ssl', 'http',
  'https', 'localhost', 'dev', 'prod', 'admin', 'ui', 'ux', 'qa', 'saas'
]);

function getSpeller(): Promise<any> {
  if (!spellPromise) {
    spellPromise = (async () => {
      // Use eval('import()') hack for ESM-only packages in CJS environment
      const nspellModule = await eval('import("nspell")');
      const dictionaryEnModule = await eval('import("dictionary-en")');

      const nspell = nspellModule.default;
      const dictionaryEn = dictionaryEnModule.default;

      const spell = nspell(dictionaryEn);

      // Tech-specific allowlist (hoisted to module scope; seeded once here)
      techAllowlist.forEach((word: string) => spell.add(word));

      return spell;
    })().catch((e) => {
      // A failed build must not poison every later page.
      spellPromise = null;
      throw e;
    });
  }
  return spellPromise;
}

export async function checkSpelling(page: PlaywrightPage, pageRecord: any): Promise<Finding[]> {
  const spell = await getSpeller();

  const collect = () => page.evaluate(({ maxEls, maxChars }) => {
    const texts: { text: string; extract: string }[] = [];
    const elements = Array.from(document.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, td, span, div')).slice(0, maxEls);
    let total = 0;

    const isHidden = (el: Element) => {
      const style = window.getComputedStyle(el);
      return style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0';
    };

    // Code samples, form fields and screen-reader-hidden duplicates are not copy.
    const isInsideSkippedNode = (el: Element) => {
      return el.closest('nav, footer, script, style, noscript, svg, code, pre, kbd, samp, textarea, [contenteditable="true"], [aria-hidden="true"]') !== null;
    };

    // Keep track to avoid duplicating text that has already been extracted
    const wordsSet = new Set<string>();

    for (const el of elements) {
      if (total >= maxChars) break;
      if (isInsideSkippedNode(el) || isHidden(el)) continue;

      let directText = '';
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE && child.textContent) {
          directText += child.textContent;
        }
      }

      const trimmedText = directText.trim();
      if (trimmedText && !wordsSet.has(trimmedText)) {
        wordsSet.add(trimmedText);
        total += trimmedText.length;
        texts.push({
          text: trimmedText,
          extract: trimmedText
        });
      }
    }
    return texts;
  }, { maxEls: MAX_ELEMENTS, maxChars: MAX_TEXT_CHARS });

  let rawTexts: { text: string; extract: string }[];
  try {
    rawTexts = await collect();
  } catch {
    // The page re-rendered mid-read (SPA hydration / client redirect): retry once.
    await page.waitForTimeout(1500).catch(() => {});
    rawTexts = await collect();
  }

  // A bot-challenge page is not the site; "no misspellings" there is no pass.
  const textLen = rawTexts.reduce((n, b) => n + b.text.length, 0);
  if (textLen < 3000 && (await looksBlocked(page))) {
    return [{
      check_factor: 'spelling',
      title: 'Spelling Check Failed',
      description: 'Could not complete: the site served a bot-protection page to the QACC browser, so its text could not be checked. Process aborted gracefully.',
      context_text: 'System Error: bot protection',
      screenshot_url: null,
      status: 'open',
      ai_generated: false
    } as Finding];
  }

  const findings: Finding[] = [];

  // Strip simple URLs out of block.text before tokenizing
  const urlRegex = /https?:\/\/[^\s]+|www\.[^\s]+/g;
  // A "word" is a run of letters that MAY be joined to more letters by an
  // apostrophe (straight or curly) or a hyphen. This keeps contractions
  // ("didn't"), possessives ("provider's") and hyphenated compounds
  // ("add-ons", "well-being") intact. The previous /[a-zA-Z]+/g split on those
  // punctuation marks, so "add-ons" became "add"+"ons" and "wasn't" became
  // "wasn"+"t" — the fragments ("ons", "wasn") then failed the dictionary and
  // produced nonsense "misspellings". See spelling false-positive incident.
  const wordRegex = /[A-Za-z]+(?:['‘’-][A-Za-z]+)*/g;

  // nspell's dictionary uses straight apostrophes; curly ones must be
  // normalized or "didn’t" won't match "didn't".
  const normalizeApos = (w: string) => w.replace(/[‘’]/g, "'");

  // A single hyphen part is acceptable if it's a real word, its singular is
  // (so "ons" in "add-ons" passes via "on"), it's too short to judge, or it's
  // allowlisted. Mirrors the token-level skip rules below.
  const isPartOk = (p: string): boolean => {
    const lower = p.toLowerCase();
    if (p.length < 3) return true;
    if (allowlistSet.has(lower)) return true;
    if (spell.correct(p)) return true;
    if (lower.endsWith("s") && spell.correct(p.slice(0, -1))) return true;
    return false;
  };

  // Whole-token correctness, tolerant of contractions, possessives and
  // hyphenated compounds the flat dictionary doesn't carry as single entries.
  const isTokenCorrect = (token: string): boolean => {
    const norm = normalizeApos(token);
    if (spell.correct(norm)) return true;
    // Hyphenated compound: correct when every part is individually fine.
    if (norm.includes("-")) {
      const parts = norm.split("-").filter(Boolean);
      if (parts.length > 1 && parts.every(isPartOk)) return true;
    }
    // Contraction / possessive: accept when the base before the apostrophe is a
    // real word ("provider's" -> "provider"), covering entries the dictionary
    // lists only in their base form.
    if (norm.includes("'")) {
      const base = norm.split("'")[0];
      if (base.length >= 2 && spell.correct(base)) return true;
    }
    return false;
  };

  // Track added words to deduplicate findings
  const dedupWords = new Set<string>();

  // Lorem ipsum filler is placeholder text, not misspelled English. The
  // dummy_content check already reports it once per page, so a block carrying
  // the lorem marker is skipped whole — otherwise each Latin word ("sed",
  // "tempor", "magna", …) becomes its own spelling finding on every page and
  // crowds real issues out of the AI-fix queue with nonsense "corrections".
  const LOREM_MARKER = /\blorem\s+ipsum\b|\bdolor\s+sit\s+amet\b/i;

  for (const block of rawTexts) {
    if (findings.length >= 50) break;
    if (LOREM_MARKER.test(block.text)) continue;
    
    // Remove URLs to avoid tokenizing parts of them
    const textWithoutUrls = block.text.replace(urlRegex, ' ');
    const words = textWithoutUrls.match(wordRegex) || [];
    
    for (const word of words) {
      if (findings.length >= 50) break;

      if (dedupWords.has(word.toLowerCase())) continue;

      // Rule: skip words < 3 characters
      if (word.length < 3) continue;

      // Rule: skip capitalized words (proper nouns)
      if (word[0] === word[0].toUpperCase()) continue;

      // Rule: skip words in custom allowlist
      if (allowlistSet.has(word.toLowerCase()) || isKnownTerm(word)) continue;

      // Correctness is judged on the WHOLE token (contractions, possessives and
      // hyphenated compounds kept intact) — not on punctuation-split fragments.
      const isMispelled = !isTokenCorrect(word);
      if (isMispelled) {
        dedupWords.add(word.toLowerCase());
        const suggestions = spell.suggest(word);
        
        let contextText = block.extract;
        if (contextText.length > 200) {
          const index = contextText.indexOf(word);
          const start = Math.max(0, index - 50);
          const end = Math.min(contextText.length, index + word.length + 50);
          contextText = (start > 0 ? '...' : '') + contextText.substring(start, end) + (end < contextText.length ? '...' : '');
        }

        findings.push({
          check_factor: 'spelling',
          title: `Misspelled: ${word}`,
          description: suggestions.length > 0 ? `Suggestion: ${suggestions[0]}` : `No suggestions found for ${word}`,
          context_text: contextText,
          screenshot_url: pageRecord?.desktopUrl ?? null,
        } as Finding);
      }
    }
  }

  // Second opinion on what the dictionary could not place; keeps all if the AI is down.
  const word = (f: Finding) => f.title.replace(/^Misspelled: /, '');
  const mistakes = await aiRealMistakes(
    findings.map((f) => ({ word: word(f), context: String(f.context_text || '') })),
  );
  return mistakes ? findings.filter((f) => mistakes.has(word(f).toLowerCase())) : findings;
}
