"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  checkSuggestion,
  resolve,
  applySuggestion,
} = require("../out/src/suggestions.js");
const { renderMarkdown } = require("../out/src/suggest-render.js");

const document = `Let Pamet suggest things to me. Only structural changes are allowed - sections, bullet points, splitting into notes.

The final version is on the left, suggestions on the right.`;

function accept(text, suggestion) {
  const { span, problems } = resolve(text, suggestion);
  assert.deepEqual(problems, []);
  return applySuggestion(text, span);
}

test("structural replacements protect fences and approval pairs without reprinting other blocks", () => {
  const source = "**bold**\n\n```ts\nconst x = 1;\n```\n";
  // An insertion anchored inside a fence belongs outside it.
  const inserted = accept(source, {
    operation: "insert-block",
    anchor: "const x = 1;",
    place: "after",
    replacement: "Next paragraph.",
  });
  assert.equal(inserted, source.slice(0, -1) + "\n\nNext paragraph.\n");
  // A quote within a short example replaces the entire fenced example.
  assert.equal(
    accept(source, {
      operation: "replace",
      from: "const x = 1;",
      to: "const x = 1;",
      replacement: "```ts\nconst y = 2;\n```",
    }),
    "**bold**\n\n```ts\nconst y = 2;\n```\n",
  );
  const approved =
    "Intro.\n\n```review-diff\nreference\n```\n```diff\n+recorded\n```\n\nEnd.\n";
  assert.equal(
    accept(approved, {
      operation: "replace",
      from: "reference",
      to: "reference",
      replacement: "New reference.",
    }),
    "Intro.\n\nNew reference.\n\nEnd.\n",
  );
  assert.equal(
    accept("Intro.\n```ts\nexample\n```\nOutro.", {
      operation: "replace",
      from: "example",
      to: "example",
      replacement: "Summary.",
    }),
    "Intro.\n\nSummary.\n\nOutro.",
  );
  assert.equal(
    accept("First.\r\n", {
      operation: "insert-block",
      replacement: "Inserted.",
    }),
    "First.\r\n\r\nInserted.\r\n",
  );
  assert.equal(
    accept("Keep prefix. Target start.\n\nTarget end. Keep suffix.", {
      operation: "replace",
      from: "Target start.",
      to: "Target end.",
      replacement: "Updated.",
    }),
    "Keep prefix. Updated. Keep suffix.",
  );
  // Explicit operations refuse an ambiguous end instead of choosing one.
  assert.match(
    resolve("start end end", {
      operation: "replace",
      from: "start",
      to: "end",
    }).problems.join(),
    /to occurs 2 times/,
  );
  assert.match(
    resolve(source, {
      mode: "literal",
      after: "bold",
      replacement: "x",
    }).problems.join(),
    /Legacy proposal/,
  );
});

test("tool input is validated, reporting every problem", () => {
  assert.deepEqual(
    checkSuggestion({ replacement: "- a\n", from: "x", to: "y" }),
    {
      input: { replacement: "- a", from: "x", to: "y" },
      problems: [],
    },
  );
  assert.deepEqual(
    checkSuggestion({ replacement: "", from: "x", anchor: "z", title: "t" })
      .problems,
    [
      "Unknown field title.",
      "replacement must be a non-empty string.",
      "from and to go together.",
      "replace uses from/to, not anchor.",
    ],
  );
  assert.deepEqual(
    checkSuggestion({ replacement: "b", from: "x", to: "y", kind: "edit" }),
    {
      input: { replacement: "b", from: "x", to: "y", kind: "edit" },
      problems: [],
    },
  );
  // layout is the default and is not stored.
  assert.deepEqual(
    checkSuggestion({ replacement: "b", kind: "layout" }).input,
    { replacement: "b" },
  );
  assert.deepEqual(
    checkSuggestion({ replacement: "b", kind: "edit" }).problems,
    ["An edit needs replace with from/to."],
  );
  assert.deepEqual(
    checkSuggestion({ replacement: "b", kind: "fix" }).problems,
    ["kind must be layout or edit."],
  );
  assert.deepEqual(
    checkSuggestion({ replacement: "b", mode: "literal", preview: "tableRows" })
      .problems,
    ["Unknown field mode.", "Unknown field preview."],
  );
  // Move rejects replacement and accepts from/to + anchor + place.
  assert.deepEqual(
    checkSuggestion({
      operation: "move",
      from: "a",
      to: "b",
      anchor: "c",
      place: "before",
    }),
    {
      input: {
        operation: "move",
        from: "a",
        to: "b",
        anchor: "c",
        place: "before",
      },
      problems: [],
    },
  );
  assert.match(
    checkSuggestion({
      operation: "move",
      from: "a",
      to: "b",
      replacement: "nope",
    }).problems.join(),
    /move does not take replacement/,
  );
});

