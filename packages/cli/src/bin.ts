#!/usr/bin/env bun
import { runCli } from "./commands.js";
import { loadAppCliContext } from "./loader.js";

const argv = process.argv.slice(2);
const command = argv[0] ?? "list";
const loaded = await loadAppCliContext(process.cwd(), command);

try {
  const res = await runCli(argv, loaded.context);
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (command !== "serve" || res.exitCode !== 0) {
    loaded.cleanup();
    process.exit(res.exitCode);
  }
} catch (err) {
  loaded.cleanup();
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
