#!/usr/bin/env bun
// SPDX-License-Identifier: MIT AND AGPL-3.0-only

// First, before any other module runs: `hapi acp` claims standard output here (#7483).
import "./commands/acpOutput";

// On demand, so that the first start of `hapi acp`, which only restarts, loads no more.
void import("./commands/runCli").then(({ runCli }) => runCli());
