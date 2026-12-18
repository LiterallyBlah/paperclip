// BLA-11625: read-only report of runs that would still block an agent stop.
// Run on the server host as the server user (pid and run-marker checks are local):
//   DATABASE_URL=... pnpm --filter @paperclipai/server exec tsx scripts/sweep-stop-blockers.ts [--purpose pause|stop] [--current-boot-id <id>]...
// Exit code 1 when any run still blocks. Nothing is written.
import { createDb } from "@paperclipai/db";
import { sweepAgentStopBlockers } from "../src/services/legacy-stop-blocker-sweep.js";

if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL to the intended instance");
const args = process.argv.slice(2);
const boots: string[] = [];
let purpose: "pause" | "stop" = "pause";
for (let index = 0; index < args.length; index++) {
  const flag = args[index]!;
  const value = args[++index];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
  if (flag === "--current-boot-id") boots.push(value);
  else if (flag === "--purpose" && (value === "pause" || value === "stop")) purpose = value;
  else throw new Error(`Unknown option: ${flag} ${value}`);
}
const db = createDb(process.env.DATABASE_URL);
try {
  const result = await sweepAgentStopBlockers(db, { purpose, currentControllerBootIds: boots });
  console.log(JSON.stringify(result, null, 2));
  if (result.rows.length) process.exitCode = 1;
} finally {
  await db.$client.end();
}