test("structural insertions keep table rows and list siblings in their containers", () => {
  const table =
    "| Name | Meaning |\r\n| --- | --- |\r\n| Queue | Pending |\r\n\r\nEnd.\r\n";
  const row = {
    operation: "insert-table-rows",
    anchor: "Name",
    place: "after",
    replacement: "| Store | Saved |",
  };
  const inserted = accept(table, row);
  assert.equal(
    inserted,
    table.replace("| --- | --- |", "| --- | --- |\r\n| Store | Saved |"),
  );
  assert.deepEqual(resolve(table, row).span.target, {
    startLine: 0,
    endLine: 1,
    structural: true,
    place: "after",
  });
  assert.equal(
    accept(inserted, { ...row, anchor: "Queue" }),
    inserted.replace(
      "| Queue | Pending |",
      "| Queue | Pending |\r\n| Store | Saved |",
    ),
  );
  // Insert table row before a body row works; before the header row is rejected.
  assert.equal(
    accept(table, {
      operation: "insert-table-rows",
      anchor: "Queue",
      place: "before",
      replacement: "| First | Row |",
    }),
    table.replace(
      "| Queue | Pending |",
      "| First | Row |\r\n| Queue | Pending |",
    ),
  );
  assert.match(
    resolve(table, {
      operation: "insert-table-rows",
      anchor: "Name",
      place: "before",
      replacement: "| First | Row |",
    }).problems.join(),
    /before the header row/,
  );
  assert.match(
    resolve(table, {
      ...row,
      replacement: "| Too | Many | Cells |",
    }).problems.join(),
    /2 columns/,
  );

  // Insert after/before the parent and its children, using its markers rather than the payload's.
  const list = "Intro.\n\n3) Parent\n   - Child\n4) Next\n\nEnd.\n";
  const siblings = {
    operation: "insert-list-items",
    anchor: "Parent",
    place: "after",
    replacement: "- Added\n- Another",
  };
  assert.equal(
    accept(list, siblings),
    list.replace("   - Child", "   - Child\n4) Added\n5) Another"),
  );
  assert.equal(
    accept(list, {
      operation: "insert-list-items",
      anchor: "Parent",
      place: "before",
      replacement: "- Before",
    }),
    list.replace("3) Parent", "3) Before\n3) Parent"),
  );
  assert.equal(
    accept(list, {
      ...siblings,
      anchor: "Child",
      replacement: "1. Nested sibling",
    }),
    list.replace("   - Child", "   - Child\n   - Nested sibling"),
  );
  assert.match(
    resolve(list, {
      ...siblings,
      replacement: "- Parent\n  - Nested",
    }).problems.join(),
    /single-line sibling/,
  );
  assert.match(
    resolve("> - Quoted\n", { ...siblings, anchor: "Quoted" }).problems.join(),
    /outside block quotes/,
  );
  assert.match(
    resolve("- - Inner\n  - Next\n- Outer\n", {
      ...siblings,
      anchor: "Inner",
    }).problems.join(),
    /Same-line nested list targets/,
  );
});

