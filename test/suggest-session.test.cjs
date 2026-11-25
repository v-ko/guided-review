"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Session } = require("../out/src/suggest-session.js");
const { decodePageMessage } = require("../out/src/suggest-protocol.js");
const { renderMarkdown } = require("../out/src/suggest-render.js");

test("HTML fences load local content inertly and report invalid or unavailable embeds", async () => {
  const source = "<button>Play</button><script>window.play = true</script>";
  const context = {
    documentPath: "/workspace/planning/repair.md",
    allowed: async () => false,
    htmlSource: async (src) => {
      if (src !== "./animation.html") throw new Error("File not in workspace.");
      return { content: source, base: "https://resource.test/planning/" };
    },
  };
  const fence = (value) => "```review-html\n" + JSON.stringify(value) + "\n```";
  const valid = {
    src: "./animation.html",
    title: 'Replay "rename"',
    height: 360,
  };
  for (const approvable of [true, false]) {
    // Both the document and a proposed block get inert markup; the webview runs it.
    const { html } = await renderMarkdown(fence(valid), context, approvable);
    assert.match(html, /data-embed-action="reload"/);
    assert.match(html, /data-embed-height="360"/);
    assert.match(html, /data-embed-title="Replay &quot;rename&quot;"/);
    assert.match(html, /&lt;script&gt;window.play = true&lt;\/script&gt;/);
    assert.match(html, /data-embed-base="https:\/\/resource.test\/planning\/"/);
    assert.doesNotMatch(html, /<iframe|<script/);
  }
  // Invalid metadata and failed file resolution stay visible, not executable.
  for (const value of [
    { ...valid, height: 119 },
    { ...valid, height: 1201 },
    { ...valid, src: "../outside.html" },
    { ...valid, sandbox: "allow-same-origin" },
  ]) {
    const { html } = await renderMarkdown(fence(value), context, true);
    assert.match(html, /Unable to load interactive HTML/);
    assert.doesNotMatch(html, /data-embed-html=/);
  }
  // File changes invalidate the identity; ordinary rerenders do not.
  const first = await renderMarkdown(fence(valid), context, true);
  assert.equal(
    (await renderMarkdown(fence(valid), context, true)).html,
    first.html,
  );
  const changed = await renderMarkdown(
    fence(valid),
    {
      ...context,
      htmlSource: async () => ({
        content: source + "<p>Updated</p>",
        base: "https://resource.test/planning/",
      }),
    },
    true,
  );
  assert.notEqual(
    changed.html.match(/data-embed-key="([^"]+)"/)[1],
    first.html.match(/data-embed-key="([^"]+)"/)[1],
  );
});

test("workspace images render in documents and proposals without enabling arbitrary sources", async () => {
  const source =
    '![**Lost rename**](history-diagrams/lost-update.svg "Replay")\n\n' +
    "![Remote](https://example.com/tracker.svg)\n\n<script>bad()</script>";
  const context = {
    documentPath: "/workspace/planning/repair.md",
    allowed: async () => false,
    imageUri: async (source) =>
      source === "history-diagrams/lost-update.svg"
        ? "https://workspace.vscode-resource.test/lost-update.svg?x=1&y=2"
        : undefined,
  };
  for (const approvable of [true, false]) {
    const { html } = await renderMarkdown(source, context, approvable);
    assert.match(
      html,
      /<img src="https:\/\/workspace\.vscode-resource\.test\/lost-update\.svg\?x=1&amp;y=2" alt="Lost rename" title="Replay">/,
    );
    assert.match(html, /\[Image unavailable: Remote\]/);
    assert.doesNotMatch(html, /<script>|<img[^>]+example\.com/);
  }
});

