// Where provider settings come from. Locally they come from process.env (the
// .env file). On the hosted Worker every tool call runs inside withSettings()
// with only the signed-in user's connections plus the operator's app
// credentials, so one user can never fall back to another's account.
import { AsyncLocalStorage } from "node:async_hooks";
export type Settings = {
  values: Record<string, string | undefined>;
  // Explains a missing value, e.g. "Google Ads isn't connected...".
  missing?: (key: string) => string;
};
const current = new AsyncLocalStorage<Settings>();
export function withSettings<T>(settings: Settings, fn: () => T) {
  return current.run(settings, fn);
}
export function setting(key: string): string | undefined {
  const s = current.getStore();
  return s ? s.values[key] : process.env[key];
}
export function missing(key: string) {
  return current.getStore()?.missing?.(key) ?? "Missing " + key;
}
