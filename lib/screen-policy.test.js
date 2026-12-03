import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { screenCodeIssue, SCREEN_SOLUTION_STYLE } from "./screen-policy.js";
import { Store } from "./store.js";

const sequential = `def total_absolute(values):
    total = 0
    for value in values:
        if value < 0:
            total = total - value
        else:
            total = total + value
    return total
`;

test("explicit loops and conditions remain valid with import words inside data", () => {
  assert.equal(screenCodeIssue(sequential), null);
  assert.equal(screenCodeIssue('def describe():\n    # import math is ordinary comment text\n    text = "from collections import Counter"\n    return text\n'), null);
});

test("interview solutions can use built-ins, comprehensions, and sorting keys", () => {
  const code = `def analyze(values):
    nonnegative = [value for value in values if value >= 0]
    return [sum(nonnegative), min(values, default=0), max(values, default=0), sorted(values, key=lambda value: -value)]
`;
  assert.equal(screenCodeIssue(code), null);
});

for (const code of [
  "import math\n",
  "from collections import Counter\n",
  "from collections import (\n    Counter,\n)\n",
  "def solve():\n    import math\n    return 1\n",
  "value = 1; import math\n",
  'module = __import__("math")\n',
  'value = f"{__import__(\'math\')}"\n',
  'exec("import math")\n',
  "def solve(values):\n    for value in values\n        return value\n",
]) {
  test(`imported, dynamically executed, or invalid code is rejected: ${code.split("\n")[0]}`, () => {
    assert.notEqual(screenCodeIssue(code), null);
  });
}

test("old solution history stays on disk but cannot appear as a current-style solution", async t => {
  const directory = await mkdtemp(join(tmpdir(), "ghst-style-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await new Store(directory).init();
  await store.update(state => {
    state.sessions[0].codeSolutions = [
      { id: "old", problemKey: "problem-old", title: "Old", code: "import math\n", createdAt: "2026-01-01T00:00:00Z" },
      { id: "current", problemKey: "problem-current", title: "Current", code: sequential, style: SCREEN_SOLUTION_STYLE, createdAt: "2026-01-02T00:00:00Z" },
    ];
  });
  const restored = await new Store(directory).init();
  assert.deepEqual(restored.state.sessions[0].codeSolutions.map(item => item.id), ["old", "current"]);
  const visible = restored.publicState().sessions[0].codeSolutions;
  assert.deepEqual(visible.map(item => item.id), ["current"]);
  assert.equal(visible[0].code, sequential);
});