test("structural rows survive reload and render safely; legacy source edits stay unappliable", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "guided-review-rows-"));
  const documents = {
    render: async (markdown, documentPath, approvable, operation) =>
      (
        await renderMarkdown(
          markdown,
          { documentPath, allowed: async () => false },
          approvable,
          operation,
        )
      ).html,
    outdated: async () => [],
    unsaved: () => false,
  };
  const session = new Session(dir, documents);
  t.after(async () => {
    session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await session.start();
  const row = "| Session | Store | Similar responsibilities |";
  const source =
    "| GR | Sivkit | Comparison |\n| --- | --- | --- |\n" + row + "\n";
  await fs.writeFile(session.documentPath, source);
  const replacement =
    "| **Queue** | `a\\|b` | <script>bad()</script> |\n| [Link](https://example.com) | ![img](https://example.com/x.png) | More |";

  // Invalid rows are refused before saving; acceptance never gets a disguised paragraph.
  const rejected = await session.add([
    {
      replacement: "ordinary paragraph",
      anchor: "Session",
      operation: "insert-table-rows",
    },
    {
      replacement: "| a | b |\n| c |",
      anchor: "Session",
      operation: "insert-table-rows",
    },
    {
      replacement: "| a | b |\n| --- | --- |",
      anchor: "Session",
      operation: "insert-table-rows",
    },
    {
      replacement: "| a | b |\r| --- | --- |\r| c | d | HIDDEN |",
      operation: "insert-table-rows",
      anchor: "Session",
    },
  ]);
  assert.equal(rejected.rejected.length, 4);
  assert.ok(
    rejected.rejected.every(({ problems }) =>
      problems.join().includes("insert-table-rows"),
    ),
  );
  assert.deepEqual(await session.list(), []);
  assert.deepEqual(
    await session.add([
      { operation: "insert-table-rows", anchor: "Session", replacement },
    ]),
    { added: ["s1"], rejected: [] },
  );
  session.close();

  // Reload preserves source, metadata and row-only rendering with the normal safety rules.
  const restored = new Session(dir, documents);
  t.after(() => restored.close());
  await restored.start();
  const [saved] = await restored.list({ includeContent: true });
  assert.equal(saved.replacement, replacement);
  assert.equal(saved.operation, "insert-table-rows");
  const view = await restored.view();
  const html = view.suggestions[0].html;
  assert.equal((html.match(/<tr>/g) ?? []).length, 2);
  assert.equal((html.match(/<td>/g) ?? []).length, 6);
  assert.doesNotMatch(html, /<thead>|<th>|<script>|<img /);
  assert.match(html, /<strong>Queue<\/strong>/);
  assert.match(html, /<code>a\|b<\/code>/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(
    html,
    /<a class="document-link" href="https:\/\/example\.com" data-href="https:\/\/example\.com" title="https:\/\/example\.com">Link<\/a>/,
  );

  // Accept inserts only the exact proposed bytes and produces a single valid document table.
  assert.equal(await restored.accept("s1", view.fingerprint), undefined);
  assert.equal(
    await restored.readDocument(),
    source.replace(row, row + "\n" + replacement),
  );
  const accepted = await restored.view();
  assert.equal((accepted.document.match(/<table(?: |>)/g) ?? []).length, 1);
  assert.equal((accepted.document.match(/<tr(?: |>)/g) ?? []).length, 4);

  // A proposal saved by the old API stays inspectable, but cannot become a block edit on reload.
  restored.close();
  await fs.writeFile(
    path.join(dir, "suggestions.json"),
    JSON.stringify({
      nextId: 3,
      suggestions: [
        {
          id: "s2",
          mode: "literal",
          after: row,
          replacement: "\n| Old | Row | Proposal |",
          preview: "tableRows",
        },
      ],
    }),
  );
  const legacy = new Session(dir, documents);
  t.after(() => legacy.close());
  await legacy.start();
  const [old] = await legacy.list({ includeContent: true });
  assert.match(old.problems.join(), /Legacy proposal/);
  assert.match(old.replacement, /Old/);
  const before = await legacy.readDocument();
  assert.match(
    await legacy.accept("s2", (await legacy.view()).fingerprint),
    /Legacy proposal/,
  );
  assert.equal(await legacy.readDocument(), before);
  await legacy.remove(["s2"]);
  assert.deepEqual(await legacy.list(), []);
});

test("pending suggestions can be recovered with exact Markdown and inspected without mutation", async (t) => {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "guided-review-inspect-"),
  );
  const documents = {
    render: async (markdown) => markdown,
    outdated: async () => [],
    unsaved: () => false,
  };
  const session = new Session(dir, documents);
  t.after(async () => {
    session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await session.start();
  await fs.writeFile(session.documentPath, "Notes.\n");
  const replacement =
    "## Exact Markdown\n\n```ts\nconst value = '<tag>';\n```\n";
  await session.add([{ replacement }, { replacement: "Another proposal." }]);

  // Recover persisted proposals, keeping exact source rather than rendered HTML.
  const restored = new Session(dir, documents);
  await restored.start();
  t.after(() => restored.close());
  const before = await restored.view();
  const full = await restored.list({ includeContent: true });
  assert.equal(full[0].replacement, replacement.trim());
  assert.deepEqual(
    await restored.list({ ids: ["s2", "s1"], includeContent: true }),
    full,
  );
  assert.deepEqual(await restored.list({ ids: ["s1"], includeContent: true }), [
    full[0],
  ]);
  assert.deepEqual(await restored.list({ ids: [] }), []);
  await assert.rejects(
    restored.list({ ids: ["s1", "missing"] }),
    /Unknown suggestion ids: missing/,
  );

  // Compact and full results agree except for content; neither affects acceptance.
  assert.deepEqual(
    await restored.list(),
    full.map(({ replacement, ...summary }) => summary),
  );
  assert.equal((await restored.view()).fingerprint, before.fingerprint);
  assert.equal(await restored.accept("s1", before.fingerprint), undefined);
  assert.match(await restored.readDocument(), /const value = '<tag>';/);
  await assert.rejects(
    restored.list({ ids: ["s1"] }),
    /Unknown suggestion ids/,
  );
});

test("reader requests can be answered with comments or suggestions without changing the document", async (t) => {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "guided-review-comments-"),
  );
  const documents = {
    render: async (markdown) => markdown,
    outdated: async () => [],
    unsaved: () => false,
  };
  const session = new Session(dir, documents);
  t.after(async () => {
    session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await session.start();
  await fs.writeFile(session.documentPath, "Notes.\n");
  await session.add([{ replacement: "More notes." }]);
  const before = await session.view();
  await session.accept("s1", before.fingerprint);
  await session.add([{ replacement: "Keep this suggestion." }]);

  // The same request includes selection and suggestion feedback whichever answer the agent chooses.
  const request = decodePageMessage({
    type: "request",
    id: "c1",
    text: "Why?",
    call: 2,
    selection: { text: "Notes.", source: "document" },
    declined: ["s2"],
  });
  const waiting = session.wait("comment", 30_000);
  await session.request(request);
  assert.deepEqual(await waiting, [
    { type: "suggestion.accepted", id: "s1" },
    {
      type: "suggestion.declined",
      suggestion: { id: "s2", replacement: "Keep this suggestion." },
    },
    {
      type: "reader.request",
      text: "Why?",
      selection: { text: "Notes.", source: "document" },
    },
  ]);
  const document = await session.readDocument();
  const suggestions = await session.list();
  assert.equal(await session.readComment(), null);
  await assert.rejects(session.addComment(" "), /needs text/);
  const firstComment = await session.addComment("**Because.**");
  assert.deepEqual(await session.readComment(), firstComment);
  assert.equal(firstComment.markdown, "**Because.**");
  assert.equal((await session.view()).comment.html, "**Because.**");
  assert.equal(await session.readDocument(), document);
  assert.deepEqual(await session.list(), suggestions);

  // Another request can receive suggestions instead; only a new reply replaces the bubble.
  await session.request({ type: "request", id: "c2", text: "And then?" });
  await session.wait("next-comment", 100);
  await session.add([{ replacement: "Then we continue." }]);
  assert.equal((await session.view()).comment.html, "**Because.**");
  const nextComment = session.addComment("Then we continue.");
  const recovered = await session.readComment();
  assert.deepEqual(recovered, await nextComment);
  assert.notEqual(recovered.revision, firstComment.revision);
  const savedComment = (await session.view()).comment;
  const restored = new Session(dir, documents);
  await restored.start();
  try {
    assert.deepEqual((await restored.view()).comment, savedComment);
    assert.deepEqual(await restored.readComment(), recovered);
  } finally {
    restored.close();
  }

  // Withdrawal still uses internal delivery IDs and leaves the last reply intact.
  await session.request({ type: "request", id: "c3", text: "Never mind." });
  await session.withdraw("c3");
  assert.equal(session.status().pending, undefined);
  assert.deepEqual((await session.view()).comment, savedComment);
});

test("accepts and declines ride on the reader's request, which wakes a pending wait", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "layout-suggest-"));
  const outdated = [];
  let unsaved = false;
  const session = new Session(path.join(dir, "notes"), {
    render: async (markdown, _path, approvable) =>
      `${approvable ? "doc" : "card"}:${markdown}`,
    outdated: async () => outdated,
    unsaved: () => unsaved,
  });
  t.after(async () => {
    session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await session.start();
  assert.equal(session.name, "notes");
  await fs.writeFile(session.documentPath, "Intro. First, second and third.\n");
  assert.deepEqual(await session.wait(1, 10), []);

  // Valid suggestions are stored newest first; a broken anchor is rejected.
  assert.deepEqual(
    await session.add([{ replacement: "# Notes", anchor: "Missing." }]),
    {
      added: [],
      rejected: [{ index: 0, problems: ['anchor not found: "Missing."'] }],
    },
  );
  assert.deepEqual(await session.add([{ replacement: "End." }]), {
    added: ["s1"],
    rejected: [],
  });
  await session.add([
    { replacement: "- First\n- second\n- third", from: "First", to: "third." },
    { replacement: "## Intro", anchor: "Intro." },
  ]);
  assert.deepEqual(
    (await session.list()).map((s) => s.id),
    ["s2", "s3", "s1"],
  );
  assert.deepEqual(await session.remove(["s3", "s9"]), {
    removed: ["s3"],
    unknown: ["s9"],
  });

  // The page gets the document and cards rendered apart; the timed-out wait left no agent.
  const view = await session.view();
  assert.equal(view.document, "doc:Intro. First, second and third.\n");
  assert.deepEqual(
    view.suggestions.map((s) => [s.id, s.html]),
    [
      ["s2", "card:- First\n- second\n- third"],
      ["s1", "card:End."],
    ],
  );
  assert.equal(session.status().agent, "away");

  // Accepting checks the rendered view and applies the suggestion without waking the agent.
  assert.match(await session.accept("s2", "old"), /changed since/);
  assert.equal(await session.accept("s2", view.fingerprint), undefined);
  assert.equal(
    await fs.readFile(session.documentPath, "utf8"),
    "Intro.\n\n- First\n- second\n- third\n",
  );
  assert.deepEqual(await session.wait(2, 10), []);

  // A request reports the accept, the declines and outdated code blocks since the last one.
  const pending = session.wait(3, 30_000);
  assert.equal(session.status().agent, "listening");
  outdated.push({ id: "parse", file: "src/cli.ts", problems: ["No match."] });
  assert.equal(
    await session.request({
      type: "request",
      id: "r1",
      text: "Split this",
      selection: { text: "second", source: "document" },
      selected: "s2",
      declined: ["s1"],
    }),
    undefined,
  );
  assert.deepEqual(await pending, [
    { type: "suggestion.accepted", id: "s2" },
    {
      type: "suggestion.declined",
      suggestion: { id: "s1", replacement: "End." },
    },
    {
      type: "blocks.outdated",
      blocks: [{ id: "parse", file: "src/cli.ts", problems: ["No match."] }],
    },
    {
      type: "reader.request",
      text: "Split this",
      selection: { text: "second", source: "document" },
      selected: "s2",
    },
  ]);
  outdated.length = 0;
  assert.deepEqual(await session.list(), []);
  assert.deepEqual(
    [session.status().agent, session.status().delivered],
    ["working", "r1"],
  );

  // Without a waiting agent, one request stays queued until withdrawn.
  await session.request({ type: "request", id: "r3", text: "Later" });
  assert.match(
    await session.request({ type: "request", id: "r4" }),
    /Another request/,
  );
  assert.equal(session.status().pending.text, "Later");
  assert.equal(await session.withdraw("r3"), undefined);
  assert.equal(await session.withdraw("r3"), "No such request.");
  assert.deepEqual(await session.wait(4, 10), []);

  // Once delivered, a request cannot be withdrawn; a cancelled wait does not consume the next one.
  await session.request({ type: "request", id: "r5" });
  assert.deepEqual(await session.wait(5, 10), [{ type: "reader.request" }]);
  assert.match(await session.withdraw("r5"), /already picked up/);
  const cancelled = session.wait(6, 30_000);
  session.cancel(6);
  assert.deepEqual(await cancelled, []);

  // The session can work on an existing Markdown file, editing it in place.
  const notes = path.join(dir, "plan.md");
  await fs.writeFile(notes, "Plan.\n");
  assert.match(await session.setDocument("plan.md"), /absolute path/);
  assert.equal(await session.setDocument(notes), undefined);
  assert.equal(session.documentPath, await fs.realpath(notes));
  await session.add([{ replacement: "# Plan", from: "Plan.", to: "Plan." }]);
  const notesView = await session.view();
  // Unsaved changes in an editor block the write.
  unsaved = true;
  assert.match(
    await session.accept(notesView.suggestions[0].id, notesView.fingerprint),
    /unsaved/,
  );
  assert.equal(await fs.readFile(notes, "utf8"), "Plan.\n");
  unsaved = false;
  await session.accept(notesView.suggestions[0].id, notesView.fingerprint);
  assert.equal(await fs.readFile(notes, "utf8"), "# Plan\n");

  // A restarted session finds its document again.
  const again = new Session(session.dir, session.documents);
  await again.start();
  again.close();
  assert.equal(again.documentPath, await fs.realpath(notes));
});

