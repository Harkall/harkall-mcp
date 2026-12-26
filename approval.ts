import { prepare } from "./changes.ts";
import { isDeepStrictEqual } from "node:util";
import { root } from "./api.ts";
export async function propose(input: unknown) {
  const { preview } = await prepare(input);
  const ticket = {
    preview,
    expires: Date.now() + 900000,
    endpoint: root(preview.change.platform),
  };
  return {
    ...ticket,
    applied: false,
    reviewCode: Buffer.from(JSON.stringify(ticket)).toString("base64url"),
  };
}
export async function review(code: string) {
  if (!/^[a-zA-Z0-9_-]{1,16000}$/.test(code))
    throw Error("Invalid review code");
  const { preview, expires, endpoint } = JSON.parse(
    Buffer.from(code, "base64url").toString(),
  );
  if (
    !Number.isSafeInteger(expires) ||
    expires < Date.now() ||
    expires > Date.now() + 900000
  )
    throw Error("Expired");
  const current = await prepare(preview.change);
  if (
    !isDeepStrictEqual(preview, JSON.parse(JSON.stringify(current.preview))) ||
    endpoint !== root(current.preview.change.platform)
  )
    throw Error("Account, media or campaign changed. Preview again.");
  return { ...current, endpoint };
}
