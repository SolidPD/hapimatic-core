// SPDX-License-Identifier: AGPL-3.0-only
/**
 * The config folders of a Claude that is started with one of `dirs` (#7854): each of
 * them, and the one its settings file names (`env`, `CLAUDE_CONFIG_DIR`). Give it config
 * folders only; a project's settings file names none. It reads at every call, and what it
 * has read counts as long as the process runs: a session goes on where it began.
 * Node-only: never import it from the package root.
 */
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

const known = new Map<string, Set<string>>();

export function claudeConfigDirs(dirs: readonly string[]): string[] {
  return dirs.flatMap(dir => {
    if (!isAbsolute(dir)) return [dir]; // it would lead into the working folder
    const all = known.get(dir) ?? new Set([dir]);
    known.set(dir, all);
    try {
      const file = join(dir, "settings.json");
      if (!statSync(file).isFile()) return [...all]; // a pipe would hold the caller
      const bytes = readFileSync(file);
      const text = bytes.toString(bytes[0] === 0xff ? "utf16le" : "utf8");
      const settings = JSON.parse(text.replace(/^\uFEFF/, ""));
      const named: unknown = settings?.env?.CLAUDE_CONFIG_DIR;
      if (typeof named === "string" && isAbsolute(named)) {
        all.add(resolve(named));
      }
    } catch {
      // None is named, and that is no error for anybody.
    }
    return [...all];
  });
}