test("safe links render as anchors, unsafe schemes stay inert, and openLink decodes", async () => {
  const source =
    '[Docs](https://example.com/docs "Guide") ' +
    "[Local](./spec.md:42) " +
    "[Bare](spec.md:42:5) " +
    "[Section](#overview) " +
    "[Cmd](command:workbench.action.quit) " +
    "[Bad](javascript:alert(1)) " +
    "[Proto](//evil.example/x)";
  const context = {
    documentPath: "/workspace/planning/repair.md",
    allowed: async () => false,
  };
  const { html } = await renderMarkdown(source, context, true);
  assert.match(
    html,
    /<a class="document-link" href="https:\/\/example\.com\/docs" data-href="https:\/\/example\.com\/docs" title="Guide">Docs<\/a>/,
  );
  assert.match(
    html,
    /<a class="document-link" href="\.\/spec\.md:42" data-href="\.\/spec\.md:42" title="\.\/spec\.md:42">Local<\/a>/,
  );
  assert.match(
    html,
    /<a class="document-link" href="spec\.md:42:5" data-href="spec\.md:42:5" title="spec\.md:42:5">Bare<\/a>/,
  );
  assert.match(
    html,
    /<a class="document-link" href="#overview" data-href="#overview" title="#overview">Section<\/a>/,
  );
  assert.match(html, /<span class="document-link">Cmd<\/span>/);
  assert.match(html, /<span class="document-link">Proto<\/span>/);
  assert.doesNotMatch(html, /<a[^>]+javascript:|<a[^>]+command:/);

  assert.deepEqual(
    decodePageMessage({ type: "openLink", href: " ./spec.md:42 ", call: 7 }),
    { type: "openLink", href: "./spec.md:42", call: 7 },
  );
  assert.deepEqual(
    decodePageMessage({ type: "openLink", href: "   ", call: 8 }),
    { type: "malformed", call: 8 },
  );
  assert.deepEqual(
    decodePageMessage({
      type: "sourceLine",
      block: "demo",
      side: "new",
      line: 10,
      call: 9,
    }),
    { type: "sourceLine", block: "demo", side: "new", line: 10, call: 9 },
  );
  assert.deepEqual(
    decodePageMessage({
      type: "sourceLine",
      block: "demo",
      side: "new",
      line: 0,
      call: 10,
    }),
    { type: "malformed", call: 10 },
  );
});

