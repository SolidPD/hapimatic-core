// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Heartbeat Configuration Loader
 *
 * Loads heartbeat settings from the "heartbeat" key in settings.json.
 * Falls back to sensible defaults when not configured.
 * Config is loaded fresh on each call (not cached) to support runtime updates.
 */

import { join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import {
  getSettingsFile,
  readSettings,
  updateSettings,
  type Settings,
} from "./settings";
import type { HeartbeatConfig } from "../heartbeat/types";

function isTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The page sends a cleared time as null, and it means the standard hour. */
const hour = z.number().min(0).max(24).nullable();

/**
 * What a change of the heartbeat's settings may hold (#7000): only names the
 * loader below reads, each with its own kind of value. `instructionsFile` is
 * settled by `heartbeatFile.ts` as well, here and at every use.
 */
export const HeartbeatSettingsPatchSchema = z
  .object({
    enabled: z.boolean(),
    every: z.number().positive(),
    activeHours: z
      .object({
        start: hour,
        end: hour,
        timezone: z.string().refine(isTimezone, "Unknown timezone"),
      })
      .partial()
      .strict(),
    instructionsFile: z.string(),
    sessionDirectory: z.string(),
    ackMaxChars: z.number().min(0),
    rotateAfterBeats: z.number().positive(),
    maxSessionAgeMs: z.number().positive(),
    machine: z.string(),
    sessionName: z.string(),
    sessionEmoji: z.string(),
    sessionType: z.enum(["simple", "worktree"]),
    worktreeBranchName: z.string(),
  })
  .partial()
  .strict();

function getDefaults(dataDir: string): HeartbeatConfig {
  return {
    enabled: false,
    every: 1_800_000, // 30 minutes
    activeHours: {
      start: 8,
      end: 22,
      timezone: "America/New_York",
    },
    instructionsFile: join(dataDir, "heartbeat-instructions.md"),
    sessionDirectory: homedir(),
    ackMaxChars: 300,
    rotateAfterBeats: 48,
    maxSessionAgeMs: 86_400_000, // 24 hours
  };
}

/** Load heartbeat config from settings.json, merging with defaults */
export async function loadHeartbeatConfig(
  dataDir: string
): Promise<HeartbeatConfig> {
  const settingsFile = getSettingsFile(dataDir);
  const settings = await readSettings(settingsFile);
  const defaults = getDefaults(dataDir);

  if (!settings) {
    return defaults;
  }

  const raw = (settings as Record<string, unknown>).heartbeat;
  if (!raw || typeof raw !== "object") {
    return defaults;
  }

  const hb = raw as Record<string, unknown>;

  // Merge active hours
  const rawActiveHours = hb.activeHours;
  let activeHours = defaults.activeHours;
  if (rawActiveHours && typeof rawActiveHours === "object") {
    const ah = rawActiveHours as Record<string, unknown>;
    activeHours = {
      start:
        typeof ah.start === "number" ? ah.start : defaults.activeHours.start,
      end: typeof ah.end === "number" ? ah.end : defaults.activeHours.end,
      timezone:
        typeof ah.timezone === "string"
          ? ah.timezone
          : defaults.activeHours.timezone,
    };
  }

  return {
    enabled: typeof hb.enabled === "boolean" ? hb.enabled : defaults.enabled,
    every: typeof hb.every === "number" ? hb.every : defaults.every,
    activeHours,
    instructionsFile:
      typeof hb.instructionsFile === "string"
        ? hb.instructionsFile
        : defaults.instructionsFile,
    sessionDirectory:
      typeof hb.sessionDirectory === "string"
        ? hb.sessionDirectory
        : defaults.sessionDirectory,
    ackMaxChars:
      typeof hb.ackMaxChars === "number"
        ? hb.ackMaxChars
        : defaults.ackMaxChars,
    rotateAfterBeats:
      typeof hb.rotateAfterBeats === "number"
        ? hb.rotateAfterBeats
        : defaults.rotateAfterBeats,
    maxSessionAgeMs:
      typeof hb.maxSessionAgeMs === "number"
        ? hb.maxSessionAgeMs
        : defaults.maxSessionAgeMs,
    ...(typeof hb.machine === "string" ? { machine: hb.machine } : {}),
    ...(typeof hb.sessionName === "string"
      ? { sessionName: hb.sessionName }
      : {}),
    // An empty one is an emoji that was taken away.
    ...(typeof hb.sessionEmoji === "string" && hb.sessionEmoji
      ? { sessionEmoji: hb.sessionEmoji }
      : {}),
    ...(hb.sessionType === "simple" || hb.sessionType === "worktree"
      ? { sessionType: hb.sessionType }
      : {}),
    ...(typeof hb.worktreeBranchName === "string"
      ? { worktreeBranchName: hb.worktreeBranchName }
      : {}),
  };
}

/** Check whether a heartbeat configuration exists in settings.json */
export async function hasHeartbeatConfig(dataDir: string): Promise<boolean> {
  const settingsFile = getSettingsFile(dataDir);
  const settings = await readSettings(settingsFile);
  if (!settings) return false;
  const raw = (settings as Record<string, unknown>).heartbeat;
  return raw != null && typeof raw === "object";
}

/**
 * Remove the heartbeat key from settings.json entirely.
 * #4056: through `updateSettings`. An unreadable file is refused with
 * `SettingsUnreadableError` and left byte-identical (before the fix it was
 * replaced with a bare `{}`), and a file with no heartbeat key is not rewritten.
 */
export async function deleteHeartbeatConfig(dataDir: string): Promise<void> {
  const settingsFile = getSettingsFile(dataDir);
  await updateSettings(settingsFile, current => {
    if (!("heartbeat" in current)) return current;
    const { heartbeat: _removed, ...rest } = current as Record<string, unknown>;
    return rest as Settings;
  });
}

/**
 * Persist heartbeat config updates to settings.json.
 * #4056: through `updateSettings`, so an unreadable file is refused with
 * `SettingsUnreadableError` and left byte-identical.
 */
export async function saveHeartbeatConfig(
  dataDir: string,
  updates: Partial<HeartbeatConfig>
): Promise<HeartbeatConfig> {
  const settingsFile = getSettingsFile(dataDir);
  await updateSettings(settingsFile, current => {
    const raw = (current as Record<string, unknown>).heartbeat;
    const existing = raw && typeof raw === "object" ? raw : {};
    // Merge updates into existing heartbeat config
    return { ...current, heartbeat: { ...existing, ...updates } } as Settings;
  });

  // Return the full resolved config
  return loadHeartbeatConfig(dataDir);
}
