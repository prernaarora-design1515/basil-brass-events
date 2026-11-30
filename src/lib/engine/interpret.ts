import type { Attendance, RsvpInput } from "./types";

const ATTENDANCE_ALIASES: Record<string, Attendance> = {
  YES: "YES", ATTENDING: "YES", ACCEPT: "YES", ACCEPTED: "YES",
  NO: "NO", DECLINE: "NO", DECLINED: "NO", NOT_ATTENDING: "NO",
  MAYBE: "MAYBE", TENTATIVE: "MAYBE",
  UNCLEAR: "UNCLEAR", UNKNOWN: "UNCLEAR",
  OPT_OUT: "OPT_OUT", OPTOUT: "OPT_OUT", UNSUBSCRIBE: "OPT_OUT",
};

const MAX_PLUS_ONES = 20;
const MAX_DIETARY_ITEMS = 20;

// ---------------------------------------------------------------- dietary ---
const NONE_WORDS = new Set(["none", "no", "nil", "n/a", "na", "nothing", "no restrictions", "no restriction", "-", "—"]);

// Ordered: first matching canonical label wins per phrase; a phrase can yield several labels via scan().
const DIETARY_PATTERNS: [string, RegExp][] = [
  ["vegan", /\bvegan\b/i],
  ["jain", /\bjain\b/i],
  ["vegetarian", /\b(vegetarian|veggie|pure veg)\b|(?<!non[-\s]?)\bveg\b/i],
  ["gluten-free", /gluten[-\s]?free|\bceliac\b|\bcoeliac\b|gluten intoleran/i],
  ["dairy-free", /dairy[-\s]?free|lactose/i],
  ["nut-allergy", /(nut|peanut)s?[-\s]?(allerg|free)|allergic to (tree )?(nuts?|peanuts?)|\bnut allergy\b/i],
  ["shellfish-allergy", /shellfish[-\s]?(allerg|free)|allergic to shellfish/i],
  ["egg-free", /\beggless\b|egg[-\s]?free|no eggs?\b/i],
  ["halal", /\bhalal\b/i],
  ["kosher", /\bkosher\b/i],
  ["pescatarian", /\bpescatarian\b|\bpescetarian\b/i],
  ["no-pork", /no pork|(doesn'?t|don'?t|does not|do not) eat pork|pork[-\s]?free/i],
  ["no-beef", /no beef|(doesn'?t|don'?t|does not|do not) eat beef|beef[-\s]?free/i],
];

/** Scan free text for known dietary requirements. */
export function scanDietary(text: string): string[] {
  const cleaned = text.replace(/\bnon[-\s]?veg(etarian)?\b/gi, " ");
  const found: string[] = [];
  for (const [label, re] of DIETARY_PATTERNS) if (re.test(cleaned)) found.push(label);
  // vegan implies vegetarian: keep the stricter label only
  return found.includes("vegan") ? found.filter((f) => f !== "vegetarian") : found;
}

/** Normalise a list of dietary strings from structured input to canonical labels. Drops "none"-style entries. */
export function normalizeDietary(list: string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const s = raw.trim().toLowerCase();
    if (!s || NONE_WORDS.has(s)) continue;
    const scanned = scanDietary(s);
    const items = scanned.length ? scanned : [s.slice(0, 60)];
    for (const i of items) if (!out.includes(i)) out.push(i);
  }
  return out;
}

// ------------------------------------------------------- structured input ---
export type NormalizeResult = { ok: true; value: RsvpInput } | { ok: false; error: string };

/**
 * Validate + normalise a structured RSVP (e.g. the JSON an AI extractor produces in M3).
 * Anything malformed is rejected with an explicit error — never silently coerced.
 */
export function normalizeRsvp(raw: unknown): NormalizeResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { ok: false, error: "RSVP must be an object." };
  const o = raw as Record<string, unknown>;

  if (typeof o.attendance !== "string") return { ok: false, error: "attendance is missing or not a string." };
  const attendance = ATTENDANCE_ALIASES[o.attendance.trim().toUpperCase().replace(/[\s-]+/g, "_")];
  if (!attendance) return { ok: false, error: `attendance "${o.attendance}" is not recognised.` };

  let plus_ones: number | null = null;
  if (o.plus_ones !== undefined && o.plus_ones !== null) {
    const n = typeof o.plus_ones === "string" && /^\d+$/.test(o.plus_ones.trim()) ? Number(o.plus_ones) : o.plus_ones;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_PLUS_ONES)
      return { ok: false, error: `plus_ones must be a whole number from 0 to ${MAX_PLUS_ONES}.` };
    plus_ones = n;
  }

  const lists: Record<"dietary" | "plus_one_dietary", string[]> = { dietary: [], plus_one_dietary: [] };
  for (const key of ["dietary", "plus_one_dietary"] as const) {
    const v = o[key];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string") || v.length > MAX_DIETARY_ITEMS)
      return { ok: false, error: `${key} must be a list of up to ${MAX_DIETARY_ITEMS} strings.` };
    lists[key] = normalizeDietary(v as string[]);
  }

  return {
    ok: true,
    value: {
      attendance,
      plus_ones,
      dietary: lists.dietary,
      plus_one_dietary: lists.plus_one_dietary,
      raw_text: typeof o.raw_text === "string" ? o.raw_text : undefined,
    },
  };
}

// ------------------------------------------------- free-text (fallback) ----
// This is a deliberately CONSERVATIVE rule-based reader used until the AI
// extractor arrives. Whenever it is unsure it answers UNCLEAR/MAYBE, which
// triggers exactly one clarification email, rather than guessing a headcount.

