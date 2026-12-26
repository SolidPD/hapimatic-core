// SPDX-License-Identifier: AGPL-3.0-only

/** A first word that assigns, or that opens more than a plain command. */
const FIRST_WORD =
  /^\s*(?:[!{}]|\[\[|(?:case|coproc|for|foreach|function|if|nocorrect|repeat|select|time|until|while)\s|[^\s/=[]+[=[])/;

/**
 * True only when bash and zsh both read `command` as a single command. In
 * doubt false, and the card is shown.
 */
export function isOneBashCommand(command: string): boolean {
  const text = /^[\s\S]*[^ \t\n]/.exec(command)?.[0] ?? "";
  if (FIRST_WORD.test(text)) return false;
  let quote = "";
  // Behind a $name, up to the next blank or slash: zsh reads on there
  let name = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1] ?? "";
    if (c < " " && c !== "\t" && !(c === "\n" && quote)) return false;
    if (quote === "'") {
      if (c === "'") quote = "";
      continue;
    }
    if (c === "\\") {
      // The end, a line break or another control character
      if (next < " ") return false;
      i++;
      continue;
    }
    if (c === "`") return false;
    if (c === "$" && next !== "" && "({[".includes(next)) return false;
    if (name && (c === "[" || (c === ":" && /[a-z&]/i.test(next))))
      return false;
    if (c === "$") name = true;
    else if (/[\s/]/.test(c)) name = false;
    if (quote === '"') {
      if (c === '"') quote = "";
      continue;
    }
    if (";&|<>()".includes(c)) return false;
    if (c === "$" && (next === "'" || next === '"')) return false;
    // A comment, unless a plain character stands right before the sign
    if (c === "#" && !/[!-~]/.test(text[i - 1] ?? "")) return false;
    if (c === "'" || c === '"') quote = c;
  }
  return quote === "";
}
