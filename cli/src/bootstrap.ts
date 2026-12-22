// SPDX-License-Identifier: AGPL-3.0-only
// First, before any other module runs: `hapi acp` claims standard output here (#7483).
import "./commands/acpOutput";

// Disable Ink devtools in compiled binaries to avoid optional dependencies.
process.env.DEV = "false";

await import("./index");

export {};
