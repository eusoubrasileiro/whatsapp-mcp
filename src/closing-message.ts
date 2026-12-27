/**
 * Does a message only close a conversation ("ok", "obrigado", a thumbs up)?
 *
 * A closing asks for nothing, so a chat that ends in one is not waiting for a
 * reply. "sim" / "yes" is left out on purpose: it usually answers a question,
 * and what follows from the answer is ours to do.
 */

/** Longest normalized text that can still be a closing. */
const MAX_CLOSING_CHARS = 60;

const CLOSING_PHRASES = [
  // Portuguese
  "blz",
  "beleza",
  "(?:muito |muitissimo )?(?:obrigad[oa]|brigad[oa]|obgd?)",
  "valeu",
  "vlw",
  "de nada",
  "por nada",
  "imagina",
  "certo",
  "combinado",
  "fechado",
  "perfeito",
  "otimo",
  "show(?: de bola)?",
  "joia",
  "tranquilo",
  "tmj",
  "amem",
  "ate (?:mais|logo|breve|amanha)",
  "tchau",
  "(?:um )?abracos?",
  // English
  "ok(?:ay|ey|s)?",
  "thanks",
  "thank you(?: (?:very|so) much)?",
  "thx",
  "tks",
  "great",
  "perfect",
  "got it",
  "bye",
];
const CLOSING_TEXT = new RegExp(`^(?:(?:${CLOSING_PHRASES.join("|")})(?: |$))+$`);
const CLOSING_EMOJI = /^[👍🙏👌🤝✅❤💙💚😊😉🙂😘🥰👏]+$/u;

export function isClosingMessage(content: string): boolean {
  if (content.includes("?")) return false;

  const words = content
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (words) return words.length <= MAX_CLOSING_CHARS && CLOSING_TEXT.test(words);

  // No words: only emoji. Skin tones, variation selectors and spaces do not count.
  return CLOSING_EMOJI.test(content.replace(/\p{Emoji_Modifier}|\uFE0F|\s/gu, ""));
}
