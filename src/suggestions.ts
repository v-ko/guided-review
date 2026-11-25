import MarkdownIt from "markdown-it";
import {
  findAnchorMatches,
  formatAnchor,
  isAnchor,
  isEmptyAnchor,
  uniqueAnchor,
  validateSafeRegex,
  type Anchor,
  type Place,
  type Span,
  type TextEdit,
  type TrackedAnchors,
} from "./anchors.js";

export type { Anchor, Place, Span, TextEdit, TrackedAnchors };

/**
 * layout restructures the text it covers and is shown by matching what it keeps;
 * edit rewords it and is shown as a word diff.
 */
export type SuggestionKind = "layout" | "edit";
export type SuggestionOperation =
  | "replace"
  | "insert-block"
  | "insert-list-items"
  | "insert-table-rows"
  | "move";

/**
 * An agent suggestion:
 * - replace: from + to + replacement
 * - insert-block / insert-list-items / insert-table-rows: anchor (empty = doc boundary) + place ("before"|"after") + replacement
 * - move: from + to + anchor (empty = doc boundary) + place ("before"|"after"), no replacement
 */
export interface SuggestionInput {
  replacement?: string;
  from?: Anchor;
  to?: Anchor;
  anchor?: Anchor;
  place?: Place;
  /** Absent means layout. */
  kind?: SuggestionKind;
  operation?: SuggestionOperation;
}

export interface Suggestion extends SuggestionInput {
  id: string;
  /** Runtime-resolved anchor positions, shifted as the document changes. */
  tracked?: TrackedAnchors;
  /** Retained only to expose legacy proposals as unappliable, never reinterpret them. */
  mode?: string;
  preview?: string;
  after?: string;
}

export interface TargetLocation {
  startLine: number;
  endLine: number;
  structural?: boolean;
  place?: Place;
  boundary?: "start" | "end";
}

export interface MatchedSnippets {
  from?: string;
  to?: string;
  anchor?: string;
}

export interface EditPlan extends Span {
  replacement: string;
  /** Zero-based source lines identifying the rendered target in the document. */
  target: TargetLocation;
  /** For move operations: destination location for arrow visualization and execution. */
  destination?: TargetLocation;
  /** Present for move operations; applySuggestion uses this to remove+insert cleanly. */
  move?: {
    source: Span;
    destAt: number;
    place: Place;
    boundary?: "start" | "end";
  };
  /** Plain-text snippets of matched spans so the webview can highlight Markdown/regex anchors. */
  matched?: MatchedSnippets;
}

export interface Resolution {
  span?: EditPlan;
  tracked?: TrackedAnchors;
  problems: string[];
}

export interface AppliedEdit {
  document: string;
  edits: TextEdit[];
}

const allowedFields = new Set([
  "replacement",
  "from",
  "to",
  "anchor",
  "place",
  "kind",
  "operation",
]);
const kinds: readonly string[] = ["layout", "edit"];
const places: readonly string[] = ["before", "after"];
const operations: readonly string[] = [
  "replace",
  "insert-block",
  "insert-list-items",
  "insert-table-rows",
  "move",
];

const md = new MarkdownIt({ html: false, linkify: false, breaks: false });

/** Parses headerless rows as table cells, with no synthetic header in the result. */
export function parseTableRows(markdown: string): ReturnType<typeof md.parse> {
  const rows = markdown.split(/\r\n?|\n/);
  while (rows.length && !rows[0].trim()) rows.shift();
  while (rows.length && !rows.at(-1)!.trim()) rows.pop();
  if (!rows.length)
    throw new Error("insert-table-rows needs at least one pipe-table row.");
  let width: number | undefined;
  const parsed = rows.map((row) => {
    const cells = row.trim().split(/(?<!\\)\|/);
    if (cells[0] === "") cells.shift();
    if (cells.at(-1) === "") cells.pop();
    const delimiter = `|${cells.map(() => "---").join("|")}|`;
    const tokens = md.parse(`${row}\n${delimiter}`, {});
    const columns = tokens.filter((token) => token.type === "th_open").length;
    if (
      !row.includes("|") ||
      cells.every((cell) => /^:?-+:?$/.test(cell.trim())) ||
      tokens[0]?.type !== "table_open" ||
      tokens.at(-1)?.type !== "table_close" ||
      !columns ||
      (width !== undefined && columns !== width)
    )
      throw new Error(
        "insert-table-rows needs only non-empty pipe-table rows with the same number of columns; omit headers and delimiter rows.",
      );
    width = columns;
    for (const token of tokens) {
      if (token.type === "th_open" || token.type === "th_close") {
        token.type = token.type.replace("th_", "td_");
        token.tag = "td";
      } else if (token.type === "thead_open" || token.type === "thead_close") {
        token.type = token.type.replace("thead_", "tbody_");
        token.tag = "tbody";
      }
    }
    return tokens;
  });
  return [
    ...parsed[0].slice(0, 2),
    ...parsed.flatMap((tokens) => tokens.slice(2, -2)),
    ...parsed[0].slice(-2),
  ];
}

