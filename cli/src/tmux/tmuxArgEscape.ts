// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Issue #4313: every text of ours reaches tmux letter for letter. tmux reads an
 * argument twice, so this file writes it twice: `escapeTmuxArg` for the command
 * line (TmuxManager's `runTmux` applies it to every argument) and `tmuxText` for
 * a name or a folder (each caller applies it to its text).
 *
 * The command line is a list of commands to tmux: an argument whose LAST
 * character is an unescaped `;` ends the command there, and the next argument starts
 * another one (`cmd_parse_from_arguments` in tmux's cmd-parse.y, the same rule
 * in 3.3a and 3.4). So `new-window -n "abc;" -c /tmp` failed with `unknown
 * command: -c`. A `;` anywhere else in an argument is plain text.
 *
 * The escape loses nothing: tmux drops the last `;` and, when a `\` is now
 * last, turns that `\` into `;`. Putting a `\` before the last `;` therefore
 * gives tmux exactly the caller's string, one that ends in `\;` included.
 */
export function escapeTmuxArg(arg: string): string {
  return arg.endsWith(";") ? `${arg.slice(0, -1)}\\;` : arg;
}

export function escapeTmuxArgs(args: readonly string[]): string[] {
  return args.map(escapeTmuxArg);
}

/**
 * The name of a window or a session (`-n`, `-s`, `rename-window`) or a start
 * folder (`-c`), written so that tmux keeps every `#`: "use color #FFF" became
 * "use color *FF". Two `#` give one, except that tmux keeps a run of `#`
 * directly before `[` as it is. Measured on tmux 3.3a, 3.4 and 3.5a.
 *
 * Not for the value of an option, a `-t` target, a shell command or typed keys:
 * tmux keeps those as they are, and would keep both `#`.
 */
export function tmuxText(text: string): string {
  return text.replace(/#+\[?/g, run => (run.endsWith("[") ? run : run + run));
}

/** {@link tmuxText} for the command of `pipe-pane`, where tmux changes `%` too. */
export function tmuxTimeText(text: string): string {
  return tmuxText(text).replace(/%/g, "%%");
}

/**
 * Whether `held`, a window name read from tmux, is `name`: `name` itself, or what
 * tmux makes of it, which no argument prevents. `rename-window` stores every `\`
 * doubled (3.3a to 3.5a), and 3.3a and 3.4 put one before a `$` and a letter, `_`
 * or `{`, on a rename and, in 3.4, when they print. So this renames `name` as tmux
 * does until it is as long as `held`; a title with other backslashes is another
 * one. Only for the question whether a held name is this title. A window that is
 * read, changed or ended is asked for by its exact name, its index or its id.
 */
export function isTmuxNameOf(held: string, name: string): boolean {
  const mark = (text: string, what: RegExp): string =>
    text.replace(what, "\\$&");
  // As 3.5a writes a name, then as 3.3a and 3.4 do.
  return [false, true].some(dollar => {
    for (let text = name; ; ) {
      if (held === text) return true;
      if (dollar && held === mark(text, /\$(?=[A-Za-z_{])/g)) return true;
      const next = mark(text, dollar ? /\\|\$(?=[A-Za-z_{])/g : /\\/g);
      if (next === text || next.length > held.length) return false;
      text = next;
    }
  });
}
