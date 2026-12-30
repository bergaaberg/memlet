import { looksSecret, normalize, refuse } from "../check.ts";
import { TeamError } from "./contract.ts";

export function valid(condition: unknown): asserts condition {
  if (!condition) throw new TeamError("invalid");
}
export function shape(value: object, keys: string) {
  valid(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).every((k) => keys.split(" ").includes(k)),
  );
}
export function label(value: string) {
  valid(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/#-]{0,119}$/.test(value) && !looksSecret(value));
  return value;
}
// UUIDs are common opaque retry keys. Keep secret checks unchanged for content.
export function requestKey(value: string) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : label(value);
}
export function prose(value: string) {
  valid(typeof value === "string" && value.length <= 560 && !refuse(value, 280, []));
  return normalize(value);
}
export function integer(value: number, min = 0, max = Number.MAX_SAFE_INTEGER - 1) {
  valid(Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}
