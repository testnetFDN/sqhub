#!/usr/bin/env node
import { run } from "../src/cli.mjs";

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (err) {
  console.error(`sqhub: ${err.message}`);
  process.exitCode = 1;
}
