// SPDX-License-Identifier: AGPL-3.0-only
import type { PinEvidence, PinOption, PinStep } from "./pins";

// What a pin's `plainText` carries that none of its drawn parts do (issue #6927,
// epic #6446). `plainText` is the fallback behind the card's Text button, so a
// link or a paragraph an author put only there never reaches the operator unless
// the card opens Text for it. The web opens Text by default when this finds
// anything, and `pin_post` / `pin_update` name it to the author, so both read the
// one rule. Pure, with no dependency beyond the pin types.
//
// The drawn text is everything an expanded pin draws: the title, the context
// (as raw markdown), each option's id, label and consequence, each step's place
// and every part's text, link, label and copy value, the rationale, and each
// evidence label and path.

/** A line is flagged when at least this many of its words are drawn nowhere... */
export const TEXT_ONLY_MIN_MISSING_WORDS = 3;
/** ...and those words are at least this share of the line's words. */
export const TEXT_ONLY_MIN_MISSING_SHARE = 0.5;
/** A word is a run of letters or digits at least this long. */
const MIN_WORD_LENGTH = 3;

/** The parts of a pin the rule reads. Parsed parts, as the card draws them. */
export type PinTextOnlyInput = {
  title: string;
  context?: string;
  options?: readonly PinOption[];
  steps?: readonly PinStep[];
  rationale?: string;
  evidence?: readonly PinEvidence[];
  plainText: string;
};

export type PinTextOnly = {
  /** Each http or https URL in `plainText` that no drawn part carries, as written. */
  links: string[];
  /** Each `plainText` line whose words are mostly drawn nowhere, trimmed. */
  lines: string[];
};

/** One run of `plainText`: words as written, or a URL to draw as a link. */
export type PinTextRun = { text: string } | { link: string };

const URL_CANDIDATE = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING = new Set([".", ",", ";", ":", "!", "?", ")", "]"]);
const WORD = /[\p{L}\p{N}]+/gu;

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

/**
 * A candidate without the punctuation that ends a sentence around it. A closing
 * bracket stays when the URL opened one (`…/Foo_(bar)`).
 */
function trimCandidate(candidate: string): string {
  let url = candidate;
  while (url.length > 0) {
    const last = url[url.length - 1] as string;
    if (!TRAILING.has(last)) break;
    if (last === ")" && count(url, "(") >= count(url, ")")) break;
    if (last === "]" && count(url, "[") >= count(url, "]")) break;
    url = url.slice(0, -1);
  }
  return url;
}

/** Only `http:` and `https:`, the rule of `isHttpUrl` in `./pins`. */
function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/** Each http or https URL in `text`, with where it starts and ends. */
function findUrls(text: string): { url: string; start: number; end: number }[] {
  const found: { url: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(URL_CANDIDATE)) {
    const url = trimCandidate(match[0]);
    if (!isHttpUrl(url)) continue;
    const start = match.index ?? 0;
    found.push({ url, start, end: start + url.length });
  }
  return found;
}

/** Case-insensitive, and blind to one trailing slash. */
function urlKey(url: string): string {
  return url.toLowerCase().replace(/\/$/, "");
}

function words(text: string): Set<string> {
  const out = new Set<string>();
  for (const match of text.toLowerCase().matchAll(WORD)) {
    if (match[0].length >= MIN_WORD_LENGTH) out.add(match[0]);
  }
  return out;
}

function drawnText(pin: PinTextOnlyInput): string {
  const parts: string[] = [pin.title, pin.context ?? "", pin.rationale ?? ""];
  for (const option of pin.options ?? []) {
    parts.push(option.id, option.label, option.consequence ?? "");
  }
  for (const step of pin.steps ?? []) {
    parts.push(step.where);
    for (const part of step.parts) {
      if ("text" in part) parts.push(part.text);
      else if ("link" in part) parts.push(part.link, part.label);
      else parts.push(part.copy, part.label ?? "");
    }
  }
  for (const item of pin.evidence ?? []) {
    parts.push(item.path, item.label ?? "");
  }
  return parts.join("\n");
}

/**
 * #6927: the links and lines of a pin's `plainText` that its drawn parts do not
 * carry. Pass the parts the card actually draws (the view model's parsed
 * options, steps and evidence), so a part the card drops counts as not drawn.
 */
export function pinTextOnly(pin: PinTextOnlyInput): PinTextOnly {
  const drawn = drawnText(pin);
  const drawnUrls = new Set(findUrls(drawn).map(found => urlKey(found.url)));
  const drawnWords = words(drawn);

  const links: string[] = [];
  const seen = new Set<string>();
  for (const { url } of findUrls(pin.plainText)) {
    const key = urlKey(url);
    if (drawnUrls.has(key) || seen.has(key)) continue;
    seen.add(key);
    links.push(url);
  }

  const lines: string[] = [];
  for (const raw of pin.plainText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0) continue;
    const withoutUrls = line.replace(URL_CANDIDATE, " ");
    const lineWords = words(withoutUrls);
    if (lineWords.size === 0) continue;
    let missing = 0;
    for (const word of lineWords) if (!drawnWords.has(word)) missing += 1;
    if (
      missing >= TEXT_ONLY_MIN_MISSING_WORDS &&
      missing / lineWords.size >= TEXT_ONLY_MIN_MISSING_SHARE
    ) {
      lines.push(line);
    }
  }
  return { links, lines };
}

/** True when `pinTextOnly` found a link or a line. */
export function hasPinTextOnly(result: PinTextOnly): boolean {
  return result.links.length > 0 || result.lines.length > 0;
}

/**
 * `text` as runs, each http or https URL its own `link` run, by the same rule
 * as `pinTextOnly`. The runs joined back are `text`, byte for byte.
 */
export function splitPinTextLinks(text: string): PinTextRun[] {
  const runs: PinTextRun[] = [];
  let at = 0;
  for (const { url, start, end } of findUrls(text)) {
    if (start > at) runs.push({ text: text.slice(at, start) });
    runs.push({ link: url });
    at = end;
  }
  if (at < text.length) runs.push({ text: text.slice(at) });
  return runs;
}
