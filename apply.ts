import { review } from "./approval.ts";
import { request } from "./api.ts";
import { createInterface } from "node:readline/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw Error("Interactive terminal required");
  const code = process.argv[2];
  const { preview, plan, endpoint } = await review(code);
  const platform = preview.change.platform;
  console.log(
    JSON.stringify(
      {
        preview,
        endpoint,
        path: plan.path,
        method: plan.method,
        body: preview.media ? undefined : plan.body,
      },
      null,
      2,
    ),
  );
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await cli.question(
    "Live account change. Type APPLY " + preview.account + " to confirm: ",
  );
  cli.close();
  if (answer !== "APPLY " + preview.account) return console.log("Cancelled");
  await review(code);
  const dir = join(homedir(), ".dubmeet-ads", "attempts");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, createHash("sha256").update(code).digest("hex")),
    new Date().toISOString(),
    { flag: "wx", mode: 0o600 },
  );
  console.log(JSON.stringify(await request(platform, plan), null, 2));
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