test("replacements, insertions and appends keep blocks apart", () => {
  // A block replacement takes the covered sentences out of their paragraph.
  const listed = accept(document, {
    replacement:
      "Allowed changes:\n\n- Sections\n- Bullet points\n- Splitting into notes",
    from: "Only structural",
    to: "splitting into notes.",
  });
  assert.equal(
    listed,
    `Let Pamet suggest things to me.

Allowed changes:

- Sections
- Bullet points
- Splitting into notes

The final version is on the left, suggestions on the right.`,
  );
  // Once applied, the old span is gone from the document.
  assert.match(
    resolve(listed, {
      replacement: "x",
      from: "Only structural",
      to: "notes.",
    }).problems.join(),
    /from not found/,
  );

  // An insertion after/before an anchor becomes its own block; an inline replacement stays inline.
  const inserted = accept("Intro. End.", {
    replacement: "## Middle",
    anchor: "Intro.",
    place: "after",
  });
  assert.equal(inserted, "Intro.\n\n## Middle\n\nEnd.");
  assert.equal(
    accept("Intro.\n\nEnd.", {
      replacement: "## Preamble",
      anchor: "",
      place: "before",
    }),
    "## Preamble\n\nIntro.\n\nEnd.",
  );
  assert.equal(
    accept(inserted, { replacement: "Start.", from: "Intro.", to: "Intro." }),
    "Start.\n\n## Middle\n\nEnd.",
  );

  // Empty/omitted anchor appends (place: "after") or prepends (place: "before"), also on an empty document.
  assert.equal(accept("", { replacement: "# Notes" }), "# Notes");
  assert.equal(
    accept("Text.\n", { replacement: "- item" }),
    "Text.\n\n- item\n",
  );

  // Inside a list, regrouping nested items keeps their indent and line breaks.
  const list = "|| Buffers\n  - One\n  - Two\n  - Three\n\n\nBuffer:\n";
  const { input } = checkSuggestion({
    replacement: "  - Group:\n    - One\n    - Two\n  - Three",
    from: "One",
    to: "Three",
  });
  assert.equal(
    accept(list, input),
    "|| Buffers\n  - Group:\n    - One\n    - Two\n  - Three\n\n\nBuffer:\n",
  );
  // An inserted item joins the list the same way.
  assert.equal(
    accept(list, {
      operation: "insert-list-items",
      replacement: "  - New",
      anchor: "Two",
    }),
    "|| Buffers\n  - One\n  - Two\n  - New\n  - Three\n\n\nBuffer:\n",
  );
});

