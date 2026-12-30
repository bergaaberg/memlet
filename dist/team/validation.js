import { looksSecret, normalize, refuse } from "../check.js";
import { TeamError } from "./contract.js";
export function valid(condition) {
    if (!condition)
        throw new TeamError("invalid");
}
export function shape(value, keys) {
    valid(value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).every((k) => keys.split(" ").includes(k)));
}
export function label(value) {
    valid(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/#-]{0,119}$/.test(value) && !looksSecret(value));
    return value;
}
export function prose(value) {
    valid(typeof value === "string" && value.length <= 560 && !refuse(value, 280, []));
    return normalize(value);
}
export function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER - 1) {
    valid(Number.isSafeInteger(value) && value >= min && value <= max);
    return value;
}