const OPT_OUT_RE =
  /\b(unsubscribe|opt[\s-]?out|leave me alone|remove me|take me off|no more (e-?mails?|messages?)|stop (e-?mailing|messaging|contacting|sending|writing|texting)|(do not|don'?t|dont) (e-?mail|contact|message|write to)( me)?)\b|^\s*stop\s*[.!]*\s*$/i;
const HEDGE_RE =
  /\b(maybe|might|perhaps|possibly|probably|not sure|no (idea|clue)|dunno|unsure|undecided|not certain|tentative(ly)?|depends|it depends|50[-\s]?50|let me (check|see|confirm|find out)|will let you know|get back to you|will try|try to|hopefully|fingers crossed|if (i|we) can|if possible)\b/i;
const NO_RE =
  /\b(can'?t make it|can'?t come|can'?t attend|cannot|can not|won'?t be able|will not be able|unable|not able|unfortunately|regret|decline|not (attending|coming|going|joining|making it|available)|won'?t (make|attend|come|be there)|have to (miss|skip|pass)|will miss|pass on)\b|^\s*no\b/i;
const YES_RE =
  /\b(yes|yep|yeah|yup|sure|definitely|absolutely|confirm(ed)?|i'?ll be there|i will be there|we'?ll be there|we will be there|count (me|us) in|will attend|attending|coming|joining|happy to (attend|come|join)|looking forward|see you)\b/i;

// "yes and no", "yes/no", "no or yes": the guest contradicts themselves
const CONTRADICTION_RE = /\b(yes|yeah|yep)\b\s*(and|or|\/|&|,|but also)\s*\bno\b|\bno\b\s*(and|or|\/|&|,)\s*\b(yes|yeah|yep)\b/i;

const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const NUM = "(\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)";
const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : WORDS[s.toLowerCase()]);

const ZERO_RE = /\b(just me|only me|me alone|alone|solo|by myself|myself only|no plus[\s-]?one|no guests?|without (a )?guests?|not bringing anyone|no one else)\b/i;
const NUMERIC_PLUS_RES: RegExp[] = [
  /\+\s*(\d{1,2})\b/i,
  new RegExp(`\\bplus\\s+${NUM}\\b`, "i"),
  new RegExp(`\\bbring(?:ing)?\\s+${NUM}\\s+(?:more|others?|guests?|people|friends?|colleagues?)\\b`, "i"),
  new RegExp(`\\b${NUM}\\s+(?:more|additional|extra)\\s+(?:guests?|people|persons?)\\b`, "i"),
  new RegExp(`\\bwith\\s+${NUM}\\s+(?:guests?|others?|people)\\b`, "i"),
];
const PARTY_OF_RE = new RegExp(`\\bparty of ${NUM}\\b`, "i");
const SINGULAR_PERSON_RE =
  /\b(wife|husband|spouse|partner|girlfriend|boyfriend|fianc[eé]e?|friend|colleague|son|daughter|mother|father|mom|dad|brother|sister|child|kid|date|guest)\b/gi;
const PLURAL_UNCOUNTED_RE = /\b(kids|children|friends|colleagues|guests|people|others|family|relatives)\b/i;

function extractPlusOnes(t: string): { plusOnes: number | null; uncertain: boolean } {
  if (ZERO_RE.test(t)) return { plusOnes: 0, uncertain: false };
  if (/\bplus[\s-]?one\b/i.test(t)) return { plusOnes: 1, uncertain: false };
  for (const re of NUMERIC_PLUS_RES) {
    const m = t.match(re);
    if (m) return { plusOnes: num(m[1]), uncertain: false };
  }
  const party = t.match(PARTY_OF_RE);
  if (party) return { plusOnes: Math.max(0, num(party[1]) - 1), uncertain: false };
  const singulars = t.match(SINGULAR_PERSON_RE);
  if (PLURAL_UNCOUNTED_RE.test(t) && !singulars) return { plusOnes: null, uncertain: true };
  if (singulars) {
    // "my wife and son" -> 2. Plural without a number alongside singulars is also uncertain.
    return { plusOnes: singulars.length, uncertain: PLURAL_UNCOUNTED_RE.test(t) };
  }
  return { plusOnes: null, uncertain: false };
}

/** Reduce a free-text reply to the structured RSVP shape. */
export function interpretReply(text: string): RsvpInput {
  const raw_text = text;
  const t = text.replace(/can'?t wait/gi, "looking forward").replace(/[’]/g, "'");

  if (OPT_OUT_RE.test(t)) return { attendance: "OPT_OUT", raw_text };
  if (HEDGE_RE.test(t)) return { attendance: "MAYBE", raw_text };
  if (CONTRADICTION_RE.test(t)) return { attendance: "UNCLEAR", raw_text };

  const hasNo = NO_RE.test(t);
  // remove negated phrases so "not attending" is not also read as "attending"
  const withoutNo = t.replace(new RegExp(NO_RE.source, "gi"), " ");
  const hasYes = YES_RE.test(withoutNo);

  if (hasNo && hasYes) return { attendance: "UNCLEAR", raw_text };
  if (hasNo) return { attendance: "NO", raw_text };
  if (!hasYes) return { attendance: "UNCLEAR", raw_text };

  const { plusOnes, uncertain } = extractPlusOnes(t);
  if (uncertain) return { attendance: "UNCLEAR", raw_text }; // seats depend on it: ask once
  return { attendance: "YES", plus_ones: plusOnes, dietary: scanDietary(t), raw_text };
}