test("spans take the Markdown markers and inline markup they cover", () => {
  const text = "## Goal\n\n- Audio from phone to desktop.\n- Second item.\n";
  // A bullet's whole text becomes a paragraph, without a stray marker.
  assert.equal(
    accept(text, {
      replacement: "Audio reaches the desktop.",
      from: "Audio",
      to: "desktop.",
    }),
    "## Goal\n\nAudio reaches the desktop.\n- Second item.\n",
  );
  // Same for a heading, and for a block replacement starting in a bullet.
  assert.equal(
    accept(text, { replacement: "**Goal**", from: "Goal", to: "Goal" }),
    "**Goal**\n\n- Audio from phone to desktop.\n- Second item.\n",
  );
  assert.equal(
    accept(text, {
      replacement: "### Audio\n\nPhone",
      from: "Audio",
      to: "phone",
    }),
    "## Goal\n\n### Audio\n\nPhone\n\nto desktop.\n- Second item.\n",
  );
  // An inline edit inside a bullet keeps the bullet.
  assert.equal(
    accept(text, { replacement: "**Audio**", from: "Audio", to: "Audio" }),
    "## Goal\n\n- **Audio** from phone to desktop.\n- Second item.\n",
  );

  // Anchors can match raw Markdown directly, and spans take inline markup they would cut through.
  const labels = "**ADRs:**\n\n**Tech:** WebRTC, XMPP.\n";
  assert.equal(
    accept(labels, { replacement: "## ADRs", from: "ADRs:", to: "ADRs:" }),
    "## ADRs\n\n**Tech:** WebRTC, XMPP.\n",
  );
  assert.equal(
    accept(labels, {
      replacement: "Tech: *WebRTC*",
      from: "**Tech:** WebRTC",
      to: "WebRTC",
    }),
    "**ADRs:**\n\nTech: *WebRTC*, XMPP.\n",
  );
  assert.equal(
    accept(labels, { replacement: "- One", anchor: "ADRs:" }),
    "**ADRs:**\n\n- One\n\n**Tech:** WebRTC, XMPP.\n",
  );

  // A span that cuts a code fence takes the whole block, so no lone fence opens a code block to the end.
  const diagram =
    "Intro.\n\n```mermaid\nflowchart LR\n  a --> b\n```\n\n## Next\n";
  assert.equal(
    accept(diagram, {
      replacement: "Overview.",
      from: "Intro.",
      to: "a --> b",
    }),
    "Overview.\n\n## Next\n",
  );
  assert.equal(
    accept(diagram, { replacement: "## Graph", from: "a --> b", to: "Next" }),
    "Intro.\n\n## Graph\n",
  );
  // Replacements inside a fence take the whole example; insertions go before/after it.
  assert.equal(
    accept(diagram, {
      replacement: "```mermaid\nflowchart LR\n  a --> c\n```",
      from: "a --> b",
      to: "a --> b",
    }),
    "Intro.\n\n```mermaid\nflowchart LR\n  a --> c\n```\n\n## Next\n",
  );
  assert.equal(
    accept(diagram, { replacement: "- Note", anchor: "flowchart LR" }),
    "Intro.\n\n```mermaid\nflowchart LR\n  a --> b\n```\n\n- Note\n\n## Next\n",
  );
  assert.equal(
    accept(diagram, {
      replacement: "- Before diagram",
      anchor: "flowchart LR",
      place: "before",
    }),
    "Intro.\n\n- Before diagram\n\n```mermaid\nflowchart LR\n  a --> b\n```\n\n## Next\n",
  );
});

test("anchors must be unambiguous and the span covers the whole from anchor", () => {
  const text = "One. Two. Three. Four. One.";
  const covered = (suggestion) => {
    const { span } = resolve(text, { replacement: "x", ...suggestion });
    return span && text.slice(span.start, span.end);
  };
  assert.match(
    resolve(text, {
      replacement: "x",
      from: "One.",
      to: "Three.",
    }).problems.join(),
    /from occurs 2 times/,
  );
  assert.match(
    resolve(text, { anchor: "One." }).problems.join(),
    /anchor occurs 2 times/,
  );
  assert.match(
    resolve(text, { anchor: "Five." }).problems.join(),
    /anchor not found/,
  );
  assert.equal(covered({ from: "Two.", to: "Two." }), "Two.");
  assert.equal(covered({ from: "Three. Four.", to: "Three." }), undefined);
});

