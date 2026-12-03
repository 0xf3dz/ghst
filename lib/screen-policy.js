import { parser } from "@lezer/python";

export const SCREEN_SOLUTION_STYLE = "interview-python3-executed-tests-v1";
export const SCREEN_SOLUTION_RULES = `Write the most appropriate clear, idiomatic Python 3 solution for a technical interview, like HackerRank or LeetCode. Choose a correct algorithm and data structures that meet the stated constraints; avoid code golf and needless abstraction. Built-ins including sum, min, max, sorted, any, and all are allowed. Use comprehensions, generators, small helpers, sorting keys, or recursion when they improve clarity or suit the algorithm. Do not import anything, including Python standard-library modules, typing, or third-party packages. Do not use dynamic imports, eval, exec, or compile. Keep the exact required function/class interface and parameter names. Return the complete Python source in the requested JSON field.`;

const forbiddenNames = new Set(["__import__", "__builtins__", "eval", "exec", "compile"]);

export function screenCodeIssue(code) {
  if (typeof code !== "string" || !code.trim() || Buffer.byteLength(code) > 64 * 1024)
    return "The screen solution must contain at most 64 KiB of Python code.";
  let issue = null;
  parser.parse(code).iterate({
    enter(node) {
      if (issue) return false;
      if (node.type.isError) issue = "The screen solution contains invalid Python syntax.";
      else if (node.name === "ImportStatement") issue = "Screen solutions cannot import modules or packages.";
      else if (node.name === "VariableName" && forbiddenNames.has(code.slice(node.from, node.to)))
        issue = "Screen solutions cannot use dynamic imports or dynamic code execution.";
    },
  });
  return issue;
}

export function isCurrentScreenSolution(solution) {
  return solution?.style === SCREEN_SOLUTION_STYLE;
}