// What may precede a plain-text quote on its line: indentation, >, list items, task boxes, headings.
const blockMarkers =
  /^[ \t]*(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+)*$/;
const leadingBlockMarker =
  /^[ \t]*(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+)/;
const markupTokens = /[*_~`]+|\[|\]\([^)\n]*\)/g;
const mirror = (run: string) => [...run].reverse().join("");

function validateAnchorField(
  value: unknown,
  name: string,
  allowEmpty: boolean,
  problems: string[],
): Anchor | undefined {
  if (!isAnchor(value)) {
    problems.push(`${name} must be a string or { regex: string }.`);
    return undefined;
  }
  if (typeof value === "string") {
    if (!allowEmpty && !value.length) {
      problems.push(`${name} must be a non-empty string or { regex: string }.`);
      return undefined;
    }
    return value;
  }
  const checked = validateSafeRegex(value.regex);
  if (checked.problem) {
    problems.push(`${name}: ${checked.problem}`);
    return undefined;
  }
  return { regex: value.regex };
}

/** Validates untrusted tool input, reporting every problem at once. */
export function checkSuggestion(value: unknown): {
  input?: SuggestionInput;
  problems: string[];
} {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { problems: ["Suggestion must be an object."] };
  const record = value as Record<string, unknown>;
  const problems = Object.keys(record)
    .filter((key) => !allowedFields.has(key))
    .map((key) => `Unknown field ${key}.`);

  const input: SuggestionInput = {};
  const has = (field: string) => record[field] !== undefined;

  let effectiveOp: SuggestionOperation | undefined;
  if (has("operation")) {
    if (
      typeof record.operation !== "string" ||
      !operations.includes(record.operation)
    ) {
      problems.push(`operation must be ${operations.join(", ")}.`);
    } else {
      effectiveOp = record.operation as SuggestionOperation;
      input.operation = effectiveOp;
    }
  } else {
    effectiveOp = has("from") ? "replace" : "insert-block";
  }

  const isMove = effectiveOp === "move";

  if (isMove) {
    if (has("replacement")) problems.push("move does not take replacement.");
  } else {
    const text = record.replacement;
    if (typeof text === "string" && text.trim()) {
      // Keep the first line's indent, which nests list items.
      input.replacement = text.replace(/^\s*\n/, "").trimEnd();
    } else {
      problems.push("replacement must be a non-empty string.");
    }
  }

  if (has("from")) {
    const a = validateAnchorField(record.from, "from", false, problems);
    if (a !== undefined) input.from = a;
  }
  if (has("to")) {
    const a = validateAnchorField(record.to, "to", false, problems);
    if (a !== undefined) input.to = a;
  }
  if (has("anchor")) {
    const a = validateAnchorField(record.anchor, "anchor", true, problems);
    if (a !== undefined) input.anchor = a;
  }
  if (has("place")) {
    if (typeof record.place !== "string" || !places.includes(record.place)) {
      problems.push("place must be before or after.");
    } else {
      input.place = record.place as Place;
    }
  }

  if (has("from") !== has("to")) problems.push("from and to go together.");

  if (effectiveOp === "replace") {
    if (!has("from")) problems.push("replace needs from/to.");
    if (has("anchor")) problems.push("replace uses from/to, not anchor.");
    if (has("place")) problems.push("replace does not use place.");
  } else if (effectiveOp === "move") {
    if (!has("from")) problems.push("move needs from/to.");
  } else if (effectiveOp !== undefined) {
    if (has("from") || has("to"))
      problems.push("Insertion operations use anchor, not from/to.");
    if (
      (effectiveOp === "insert-list-items" ||
        effectiveOp === "insert-table-rows") &&
      isEmptyAnchor(input.anchor)
    )
      problems.push(`${effectiveOp} needs a non-empty anchor.`);
  }

  if (has("kind")) {
    if (typeof record.kind !== "string" || !kinds.includes(record.kind)) {
      problems.push("kind must be layout or edit.");
    } else if (record.kind === "edit") {
      if (effectiveOp !== "replace")
        problems.push("An edit needs replace with from/to.");
      else input.kind = "edit";
    }
  }

  if (effectiveOp === "insert-table-rows" && input.replacement !== undefined) {
    try {
      parseTableRows(input.replacement);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      problems.push(error.message);
    }
  }

  if (problems.length) return { problems };
  return { input, problems };
}

/** Widens a span so it does not cut through emphasis, code or link markup. */
function balance(text: string, span: Span): Span {
  let { start, end } = span;
  for (;;) {
    const before = /(?:[*_~`]+|\[)$/.exec(text.slice(0, start))?.[0] ?? "";
    const after = /[*_~`]+|\]\([^)\n]*\)/y.exec(text.slice(end))?.[0] ?? "";
    const inside = text.slice(start, end).match(markupTokens) ?? [];
    const count = (run: string) =>
      inside.filter((token) =>
        run === "[" || run.startsWith("](")
          ? token === "[" || token.startsWith("](")
          : token === run || token === mirror(run),
      ).length;
    const pair =
      before &&
      (before === "[" ? after.startsWith("](") : after === mirror(before));
    const takeBefore = before && (pair || count(before) % 2 === 1);
    const takeAfter = after && (pair || count(after) % 2 === 1);
    if (!takeBefore && !takeAfter) return { start, end };
    if (takeBefore) start -= before.length;
    if (takeAfter) end += after.length;
  }
}

/** Strips block and inline Markdown to rendered plain text for webview highlighting. */
function plainTextSnippet(markdown: string): string {
  const stripped = markdown
    .split(/\r\n|\r|\n/)
    .map((line) => {
      let rest = line;
      while (leadingBlockMarker.test(rest))
        rest = rest.replace(leadingBlockMarker, "");
      return rest;
    })
    .join(" ");
  const tokens = md.parseInline(stripped, {});
  const parts: string[] = [];
  for (const token of tokens) {
    for (const child of token.children ?? []) {
      if (
        child.type === "text" ||
        child.type === "code_inline" ||
        child.type === "image"
      )
        parts.push(child.content);
      else if (child.type === "softbreak" || child.type === "hardbreak")
        parts.push(" ");
    }
  }
  return parts.join("").trim();
}

function structure(document: string) {
  const lines = document.split(/\r\n|\r|\n/);
  const offsets = [0];
  for (const match of document.matchAll(/\r\n|\r|\n/g))
    offsets.push(match.index + match[0].length);
  const tokens = md.parse(document, {});
  const endOfLine = (line: number) =>
    (offsets[line] ?? document.length) + (lines[line]?.length ?? 0);
  const range = (map: [number, number]): Span => ({
    start: offsets[map[0]],
    end: endOfLine(map[1] - 1),
  });
  const fences: Span[] = [];
  tokens.forEach((token, index) => {
    if (!["fence", "code_block"].includes(token.type) || !token.map) return;
    // Keep an approval record and its reference together, just as parseBlocks does.
    const previous = tokens[index - 1];
    if (
      token.info.trim() === "diff" &&
      previous?.type === "fence" &&
      previous.info.trim() === "review-diff"
    )
      return;
    const next = tokens[index + 1];
    const own = range(token.map);
    if (
      token.info.trim() === "review-diff" &&
      next?.type === "fence" &&
      next.info.trim() === "diff" &&
      next.map
    )
      own.end = range(next.map).end;
    fences.push(own);
  });
  return { lines, offsets, tokens, range, endOfLine, fences };
}

function overlaps(a: Span, b: Span): boolean {
  return a.start < b.end && b.start < a.end;
}

function lineAt(document: string, at: number): number {
  return (document.slice(0, at).match(/\r\n|\r|\n/g) ?? []).length;
}

function targetFor(
  document: string,
  target: Span,
  structural = false,
  place?: Place,
  boundary?: "start" | "end",
): TargetLocation {
  return {
    startLine: lineAt(document, target.start),
    endLine: lineAt(document, Math.max(target.start, target.end - 1)) + 1,
    ...(structural && { structural: true }),
    ...(place && { place }),
    ...(boundary && { boundary }),
  };
}

function plan(
  document: string,
  span: Span,
  replacement: string,
  target: TargetLocation,
  tracked: TrackedAnchors,
  matched?: MatchedSnippets,
): Resolution {
  return {
    problems: [],
    tracked,
    span: {
      ...span,
      replacement,
      target,
      ...(matched && { matched }),
    },
  };
}

function separated(
  document: string,
  span: Span,
  replacement: string,
  minLeadingBreaks = 2,
  minTrailingBreaks = 2,
): string {
  const eol = document.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const before = document.slice(0, span.start);
  const after = document.slice(span.end);
  const breaks = (gap: string) => (gap.match(/\r\n|\r|\n/g) ?? []).length;
  const leading = before.trim()
    ? eol.repeat(
        Math.max(0, minLeadingBreaks - breaks(/[ \t\r\n]*$/.exec(before)![0])),
      )
    : "";
  const trailing = after.trim()
    ? eol.repeat(
        Math.max(0, minTrailingBreaks - breaks(/^[ \t\r\n]*/.exec(after)![0])),
      )
    : "";
  return leading + replacement + trailing;
}

function blockPlan(
  document: string,
  span: Span,
  replacement: string,
  target: TargetLocation,
  tracked: TrackedAnchors,
  minLeadingBreaks = 2,
  minTrailingBreaks = 2,
  matched?: MatchedSnippets,
): Resolution {
  const adjusted = { ...span };
  while (adjusted.start > 0 && /[ \t]/.test(document[adjusted.start - 1]))
    adjusted.start--;
  while (adjusted.end < document.length && /[ \t]/.test(document[adjusted.end]))
    adjusted.end++;
  return plan(
    document,
    adjusted,
    separated(
      document,
      adjusted,
      replacement,
      minLeadingBreaks,
      minTrailingBreaks,
    ),
    target,
    tracked,
    matched,
  );
}

/** End offset of a block token with trailing blank lines and trailing spaces trimmed. */
function trimmedBlockEnd(
  parsed: ReturnType<typeof structure>,
  map: [number, number],
): number {
  let endLine = map[1] - 1;
  while (endLine > map[0] && !parsed.lines[endLine].trim()) endLine--;
  return (
    (parsed.offsets[endLine] ?? 0) +
    (parsed.lines[endLine]?.trimEnd().length ?? 0)
  );
}

/** True when inserting a list right after a tight list of the same kind and marker. */
function continuesTightList(
  document: string,
  at: number,
  replacement: string | undefined,
  parsed: ReturnType<typeof structure>,
): boolean {
  if (!replacement) return false;
  const incoming = structure(replacement).tokens[0];
  if (
    !incoming ||
    !["bullet_list_open", "ordered_list_open"].includes(incoming.type)
  )
    return false;
  let lastIndex = -1;
  let lastEnd = -1;
  for (let i = 0; i < parsed.tokens.length; i++) {
    const token = parsed.tokens[i];
    if (token.level !== 0 || !token.map) continue;
    const end = trimmedBlockEnd(parsed, token.map);
    if (end <= at) {
      lastIndex = i;
      lastEnd = end;
    }
  }
  if (lastIndex < 0) return false;
  const previous = parsed.tokens[lastIndex];
  if (
    previous.type !== incoming.type ||
    previous.markup !== incoming.markup ||
    document.slice(lastEnd, at).trim()
  )
    return false;
  const closeType =
    previous.type === "bullet_list_open"
      ? "bullet_list_close"
      : "ordered_list_close";
  for (let i = lastIndex + 1; i < parsed.tokens.length; i++) {
    const token = parsed.tokens[i];
    if (token.level === 0 && token.type === closeType) break;
    if (token.type === "paragraph_open" && !token.hidden) return false;
  }
  return true;
}

function validSpan(document: string, span: Span | undefined): span is Span {
  return (
    span !== undefined &&
    span.start >= 0 &&
    span.end >= span.start &&
    span.end <= document.length
  );
}

function resolveBlockInsertPoint(
  document: string,
  found: Span,
  place: Place,
  parsed: ReturnType<typeof structure>,
): { at: number; targetSpan: Span; structural: boolean } {
  const balanced = balance(document, found);
  let at = place === "before" ? balanced.start : balanced.end;
  const container = parsed.tokens.find(
    (token) =>
      token.level === 0 &&
      token.map &&
      token.type !== "paragraph_open" &&
      overlaps(parsed.range(token.map), found),
  );
  if (container?.map) {
    if (place === "before") {
      at = parsed.range(container.map).start;
    } else {
      at = ["bullet_list_open", "ordered_list_open"].includes(container.type)
        ? trimmedBlockEnd(parsed, container.map)
        : parsed.range(container.map).end;
    }
  }
  const fence = parsed.fences.find((f) => overlaps(f, found));
  if (fence) at = place === "before" ? fence.start : fence.end;
  const targetSpan =
    fence ?? (container?.map ? parsed.range(container.map) : found);
  return { at, targetSpan, structural: !!fence || !!container };
}

function insertInContainer(
  document: string,
  suggestion: SuggestionInput,
  found: Span,
  place: Place,
  parsed: ReturnType<typeof structure>,
  tracked: TrackedAnchors,
): Resolution {
  const fail = (message: string): Resolution => ({ problems: [message] });
  const contains = (span: Span) =>
    span.start <= found.start && span.end >= found.end;
  const eol = document.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const replacement = suggestion.replacement ?? "";
  const matched: MatchedSnippets = {
    anchor: plainTextSnippet(document.slice(found.start, found.end)),
  };

  if (suggestion.operation === "insert-table-rows") {
    const table = parsed.tokens.find(
      (token) =>
        token.type === "table_open" &&
        token.map &&
        contains(parsed.range(token.map)),
    );
    if (!table?.map || table.level !== 0)
      return fail(
        "insert-table-rows needs an anchor in a top-level table row.",
      );
    const row = parsed.tokens.find(
      (token) =>
        token.type === "tr_open" &&
        token.map &&
        token.map[0] >= table.map![0] &&
        token.map[1] <= table.map![1] &&
        contains(parsed.range(token.map)),
    );
    if (!row?.map)
      return fail("Anchor one table row, not a delimiter or several rows.");
    if (place === "before" && row.map[0] === table.map[0])
      return fail("Cannot insert table rows before the header row.");
    let rows: ReturnType<typeof md.parse>;
    try {
      rows = parseTableRows(replacement);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return fail(error.message);
    }
    const tableIndex = parsed.tokens.indexOf(table);
    const header = parsed.tokens.slice(
      tableIndex + 1,
      parsed.tokens.findIndex(
        (token, index) => index > tableIndex && token.type === "thead_close",
      ),
    );
    const width = header.filter((token) => token.type === "th_open").length;
    const insertedWidth =
      rows.filter((token) => token.type === "td_open").length /
      rows.filter((token) => token.type === "tr_open").length;
    if (width !== insertedWidth)
      return fail(
        `Table rows need ${width} columns; received ${insertedWidth}.`,
      );
    const indent = /^[ \t]*/.exec(parsed.lines[table.map[0]])![0];
    const content = replacement
      .trim()
      .split(/\r\n|\r|\n/)
      .map((text) => indent + text.trim())
      .join(eol);
    if (place === "before") {
      const at = parsed.offsets[row.map[0]];
      return plan(
        document,
        { start: at, end: at },
        content + eol,
        targetFor(document, parsed.range(row.map), true, place),
        tracked,
        matched,
      );
    }
    const line =
      row.map[0] === table.map[0] ? table.map[0] + 1 : row.map[1] - 1;
    const at = parsed.endOfLine(line);
    return plan(
      document,
      { start: at, end: at },
      eol + content,
      targetFor(document, parsed.range(row.map), true, place),
      tracked,
      matched,
    );
  }

  // insert-list-items
  const item = parsed.tokens
    .filter(
      (token) =>
        token.type === "list_item_open" &&
        token.map &&
        contains(parsed.range(token.map)),
    )
    .sort((a, b) => b.level - a.level)[0];
  if (!item?.map)
    return fail("insert-list-items needs an anchor in a list item.");
  if (
    parsed.tokens.some(
      (token) =>
        token !== item &&
        token.type === "list_item_open" &&
        token.map?.[0] === item.map![0],
    )
  )
    return fail(
      "Same-line nested list targets are unsupported; put the child on its own line.",
    );
  const marker = /^([ ]*)([-+*]|\d{1,9}[.)])([ ]+)(.*)$/.exec(
    parsed.lines[item.map[0]],
  );
  if (!marker)
    return fail(
      "List insertion supports space-indented lists outside block quotes.",
    );
  const incoming = structure(replacement);
  const list = incoming.tokens[0];
  const items = incoming.tokens.filter(
    (token) => token.type === "list_item_open",
  );
  if (
    !list?.map ||
    !["bullet_list_open", "ordered_list_open"].includes(list.type) ||
    list.map[0] !== 0 ||
    list.map[1] !== incoming.lines.length ||
    !items.length ||
    items.some(
      (token) =>
        token.level !== 1 || !token.map || token.map[1] - token.map[0] !== 1,
    )
  )
    return fail(
      "Supply one or more single-line sibling list items, without nested items or other blocks.",
    );
  const baseNumber = Number.parseInt(marker[2], 10);
  const content = items.map((token, index) => {
    const text = incoming.lines[token.map![0]];
    const supplied = /^[ ]*(?:[-+*]|\d{1,9}[.)])[ ]+(.+)$/.exec(text);
    if (!supplied) return undefined;
    const number =
      place === "before" ? baseNumber + index : baseNumber + index + 1;
    if (/^\d/.test(marker[2]) && number > 999999999) return undefined;
    const bullet = /^\d/.test(marker[2])
      ? `${number}${marker[2].slice(-1)}`
      : marker[2];
    return marker[1] + bullet + marker[3] + supplied[1];
  });
  if (content.some((line) => line === undefined))
    return fail("List items must contain text after their marker.");
  let endLine = item.map[1] - 1;
  while (endLine > item.map[0] && !parsed.lines[endLine].trim()) endLine--;
  const itemSpan = {
    start: parsed.offsets[item.map[0]],
    end: parsed.endOfLine(endLine),
  };
  if (place === "before") {
    const at = parsed.offsets[item.map[0]];
    return plan(
      document,
      { start: at, end: at },
      content.join(eol) + eol,
      targetFor(document, itemSpan, true, place),
      tracked,
      matched,
    );
  }
  const at = parsed.endOfLine(endLine);
  return plan(
    document,
    { start: at, end: at },
    eol + content.join(eol),
    targetFor(document, itemSpan, true, place),
    tracked,
    matched,
  );
}

/** Resolves a from..to source range with structural/block/fence/marker alignment. */
function resolveSourceRange(
  document: string,
  from: Span,
  to: Span,
  parsed: ReturnType<typeof structure>,
  options: {
    kind?: SuggestionKind;
    replacement?: string;
    alwaysWholeLines?: boolean;
  },
): {
  span: Span;
  blockLevel: boolean;
  blocks: { token: ReturnType<typeof md.parse>[number]; span: Span }[];
} {
  let { start, end } = balance(document, { start: from.start, end: to.end });
  const blocks = parsed.tokens
    .filter((token) => token.level === 0 && token.map)
    .map((token) => ({ token, span: parsed.range(token.map!) }))
    .filter((block) => overlaps(block.span, { start, end }));
  let blockLevel = false;
  for (const block of blocks) {
    if (
      block.token.type === "table_open" ||
      (blocks.length > 1 &&
        !["paragraph_open", "bullet_list_open", "ordered_list_open"].includes(
          block.token.type,
        ))
    ) {
      start = Math.min(start, block.span.start);
      end = Math.max(end, block.span.end);
      blockLevel = true;
    }
  }
  for (const fence of parsed.fences) {
    if (overlaps(fence, { start, end })) {
      start = Math.min(start, fence.start);
      end = Math.max(end, fence.end);
      blockLevel = true;
    }
  }
  const lineStart = document.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = document.indexOf("\n", end);
  const wholeLines = !document
    .slice(end, lineEnd === -1 ? undefined : lineEnd)
    .trim();
  const prefix = document.slice(lineStart, start);
  const replacement = options.replacement ?? "";
  const keepEditMarker =
    !options.alwaysWholeLines &&
    options.kind === "edit" &&
    !replacement.includes("\n") &&
    prefix.trim().length > 0 &&
    !leadingBlockMarker.test(replacement);
  if (
    start > lineStart &&
    blockMarkers.test(prefix) &&
    (wholeLines || replacement.includes("\n") || options.alwaysWholeLines) &&
    !keepEditMarker
  )
    start = lineStart;
  if (
    blocks.length > 1 &&
    blocks.some(
      (block) =>
        ["bullet_list_open", "ordered_list_open"].includes(block.token.type) &&
        start <= block.span.start &&
        end >= block.span.end,
    )
  )
    blockLevel = true;
  return { span: { start, end }, blockLevel, blocks };
}

/** Resolves from and to anchor spans, using tracked positions when available. */
function resolveFromTo(
  document: string,
  fromAnchor: Anchor,
  toAnchor: Anchor,
  tracked?: TrackedAnchors,
): { from?: Span; to?: Span; problems: string[] } {
  if (tracked?.broken)
    return {
      problems: ["The anchored text was modified by another edit."],
    };
  if (validSpan(document, tracked?.from) && validSpan(document, tracked?.to)) {
    return { from: tracked.from, to: tracked.to, problems: [] };
  }
  const from = uniqueAnchor(document, fromAnchor, "from");
  if (typeof from === "string") return { problems: [from] };
  const toMatches = findAnchorMatches(document, toAnchor, from.start);
  if (toMatches.problem) return { problems: [`to: ${toMatches.problem}`] };
  const endings = toMatches.spans.filter((found) => found.end >= from.end);
  if (endings.length > 1)
    return {
      problems: [
        `to occurs ${endings.length} times after from, use a more specific anchor.`,
      ],
    };
  const to = endings[0];
  if (!to)
    return {
      problems: [`to not found after from: "${formatAnchor(toAnchor)}"`],
    };
  return { from, to, problems: [] };
}

/** Resolves an insertion/destination anchor, using tracked positions when available. */
function resolveAnchorSpan(
  document: string,
  anchor: Anchor | undefined,
  place: Place,
  tracked?: TrackedAnchors,
): { span?: Span; boundary?: "start" | "end"; problems: string[] } {
  if (tracked?.broken)
    return {
      problems: ["The anchored text was modified by another edit."],
    };
  if (isEmptyAnchor(anchor)) {
    const boundary = place === "before" ? "start" : "end";
    const at = boundary === "start" ? 0 : document.trimEnd().length;
    return { span: { start: at, end: at }, boundary, problems: [] };
  }
  if (validSpan(document, tracked?.anchor) && !tracked?.boundary) {
    return { span: tracked.anchor, problems: [] };
  }
  const found = uniqueAnchor(document, anchor!, "anchor");
  if (typeof found === "string") return { problems: [found] };
  return { span: found, problems: [] };
}

/** Locates where the suggestion applies; insertions get an empty span. */
export function resolve(
  document: string,
  suggestion: SuggestionInput,
  tracked?: TrackedAnchors,
): Resolution {
  if (
    ("mode" in suggestion &&
      suggestion.mode !== "block" &&
      suggestion.mode !== undefined) ||
    ("preview" in suggestion && suggestion.preview !== undefined) ||
    ("after" in suggestion && (suggestion as Suggestion).after !== undefined)
  ) {
    return {
      problems: [
        "Legacy proposal format: recreate it with the current anchor schema before accepting.",
      ],
    };
  }
  const operation: SuggestionOperation =
    suggestion.operation ??
    (suggestion.from !== undefined ? "replace" : "insert-block");
  const place: Place = suggestion.place ?? "after";
  const parsed = structure(document);

  // Move operation: from..to source moved to anchor+place destination.
  if (operation === "move") {
    if (suggestion.from === undefined || suggestion.to === undefined)
      return { problems: ["move needs from/to."] };
    const src = resolveFromTo(
      document,
      suggestion.from,
      suggestion.to,
      tracked,
    );
    if (!src.from || !src.to) return { problems: src.problems };
    const dst = resolveAnchorSpan(document, suggestion.anchor, place, tracked);
    if (!dst.span) return { problems: dst.problems };

    const { span: sourceSpan } = resolveSourceRange(
      document,
      src.from,
      src.to,
      parsed,
      { alwaysWholeLines: true },
    );

    let destAt: number;
    let destTarget: TargetLocation;
    if (dst.boundary) {
      destAt = dst.span.start;
      destTarget = targetFor(document, dst.span, false, place, dst.boundary);
    } else {
      const point = resolveBlockInsertPoint(document, dst.span, place, parsed);
      destAt = point.at;
      destTarget = targetFor(
        document,
        point.targetSpan,
        point.structural,
        place,
      );
    }

    if (destAt > sourceSpan.start && destAt < sourceSpan.end)
      return { problems: ["Cannot move a block into itself."] };
    if (
      !dst.boundary &&
      dst.span.start >= sourceSpan.start &&
      dst.span.end <= sourceSpan.end
    )
      return { problems: ["Cannot move a block relative to itself."] };

    const nextTracked: TrackedAnchors = {
      from: src.from,
      to: src.to,
      anchor: dst.span,
      ...(dst.boundary && { boundary: dst.boundary }),
    };
    const matched: MatchedSnippets = {
      from: plainTextSnippet(document.slice(src.from.start, src.from.end)),
      to: plainTextSnippet(document.slice(src.to.start, src.to.end)),
      ...(dst.boundary
        ? {}
        : {
            anchor: plainTextSnippet(
              document.slice(dst.span.start, dst.span.end),
            ),
          }),
    };
    const movedText = document.slice(sourceSpan.start, sourceSpan.end);
    return {
      problems: [],
      tracked: nextTracked,
      span: {
        start: sourceSpan.start,
        end: sourceSpan.end,
        replacement: movedText,
        target: targetFor(document, sourceSpan, true),
        destination: destTarget,
        move: {
          source: sourceSpan,
          destAt,
          place,
          ...(dst.boundary && { boundary: dst.boundary }),
        },
        matched,
      },
    };
  }

  // Insertion operations: insert-block, insert-list-items, insert-table-rows
  if (operation !== "replace") {
    if (suggestion.from !== undefined || suggestion.to !== undefined)
      return { problems: ["Insertion operations use anchor, not from/to."] };
    if (
      (operation === "insert-list-items" ||
        operation === "insert-table-rows") &&
      isEmptyAnchor(suggestion.anchor)
    )
      return { problems: [`${operation} needs a non-empty anchor.`] };

    const dst = resolveAnchorSpan(document, suggestion.anchor, place, tracked);
    if (!dst.span) return { problems: dst.problems };
    const nextTracked: TrackedAnchors = {
      anchor: dst.span,
      ...(dst.boundary && { boundary: dst.boundary }),
    };
    const replacement = suggestion.replacement ?? "";

    if (dst.boundary) {
      const at = dst.span.start;
      const minLeadingBreaks =
        dst.boundary === "end" &&
        continuesTightList(document, at, replacement, parsed)
          ? 1
          : 2;
      return blockPlan(
        document,
        { start: at, end: at },
        replacement,
        targetFor(document, { start: at, end: at }, false, place, dst.boundary),
        nextTracked,
        minLeadingBreaks,
        2,
      );
    }

    if (operation !== "insert-block") {
      return insertInContainer(
        document,
        suggestion,
        dst.span,
        place,
        parsed,
        nextTracked,
      );
    }

    const { at, targetSpan, structural } = resolveBlockInsertPoint(
      document,
      dst.span,
      place,
      parsed,
    );
    const minLeadingBreaks =
      place === "after" && continuesTightList(document, at, replacement, parsed)
        ? 1
        : 2;
    const matched: MatchedSnippets = {
      anchor: plainTextSnippet(document.slice(dst.span.start, dst.span.end)),
    };
    return blockPlan(
      document,
      { start: at, end: at },
      replacement,
      targetFor(document, targetSpan, structural, place),
      nextTracked,
      minLeadingBreaks,
      2,
      matched,
    );
  }

  // Replace operation
  if (suggestion.from === undefined || suggestion.to === undefined)
    return { problems: ["replace needs from/to."] };
  const src = resolveFromTo(document, suggestion.from, suggestion.to, tracked);
  if (!src.from || !src.to) return { problems: src.problems };

  const replacement = suggestion.replacement ?? "";
  const { span, blockLevel, blocks } = resolveSourceRange(
    document,
    src.from,
    src.to,
    parsed,
    { kind: suggestion.kind, replacement },
  );
  const nextTracked: TrackedAnchors = { from: src.from, to: src.to };
  const matched: MatchedSnippets = {
    from: plainTextSnippet(document.slice(src.from.start, src.from.end)),
    to: plainTextSnippet(document.slice(src.to.start, src.to.end)),
  };

  const replacementType = structure(replacement).tokens[0]?.type;
  const listReplacement = ["bullet_list_open", "ordered_list_open"].includes(
    replacementType,
  );
  if (
    !blockLevel &&
    listReplacement &&
    blocks.some(({ token }) =>
      ["bullet_list_open", "ordered_list_open"].includes(token.type),
    )
  ) {
    return plan(
      document,
      span,
      replacement,
      targetFor(document, span, false),
      nextTracked,
      matched,
    );
  }
  return blockLevel ||
    replacement.includes("\n") ||
    (replacementType && replacementType !== "paragraph_open")
    ? blockPlan(
        document,
        span,
        replacement,
        targetFor(document, span, blockLevel),
        nextTracked,
        2,
        2,
        matched,
      )
    : plan(
        document,
        span,
        replacement,
        targetFor(document, span, false),
        nextTracked,
        matched,
      );
}

/**
 * Applies an EditPlan to document and returns both the resulting document and
 * the exact TextEdit(s) applied (in sequence) for rebasing other suggestions' tracked anchors.
 */
export function applySuggestionWithEdits(
  document: string,
  plan: EditPlan,
): AppliedEdit {
  if (!plan.move) {
    const next =
      document.slice(0, plan.start) +
      plan.replacement +
      document.slice(plan.end);
    return {
      document: next,
      edits: [
        {
          start: plan.start,
          end: plan.end,
          newLength: plan.replacement.length,
        },
      ],
    };
  }

  // Move: remove source block cleanly, then insert at adjusted destination.
  const { source, destAt, boundary } = plan.move;
  const eol = document.match(/\r\n|\r|\n/)?.[0] ?? "\n";
  const movedText = document.slice(source.start, source.end).trim();

  let removeStart = source.start;
  let removeEnd = source.end;
  while (removeStart > 0 && /[ \t]/.test(document[removeStart - 1]))
    removeStart--;
  while (removeEnd < document.length && /[ \t]/.test(document[removeEnd]))
    removeEnd++;

  const trailingMatch = /^(\r\n|\r|\n)+/.exec(document.slice(removeEnd));
  const leadingMatch = /(\r\n|\r|\n)+$/.exec(document.slice(0, removeStart));
  const atDocEnd = !document.slice(removeEnd).trim();
  const hadFinalNewline = /(\r\n|\r|\n)$/.test(document);
  let removeReplacement = "";
  if (removeStart === 0 && trailingMatch) {
    removeEnd += trailingMatch[0].length;
  } else if (atDocEnd && leadingMatch) {
    removeStart -= leadingMatch[0].length;
    removeEnd = document.length;
    removeReplacement = hadFinalNewline ? eol : "";
  } else if (leadingMatch && trailingMatch) {
    removeStart -= leadingMatch[0].length;
    removeEnd += trailingMatch[0].length;
    removeReplacement = eol + eol;
  } else if (trailingMatch) {
    removeEnd += trailingMatch[0].length;
  }

  const removeEdit: TextEdit = {
    start: removeStart,
    end: removeEnd,
    newLength: removeReplacement.length,
  };
  const withoutSource =
    document.slice(0, removeStart) +
    removeReplacement +
    document.slice(removeEnd);

  let adjustedDest: number;
  if (boundary === "start") {
    adjustedDest = 0;
  } else if (boundary === "end") {
    adjustedDest = withoutSource.trimEnd().length;
  } else if (destAt >= removeEnd) {
    adjustedDest =
      destAt - (removeEnd - removeStart) + removeReplacement.length;
  } else if (destAt <= removeStart) {
    adjustedDest = destAt;
  } else {
    adjustedDest = removeStart + removeReplacement.length;
  }

  const inserted = separated(
    withoutSource,
    { start: adjustedDest, end: adjustedDest },
    movedText,
    2,
    2,
  );
  const insertEdit: TextEdit = {
    start: adjustedDest,
    end: adjustedDest,
    newLength: inserted.length,
  };
  const finalDoc =
    withoutSource.slice(0, adjustedDest) +
    inserted +
    withoutSource.slice(adjustedDest);
  return {
    document: finalDoc,
    edits: [removeEdit, insertEdit],
  };
}

export function applySuggestion(document: string, span: EditPlan): string {
  return applySuggestionWithEdits(document, span).document;
}