test("runtime anchor tracking shifts across edits, emits ambiguity/breakage events, and supports ordering + move", async (t) => {
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "guided-review-tracking-"),
  );
  const documents = {
    render: async (markdown) => markdown,
    outdated: async () => [],
    unsaved: () => false,
  };
  const session = new Session(dir, documents);
  t.after(async () => {
    session.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  await session.start();
  await fs.writeFile(
    session.documentPath,
    "# Title\n\nAlpha section.\n\nTarget block.\n\nOmega section.\n",
  );

  // Add at specific indices and reorder with move().
  await session.add([
    {
      operation: "insert-block",
      anchor: "Alpha section.",
      place: "after",
      replacement: "Target block.",
    },
    {
      operation: "insert-block",
      anchor: "Target block.",
      place: "after",
      replacement: "After original target.",
    },
  ]);
  await session.add(
    [
      {
        operation: "move",
        from: "Omega section.",
        to: "Omega section.",
        anchor: "# Title",
        place: "after",
      },
    ],
    1,
  );
  assert.deepEqual(
    (await session.list()).map((s) => s.id),
    ["s1", "s3", "s2"],
  );
  assert.deepEqual(await session.move(["s2"], 0), {
    order: ["s2", "s1", "s3"],
  });
  assert.deepEqual(await session.move(["s1", "s3"], 0), {
    order: ["s1", "s3", "s2"],
  });

  // Accepting s1 inserts a duplicate "Target block." before the original one.
  // s2's tracked position shifts cleanly and remains appliable, while anchor.ambiguous is buffered.
  const v1 = await session.view();
  assert.equal(
    v1.suggestions.find((s) => s.id === "s3").destination.place,
    "after",
  );
  assert.equal(await session.accept("s1", v1.fingerprint), undefined);
  assert.deepEqual((await session.list({ ids: ["s2"] }))[0].problems, []);

  // Flush the session event stream on Send: both accepted and anchor.ambiguous arrive.
  await session.request({
    type: "request",
    id: "req-1",
    text: "Check ambiguity",
  });
  const events1 = await session.wait("w1", 100);
  assert.deepEqual(events1, [
    { type: "suggestion.accepted", id: "s1" },
    { type: "anchor.ambiguous", id: "s2", field: "anchor", matches: 2 },
    { type: "reader.request", text: "Check ambiguity" },
  ]);

  // s2 still applies at the ORIGINAL "Target block." (the second occurrence), not the newly inserted one.
  const v2 = await session.view();
  assert.equal(await session.accept("s2", v2.fingerprint), undefined);
  const afterS2 = await session.readDocument();
  const secondTarget = afterS2.lastIndexOf("Target block.");
  assert.ok(afterS2.indexOf("After original target.") > secondTarget);

  // Move suggestion s3 relocates "Omega section." right after "# Title".
  const v3 = await session.view();
  assert.equal(await session.accept("s3", v3.fingerprint), undefined);
  const afterMove = await session.readDocument();
  assert.ok(
    afterMove.indexOf("Omega section.") < afterMove.indexOf("Alpha section."),
  );

  // An external edit overlapping a pending suggestion breaks it and emits anchor.broken on Send.
  await session.add([
    {
      operation: "replace",
      from: "Alpha section.",
      to: "Alpha section.",
      replacement: "Updated alpha.",
    },
  ]);
  await fs.writeFile(
    session.documentPath,
    afterMove.replace("Alpha section.", "Completely rewritten."),
  );
  await session.request({ type: "request", id: "req-2" });
  const events2 = await session.wait("w2", 100);
  assert.ok(events2.some((e) => e.type === "anchor.broken" && e.id === "s4"));
});
