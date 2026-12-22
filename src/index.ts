#!/usr/bin/env bun
import { runCli } from "./cli/commands";
import { flagBool, parseArgs } from "./lib/util";
import { pressEnter } from "./lib/ui";

const argv = process.argv.slice(2);
const noArgs = argv.length === 0;

const result = await runCli(argv);
process.exitCode = result.exitCode;

// Double-clicking the executable on Windows opens a console window that would
// otherwise close immediately when the wizard ends. Keep it open for one key.
if (noArgs && process.stdin.isTTY && !flagBool(parseArgs(argv).flags, "no-pause")) {
  try {
    await pressEnter("Press Enter to close this window...");
  } catch {
    // ignore
  }
}
