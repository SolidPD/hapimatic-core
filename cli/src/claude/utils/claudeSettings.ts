// SPDX-License-Identifier: MIT AND AGPL-3.0-only
/**
 * Utilities for reading Claude's settings.json configuration
 *
 * Handles reading Claude's settings.json file to respect user preferences
 * like includeCoAuthoredBy setting for commit message generation.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { logger } from "@/ui/logger";
import { wrapperClaudeDir } from "../testInstanceConfigDir";

export interface ClaudeSettings {
  includeCoAuthoredBy?: boolean;
  [key: string]: unknown;
}

/**
 * Get the path to Claude's settings.json file, in `claudeDir` when one is named
 */
function getClaudeSettingsPath(claudeDir?: string): string {
  const claudeConfigDir =
    claudeDir ?? (process.env.CLAUDE_CONFIG_DIR || wrapperClaudeDir());
  return join(claudeConfigDir, "settings.json");
}

/**
 * Read Claude's settings.json file from the default location, or from `claudeDir`
 *
 * A named folder wins over `CLAUDE_CONFIG_DIR` (#7473): a session Hapimatic starts
 * does not inherit that variable (`BINDING_ENV_VARS`, launcherShared.ts).
 *
 * @returns Claude settings object or null if file doesn't exist or can't be read
 */
export function readClaudeSettings(claudeDir?: string): ClaudeSettings | null {
  const settingsPath = getClaudeSettingsPath(claudeDir);
  try {
    if (!existsSync(settingsPath)) {
      logger.debug(
        `[ClaudeSettings] No Claude settings file found at ${settingsPath}`
      );
      return null;
    }
    // A name that is no regular file counts as no file: a read of a pipe or of a
    // link to an endless device does not come back (#7473).
    if (!statSync(settingsPath).isFile()) {
      logger.debug(
        `[ClaudeSettings] ${settingsPath} is not a regular file, so no Claude settings are read`
      );
      return null;
    }

    // As Claude Code reads it: UTF-16LE behind its byte order mark, else UTF-8, and
    // without the mark, which JSON.parse refuses. `toString` leaves a single byte at
    // the end of a UTF-16LE file out, as Claude Code does (#7473).
    const bytes = readFileSync(settingsPath);
    const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
    const text = bytes.toString(utf16 ? "utf16le" : "utf8");
    const settings = JSON.parse(text.replace(/^\uFEFF/, "")) as ClaudeSettings;

    logger.debug(
      `[ClaudeSettings] Successfully read Claude settings from ${settingsPath}`
    );
    logger.debug(
      `[ClaudeSettings] includeCoAuthoredBy: ${settings.includeCoAuthoredBy === undefined ? "not set" : "set"}`
    );

    return settings;
  } catch (error) {
    // A missing file is filtered above: anything here is a real read or parse
    // failure worth surfacing to error_logs. Path and kind only, never the
    // parser's own message, which can quote the file (#5676).
    const kind =
      (error as NodeJS.ErrnoException | null)?.code ??
      (error instanceof Error ? error.name : "unknown error");
    const message = `[ClaudeSettings] Could not read ${settingsPath} (${kind})`;
    logger.debug(message);
    logger.reportError({
      message,
      category: "claude-settings-read",
      severity: "warn",
    });
    return null;
  }
}

/**
 * Check if Co-Authored-By lines should be included in commit messages
 * based on Claude's settings
 *
 * @returns true if Co-Authored-By should be included, false otherwise
 */
export function shouldIncludeCoAuthoredBy(): boolean {
  const settings = readClaudeSettings();

  // If no settings file or includeCoAuthoredBy is not explicitly set,
  // default to true to maintain backward compatibility
  if (!settings || settings.includeCoAuthoredBy === undefined) {
    return true;
  }

  return settings.includeCoAuthoredBy;
}