test("the page finds every matched snippet the host resolves, in rendered text", async () => {
  const { findQuote } = await import("../out/media/match.mjs");
  const source =
    "## Overview\n\nIntro with **bold words** and `code`.\n\n```\nFiles: `src/a.ts` (now in section 3), `b.json`.\n```\n";
  const { html } = await renderMarkdown(
    source,
    { documentPath: "/tmp/x.md", allowed: async () => false },
    false,
  );
  // The page indexes rendered text; host extracts matched plain-text snippets even for Markdown anchors.
  const rendered = html.replace(/<[^>]+>/g, "").replace(/&#96;/g, "`");
  for (const anchor of [
    "## Overview",
    "with **bold words** and `code`.",
    { regex: "with \\*\\*bold\\s+words\\*\\*" },
    "Files: `src/a.ts` (now in section 3), `b.json`.",
  ]) {
    const res = resolve(source, { anchor, replacement: "Note." });
    assert.ok(res.span, JSON.stringify(anchor));
    assert.ok(
      findQuote(rendered, res.span.matched.anchor, 0),
      JSON.stringify(anchor),
    );
  }
});

test("matching marks the longest shared word runs, deterministically and in order", async () => {
  const { matchText } = await import("../out/media/match.mjs");
  function pairs(source, target) {
    return matchText(source, target).map((m) => [
      source.slice(...m.source),
      target.slice(...m.target),
    ]);
  }
  // Punctuation and Markdown syntax inside a sentence do not break a run;
  // sentence ends and block breaks split it into separately coloured pieces.
  assert.deepEqual(
    pairs(
      "We may change only structural things - sections, bullets.",
      "## Allowed changes\n\nOnly structural things - sections:\n\n- Bullets",
    ),
    [
      [
        "only structural things - sections",
        "Only structural things - sections",
      ],
      ["bullets", "Bullets"],
    ],
  );
  // Moved text that would cross the earlier match stays unmarked.
  assert.deepEqual(
    pairs(
      "First comes the introduction. Then follow the details.",
      "Then follow the details.\n\nFirst comes the introduction.",
    ),
    [["First comes the introduction", "First comes the introduction"]],
  );
  // Single words count only when they are long enough to be specific.
  assert.deepEqual(pairs("We may go", "They may stop"), []);
  assert.deepEqual(pairs("many structural", "structural changes"), [
    ["structural", "structural"],
  ]);
});

test("edit diffs mark what changed, merging adjacent changes", async () => {
  const { diffText } = await import("../out/media/match.mjs");
  function parts(source, target) {
    const { removed, added } = diffText(source, target);
    return {
      removed: removed.map((r) => source.slice(...r)),
      added: added.map((r) => target.slice(...r)),
    };
  }
  assert.deepEqual(
    parts(
      "That mapping is an additional task, something convenient.",
      "This mapping is an independent task; something convenient.",
    ),
    {
      removed: ["That", "additional", ","],
      added: ["This", "independent", ";"],
    },
  );
  // Neighbouring changed words form one range; case changes count.
  assert.deepEqual(parts("a b c d", "a X Y d"), {
    removed: ["b c"],
    added: ["X Y"],
  });
  assert.deepEqual(parts("Same text", "same text"), {
    removed: ["Same"],
    added: ["same"],
  });
  assert.deepEqual(parts("one two", "one two"), { removed: [], added: [] });
});

test("markdown renders without raw HTML or remote images, keeping safe links and mermaid source", async () => {
  const { html } = await renderMarkdown(
    `# Title

<script>alert(1)</script> [link](https://example.com) ![img](https://example.com/x.png)

\`\`\`mermaid
graph TD; A-->B
\`\`\`
`,
    { documentPath: "/tmp/x.md", allowed: async () => false },
    false,
  );
  assert.match(html, /<h1>Title<\/h1>/);
  assert.doesNotMatch(html, /<script>|<img /);
  assert.match(html, /&lt;script&gt;/);
  assert.match(
    html,
    /<a class="document-link" href="https:\/\/example\.com" data-href="https:\/\/example\.com" title="https:\/\/example\.com">link<\/a>/,
  );
  assert.match(html, /<pre class="mermaid-source">graph TD; A--&gt;B\n<\/pre>/);
});

test("Markdown and regex anchors work, edits keep block markers, list appends stay tight, and move relocates blocks", () => {
  // 1. Anchors containing Markdown syntax and safe regexes resolve cleanly.
  const mdDoc =
    '- **Problem**: the full message.\n**Diagnostic**: "Run diagnostic" and the full problem list.\n\n' +
    "- Pamet: `HistoryAddon` with the engine and the `update` route.\n\n" +
    "Prose with snake_case and well-formed words.\n";
  assert.equal(
    accept(mdDoc, {
      operation: "replace",
      kind: "layout",
      from: '**Diagnostic**: "Run diagnostic"',
      to: "and the full problem list.",
      replacement: "Updated.",
    }),
    "- **Problem**: the full message.\nUpdated.\n\n" +
      "- Pamet: `HistoryAddon` with the engine and the `update` route.\n\n" +
      "Prose with snake_case and well-formed words.\n",
  );
  assert.equal(
    accept(mdDoc, {
      operation: "replace",
      kind: "edit",
      from: { regex: "`HistoryAddon`" },
      to: { regex: "`update` route\\." },
      replacement: "`HistoryEngine` with the `patch` route.",
    }),
    '- **Problem**: the full message.\n**Diagnostic**: "Run diagnostic" and the full problem list.\n\n' +
      "- Pamet: `HistoryEngine` with the `patch` route.\n\n" +
      "Prose with snake_case and well-formed words.\n",
  );

  // 2. Single-line edits preserve block markers unless the replacement supplies one.
  const headingDoc = "## Integrity patching\n\nBody.\n";
  assert.equal(
    accept(headingDoc, {
      operation: "replace",
      kind: "edit",
      from: "Integrity patching",
      to: "Integrity patching",
      replacement: "Integrity patching with informing the user",
    }),
    "## Integrity patching with informing the user\n\nBody.\n",
  );
  assert.equal(
    accept(headingDoc, {
      operation: "replace",
      kind: "edit",
      from: "Integrity patching",
      to: "Integrity patching",
      replacement: "### Integrity patching with informing the user",
    }),
    "### Integrity patching with informing the user\n\nBody.\n",
  );

  // 3. Cross-block replace from a list item into a paragraph does not delete earlier list items.
  const listAndPara =
    "- Item one.\n- Item two.\n- Tests: the models give the same data and hashes.\n\nEach step gets a functional test.\n";
  assert.equal(
    accept(listAndPara, {
      operation: "replace",
      kind: "layout",
      from: "give the same data and hashes.",
      to: "Each step gets a functional test.",
      replacement:
        "give the same data and hashes. Each step gets a functional test.",
    }),
    "- Item one.\n- Item two.\n- Tests: the models give the same data and hashes. Each step gets a functional test.\n",
  );

  // 4. Consecutive appended list blocks of the same marker join into one tight list.
  let appended = "It can be corrupted though in some cases, e.g.:\n";
  appended = accept(appended, {
    operation: "insert-block",
    replacement: "- A lost append\n- A duplicate append",
  });
  appended = accept(appended, {
    operation: "insert-block",
    replacement: "- A parity bug\n- A migration bug",
  });
  assert.equal(
    appended,
    "It can be corrupted though in some cases, e.g.:\n\n- A lost append\n- A duplicate append\n- A parity bug\n- A migration bug\n",
  );
  assert.equal(
    accept("- Item 1\n- Item 2\n\n", {
      operation: "insert-block",
      replacement: "- Item 3\n- Item 4",
    }),
    "- Item 1\n- Item 2\n- Item 3\n- Item 4\n\n",
  );
  assert.equal(
    accept("- Item 1\n  ```js\n  a\n\n  b\n  ```\n- Item 2\n\n\nNext.\n", {
      operation: "insert-block",
      anchor: "Item 2",
      replacement: "- Item 3",
    }),
    "- Item 1\n  ```js\n  a\n\n  b\n  ```\n- Item 2\n- Item 3\n\n\nNext.\n",
  );

  // 5. Move relocates blocks up, down, to start/end, and refuses moving a block into itself.
  const sections =
    "## First\n\nOne.\n\n## Second\n\nTwo.\n\n## Third\n\nThree.\n";
  assert.equal(
    accept(sections, {
      operation: "move",
      from: "## Third",
      to: "Three.",
      anchor: "## First",
      place: "before",
    }),
    "## Third\n\nThree.\n\n## First\n\nOne.\n\n## Second\n\nTwo.\n",
  );
  assert.equal(
    accept(sections, {
      operation: "move",
      from: "## First",
      to: "One.",
      anchor: "",
      place: "after",
    }),
    "## Second\n\nTwo.\n\n## Third\n\nThree.\n\n## First\n\nOne.\n",
  );
  assert.match(
    resolve(sections, {
      operation: "move",
      from: "## Second",
      to: "Two.",
      anchor: "Two.",
      place: "after",
    }).problems.join(),
    /relative to itself/,
  );
});
