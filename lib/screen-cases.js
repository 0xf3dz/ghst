import { HttpError } from "./store.js";
import { screenCodeIssue } from "./screen-policy.js";

export const MIN_SCREEN_CASES = 5;
export const MAX_SCREEN_CASES = 8;
const invalid = message => new HttpError(502, message);
const bounded = (value, maximum) => typeof value === "string" && Buffer.byteLength(value) <= maximum && !value.includes("\u0000");

function jsonValue(value, depth = 0) {
  if (depth > 16) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 2000 && value.every(item => jsonValue(item, depth + 1));
  if (value && typeof value === "object") return Object.values(value).every(item => jsonValue(item, depth + 1));
  return false;
}

export function validateScreenCases(cases, problem) {
  if (!Array.isArray(cases) || cases.length < MIN_SCREEN_CASES || cases.length > MAX_SCREEN_CASES)
    throw invalid("The model must provide five to eight representative test cases.");
  const inputs = new Set();
  return cases.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).some(key => !["label", "input", "expected", "setup"].includes(key)) ||
        !bounded(item.label, 240) || !item.label.trim() || !bounded(item.input, 8192) || !Object.hasOwn(item, "expected"))
      throw invalid("The model returned an invalid test case.");
    const setup = item.setup ?? "";
    if (!bounded(setup, 8192)) throw invalid("The model returned an invalid test fixture.");
    if (problem.ioMode === "stdin") {
      if (setup.trim() || !bounded(item.expected, 8192)) throw invalid("Standard-input cases require text input and expected text output, without fixture code.");
    } else {
      if (!item.input.trim() || !jsonValue(item.expected) || Buffer.byteLength(JSON.stringify(item.expected)) > 8192)
        throw invalid("Function cases require a Python argument-list expression and a bounded JSON expected value.");
      const issue = screenCodeIssue(item.input) || (setup.trim() ? screenCodeIssue(setup) : null);
      if (issue) throw invalid(`The test input or fixture is invalid: ${issue}`);
    }
    const input = problem.ioMode === "stdin" ? item.input : item.input.trim();
    const fixture = setup.trim();
    const identity = JSON.stringify([input, fixture]);
    if (inputs.has(identity)) throw invalid("The model repeated a test input instead of providing a distinct case.");
    inputs.add(identity);
    return { label: item.label.trim(), input, expected: item.expected, setup: fixture };
  });
}
