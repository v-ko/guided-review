"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  validateSafeRegex,
  findAnchorMatches,
  diffTextEdits,
  rebaseSpan,
  rebaseTrackedAnchors,
} = require("../out/src/anchors.js");

test("safe regex subset accepts linear patterns and rejects ReDoS/disallowed constructs", () => {
  // Allowed: anchors, character classes, non-nested quantifiers, alternation, escaped literals, quantified non-capturing/named groups.
  assert.ok(validateSafeRegex("^##\\s+Overview$").regex);
  assert.ok(validateSafeRegex("foo(?:\\s+|-)bar\\d{1,3}").regex);
  assert.ok(validateSafeRegex("(?:foo|bar)+").regex);
  assert.ok(validateSafeRegex("(?<word>foo)?").regex);

  // Rejected: nested quantifiers, backreferences, lookarounds, excessive bounds, empty.
  assert.match(validateSafeRegex("(a+)+").problem, /nested quantifiers/);
  assert.match(validateSafeRegex("(a|b*)*").problem, /nested quantifiers/);
  assert.match(validateSafeRegex("(foo)\\1").problem, /backreferences/);
  assert.match(validateSafeRegex("(?=foo)bar").problem, /lookaround/);
  assert.match(validateSafeRegex("(?<=foo)bar").problem, /lookaround/);
  assert.match(validateSafeRegex("a{1,200}").problem, /quantifier bound/);
  assert.match(validateSafeRegex("").problem, /empty/);

  // Zero-length regex matches are ignored rather than looping infinitely.
  assert.deepEqual(findAnchorMatches("abc", { regex: "^" }).spans, []);
  assert.deepEqual(
    findAnchorMatches("# One\n## Two\n", { regex: "^##\\s+Two$" }).spans,
    [{ start: 6, end: 12 }],
  );
});

test("diffTextEdits and rebaseTrackedAnchors shift spans accurately and flag overlaps", () => {
  const before = "Alpha.\n\nTarget.\n\nOmega.\n";
  const after = "Alpha.\n\nInserted line.\n\nTarget.\n\nOmega.\n";
  const edits = diffTextEdits(before, after);
  const targetStart = before.indexOf("Target.");
  const targetSpan = {
    start: targetStart,
    end: targetStart + "Target.".length,
  };

  // Insertion before the span shifts it by the exact delta.
  const shifted = rebaseSpan(targetSpan, edits);
  assert.equal(after.slice(shifted.start, shifted.end), "Target.");

  // Edit overlapping the interior of a span marks tracked anchors broken.
  const corrupted = rebaseTrackedAnchors(
    { anchor: targetSpan },
    [{ start: targetStart + 2, end: targetStart + 4, newLength: 1 }],
    after,
  );
  assert.equal(corrupted.broken, true);

  // Boundary anchors follow document start/end across edits.
  const boundary = rebaseTrackedAnchors(
    {
      boundary: "end",
      anchor: { start: before.trimEnd().length, end: before.trimEnd().length },
    },
    edits,
    after,
  );
  assert.deepEqual(boundary.anchor, {
    start: after.trimEnd().length,
    end: after.trimEnd().length,
  });
});
