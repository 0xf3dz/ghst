import test from "node:test";
import assert from "node:assert/strict";
import { validateScreenCases } from "./screen-cases.js";

const functionProblem = { ioMode: "function", entryPoint: "solve" };
const functionCases = () => Array.from({ length: 5 }, (_, index) => ({ label: `Input ${index}`, input: `[[${index}]]`, expected: index }));
const rejects = fn => assert.throws(fn, error => error.status === 502);

test("test cases require at least five distinct inputs without invented execution results", () => {
  rejects(() => validateScreenCases(functionCases().slice(0, 4), functionProblem));
  const repeated = functionCases();
  repeated[4] = { ...repeated[0], label: "Repeated input" };
  rejects(() => validateScreenCases(repeated, functionProblem));
  const invented = functionCases();
  invented[0].actual = 0;
  invented[0].status = "passed";
  rejects(() => validateScreenCases(invented, functionProblem));
});

test("function inputs and fixtures cannot introduce imports or dynamic code execution", () => {
  for (const changes of [
    { input: '[__import__("os")]' },
    { setup: "import pathlib" },
    { setup: 'exec("print(1)")' },
  ]) {
    const cases = functionCases();
    Object.assign(cases[0], changes);
    rejects(() => validateScreenCases(cases, functionProblem));
  }
});

test("ordinary fixture objects and interview built-ins remain available to real cases", () => {
  const cases = functionCases();
  cases[0] = { label: "Node fixture", setup: "class Node:\n    def __init__(self, value):\n        self.val = value\n", input: "[Node(max([1, 2]))]", expected: 2 };
  const normalized = validateScreenCases(cases, functionProblem);
  assert.equal(normalized[0].input, "[Node(max([1, 2]))]");
  assert.equal(normalized[0].expected, 2);
  assert.equal(normalized[1].setup, "");
});

test("expected values must be finite bounded JSON rather than runtime objects", () => {
  for (const expected of [Infinity, undefined, "x".repeat(8193), { result: NaN }]) {
    const cases = functionCases();
    cases[0].expected = expected;
    rejects(() => validateScreenCases(cases, functionProblem));
  }
});

test("stdin cases preserve empty input and exact text without executable fixtures", () => {
  const cases = Array.from({ length: 5 }, (_, index) => ({ label: `Input ${index}`, input: index ? `${index}\n` : "", expected: `${index}\n` }));
  const normalized = validateScreenCases(cases, { ioMode: "stdin" });
  assert.equal(normalized[0].input, "");
  assert.equal(normalized[1].expected, "1\n");
  rejects(() => validateScreenCases([{ ...cases[0], setup: "value = 1" }, ...cases.slice(1)], { ioMode: "stdin" }));
  rejects(() => validateScreenCases([{ ...cases[0], expected: 0 }, ...cases.slice(1)], { ioMode: "stdin" }));
});
