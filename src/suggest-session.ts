import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  diffTextEdits,
  findAnchorMatches,
  isEmptyAnchor,
  rebaseTrackedAnchors,
  type TextEdit,
} from "./anchors.js";
import {
  SessionEventStream,
  type OutdatedBlock,
  type SessionEvent,
} from "./event-stream.js";
import type {
  AgentState,
  RenderMessage,
  RequestMessage,
  StatusMessage,
  SuggestionSummary,
} from "./suggest-protocol.js";
import {
  applySuggestionWithEdits,
  checkSuggestion,
  resolve,
  type Suggestion,
  type SuggestionOperation,
} from "./suggestions.js";

export type { OutdatedBlock, SessionEvent };

/** Renders session Markdown; the host supplies code blocks, so the session stays editor-free. */
export interface Documents {
  /** approvable: the document itself, not a suggestion card. */
  render(
    markdown: string,
    documentPath: string,
    approvable: boolean,
    operation?: SuggestionOperation,
  ): Promise<string>;
  outdated(markdown: string, documentPath: string): Promise<OutdatedBlock[]>;
  /** Whether an editor holds unsaved changes to the document. */
  unsaved(documentPath: string): boolean;
}

export interface AddResult {
  added: string[];
  /** Index into the submitted list. */
  rejected: { index: number; problems: string[] }[];
}

export interface MoveResult {
  order: string[];
}

interface Store {
  nextId: number;
  suggestions: Suggestion[];
  /** Absolute path of the file worked on; the scratch document when absent. */
  document?: string;
  /** Last document text against which tracked anchor spans were synced. */
  documentSnapshot?: string;
  /** Buffered session events waiting for the next reader Send. */
  pendingEvents?: SessionEvent[];
  comment?: { revision?: string; reply?: string };
}

/** Why a path cannot be the worked-on document, if it cannot. */
export async function markdownFile(file: string): Promise<string | undefined> {
  if (!path.isAbsolute(file)) return `Use an absolute path: ${file}`;
  if (!/\.(md|markdown)$/i.test(file)) return `Not a Markdown file: ${file}`;
  const stat = await fs.promises.stat(file).catch(() => undefined);
  return stat?.isFile() ? undefined : `No such file: ${file}`;
}

function summarize(
  document: string,
  s: Suggestion,
  includeContent = false,
): SuggestionSummary & { replacement?: string } {
  return {
    id: s.id,
    ...(s.from !== undefined && { from: s.from }),
    ...(s.to !== undefined && { to: s.to }),
    ...(s.anchor !== undefined && { anchor: s.anchor }),
    ...(s.place !== undefined && { place: s.place }),
    kind: s.kind ?? "layout",
    ...(s.operation && { operation: s.operation }),
    problems: resolve(document, s, s.tracked).problems,
    ...(includeContent &&
      s.replacement !== undefined && { replacement: s.replacement }),
  };
}

/** Strip runtime-only tracked spans from a suggestion copy before sending in events. */
function publicSuggestion(s: Suggestion): Suggestion {
  const { tracked: _tracked, ...rest } = s;
  return rest;
}

/** The document file, agent suggestions, event stream and reader feedback. Emits "change" and "status". */
export class Session extends EventEmitter {
  /** For dictated text, used unless the session opened an existing file. */
  readonly scratchPath: string;
  private readonly storePath: string;
  private store: Store = { nextId: 1, suggestions: [] };
  private readonly eventStream = new SessionEventStream();
  private pending?: RequestMessage;
  private delivered?: string;
  private agent: AgentState = "away";
  private agentSince = Date.now();
  private waiters = new Map<
    string | number,
    (events: SessionEvent[]) => void
  >();
  private queue = Promise.resolve<unknown>(undefined);
  private watcher?: fs.FSWatcher;
  private debounce?: NodeJS.Timeout;

  constructor(
    readonly dir: string,
    private readonly documents: Documents,
  ) {
    super();
    this.scratchPath = path.join(dir, "document.md");
    this.storePath = path.join(dir, "suggestions.json");
  }

  get name(): string {
    return path.basename(this.dir);
  }

  get documentPath(): string {
    return this.store.document ?? this.scratchPath;
  }

  async start(): Promise<void> {
    await fs.promises.mkdir(this.dir, { recursive: true });
    await fs.promises.appendFile(this.scratchPath, "");
    try {
      const saved = JSON.parse(
        await fs.promises.readFile(this.storePath, "utf8"),
      ) as Store;
      if (
        typeof saved.nextId === "number" &&
        Array.isArray(saved.suggestions)
      ) {
        this.store = saved;
        if (Array.isArray(saved.pendingEvents))
          this.eventStream.load(saved.pendingEvents);
      }
    } catch {
      // No saved suggestions yet.
    }
    if (this.store.document && (await markdownFile(this.store.document))) {
      this.store = { nextId: this.store.nextId, suggestions: [] };
      this.eventStream.clear();
    }
    const document = await this.readDocument();
    await this.syncDocument(document);
    this.watch();
  }

  private watch(): void {
    this.watcher?.close();
    const file = this.documentPath;
    // Watch the directory: editors may replace files instead of writing in place.
    this.watcher = fs.watch(path.dirname(file), (_event, name) => {
      if (name && name !== path.basename(file)) return;
      this.refresh();
    });
  }

  /** Asks for a new render, for example after code the document shows changed. */
  refresh(): void {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      void this.serial(async () => {
        const document = await this.readDocument().catch(() => undefined);
        if (document !== undefined) await this.syncDocument(document);
        this.emit("change");
      });
    }, 50);
  }

  close(): void {
    this.watcher?.close();
    clearTimeout(this.debounce);
    for (const key of [...this.waiters.keys()]) this.cancel(key);
  }

  private serial<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  readDocument(): Promise<string> {
    return fs.promises.readFile(this.documentPath, "utf8");
  }

  /**
   * Synchronizes tracked anchor positions if the document changed since the last snapshot.
   * Emits anchor.ambiguous / anchor.broken into the session event stream as needed.
   */
  private async syncDocument(
    document: string,
    explicitEdits?: readonly TextEdit[],
  ): Promise<boolean> {
    const previous = this.store.documentSnapshot;
    if (previous === undefined) {
      this.store.documentSnapshot = document;
      let changed = false;
      for (const s of this.store.suggestions) {
        if (!s.tracked) {
          const res = resolve(document, s);
          if (res.tracked) {
            s.tracked = res.tracked;
            changed = true;
          }
        }
      }
      if (changed) await this.persist();
      return changed;
    }
    if (previous === document && !explicitEdits) return false;
    const edits = explicitEdits ?? diffTextEdits(previous, document);
    this.rebasePendingSuggestions(document, edits);
    this.store.documentSnapshot = document;
    await this.persist();
    return true;
  }

  /** Shifts all pending suggestions' tracked positions and emits ambiguity/breakage events. */
  private rebasePendingSuggestions(
    document: string,
    edits: readonly TextEdit[],
  ): void {
    for (const s of this.store.suggestions) {
      const wasBroken = s.tracked?.broken === true;
      if (s.tracked) {
        s.tracked = rebaseTrackedAnchors(s.tracked, edits, document);
      } else {
        const fresh = resolve(document, s);
        if (fresh.tracked) s.tracked = fresh.tracked;
      }

      const resolution = resolve(document, s, s.tracked);
      if (resolution.problems.length) {
        if (!wasBroken) {
          this.eventStream.push({
            type: "anchor.broken",
            id: s.id,
            problems: resolution.problems,
          });
        }
        continue;
      }

      // Check whether any anchor pattern became non-unique in the updated document.
      if (s.from !== undefined) {
        const matches = findAnchorMatches(document, s.from, 0).spans.length;
        if (matches > 1) {
          this.eventStream.push({
            type: "anchor.ambiguous",
            id: s.id,
            field: "from",
            matches,
          });
        }
      }
      if (s.to !== undefined && s.tracked?.from) {
        const fromSpan = s.tracked.from;
        const matches = findAnchorMatches(
          document,
          s.to,
          fromSpan.start,
        ).spans.filter((m) => m.end >= fromSpan.end).length;
        if (matches > 1) {
          this.eventStream.push({
            type: "anchor.ambiguous",
            id: s.id,
            field: "to",
            matches,
          });
        }
      }
      if (!isEmptyAnchor(s.anchor)) {
        const matches = findAnchorMatches(document, s.anchor!, 0).spans.length;
        if (matches > 1) {
          this.eventStream.push({
            type: "anchor.ambiguous",
            id: s.id,
            field: "anchor",
            matches,
          });
        }
      }
    }
  }

  /** Why the session cannot write the document now, if it cannot. */
  private blocked(): string | undefined {
    return this.documents.unsaved(this.documentPath)
      ? "The document has unsaved changes in an editor. Save them first."
      : undefined;
  }

  /** Writes the document, unless an editor holds unsaved changes or it changed on disk since it was read. */
  private async write(read: string, next: string): Promise<string | undefined> {
    const blocked = this.blocked();
    if (blocked) return blocked;
    if ((await this.readDocument()) !== read)
      return "The document changed while it was being edited. Nothing was written.";
    await fs.promises.writeFile(this.documentPath, next);
    return undefined;
  }

  private async persist(): Promise<void> {
    this.store.pendingEvents = this.eventStream.toJSON();
    await fs.promises.writeFile(
      this.storePath,
      JSON.stringify(this.store, null, 2),
    );
  }

  private async save(): Promise<void> {
    await this.persist();
    this.emit("change");
  }

  private fingerprint(document: string): string {
    return createHash("sha256")
      .update(document)
      .update("\0")
      .update(JSON.stringify(this.store.suggestions))
      .digest("hex");
  }

  view(): Promise<RenderMessage> {
    return this.serial(async () => {
      const document = await this.readDocument();
      await this.syncDocument(document);
      const suggestions = this.store.suggestions;
      const comment = this.store.comment;
      return {
        type: "render",
        session: this.name,
        path: this.documentPath,
        fingerprint: this.fingerprint(document),
        document: await this.documents.render(
          document,
          this.documentPath,
          true,
        ),
        suggestions: await Promise.all(
          suggestions.map(async (s) => {
            const res = resolve(document, s, s.tracked);
            const previewMarkdown =
              s.replacement ?? res.span?.replacement ?? "";
            return {
              ...summarize(document, s),
              ...(res.span?.target && { target: res.span.target }),
              ...(res.span?.destination && {
                destination: res.span.destination,
              }),
              ...(res.span?.matched && { matched: res.span.matched }),
              html: previewMarkdown
                ? await this.documents.render(
                    previewMarkdown,
                    this.documentPath,
                    false,
                    s.operation,
                  )
                : "",
            };
          }),
        ),
        ...(comment?.reply !== undefined && {
          comment: {
            revision: comment.revision ?? comment.reply,
            html: await this.documents.render(
              comment.reply,
              this.documentPath,
              false,
            ),
          },
        }),
      };
    });
  }

  list({
    ids,
    includeContent = false,
  }: { ids?: string[]; includeContent?: boolean } = {}): Promise<
    (SuggestionSummary & { replacement?: string })[]
  > {
    return this.serial(async () => {
      const suggestions = this.store.suggestions;
      if (ids) {
        const unknown = ids.filter(
          (id) => !suggestions.some((s) => s.id === id),
        );
        if (unknown.length)
          throw new Error(`Unknown suggestion ids: ${unknown.join(", ")}.`);
      }
      const document = await this.readDocument();
      await this.syncDocument(document);
      return suggestions
        .filter((s) => !ids || ids.includes(s.id))
        .map((s) => summarize(document, s, includeContent));
    });
  }

  /** Stores valid suggestions at index (default 0 / top), keeping their order; rejects the rest. */
  add(values: unknown[], index = 0): Promise<AddResult> {
    return this.serial(async () => {
      if (!Number.isSafeInteger(index) || index < 0)
        throw new Error("index must be a non-negative integer.");
      const document = await this.readDocument();
      await this.syncDocument(document);
      const result: AddResult = { added: [], rejected: [] };
      const fresh: Suggestion[] = [];
      values.forEach((value, i) => {
        const { input, problems } = checkSuggestion(value);
        const resolved = input ? resolve(document, input) : undefined;
        const all = resolved ? resolved.problems : problems;
        if (!input || all.length) {
          result.rejected.push({ index: i, problems: all });
          return;
        }
        const suggestion: Suggestion = {
          id: `s${this.store.nextId++}`,
          ...input,
          ...(resolved?.tracked && { tracked: resolved.tracked }),
        };
        fresh.push(suggestion);
        result.added.push(suggestion.id);
      });
      if (fresh.length) {
        const insertAt = Math.min(index, this.store.suggestions.length);
        this.store.suggestions = [
          ...this.store.suggestions.slice(0, insertAt),
          ...fresh,
          ...this.store.suggestions.slice(insertAt),
        ];
        await this.save();
      }
      return result;
    });
  }

  /** Moves the named suggestions (in the given order) to the target 0-based index. */
  move(ids: string[], index: number): Promise<MoveResult> {
    return this.serial(async () => {
      if (!ids.length)
        throw new Error("ids must list at least one suggestion.");
      if (!Number.isSafeInteger(index) || index < 0)
        throw new Error("index must be a non-negative integer.");
      const seen = new Set<string>();
      for (const id of ids) {
        if (seen.has(id)) throw new Error(`Duplicate suggestion id: ${id}.`);
        seen.add(id);
      }
      const byId = new Map(this.store.suggestions.map((s) => [s.id, s]));
      const unknown = ids.filter((id) => !byId.has(id));
      if (unknown.length)
        throw new Error(`Unknown suggestion ids: ${unknown.join(", ")}.`);

      const moving = ids.map((id) => byId.get(id)!);
      const remaining = this.store.suggestions.filter((s) => !seen.has(s.id));
      const insertAt = Math.min(index, remaining.length);
      this.store.suggestions = [
        ...remaining.slice(0, insertAt),
        ...moving,
        ...remaining.slice(insertAt),
      ];
      await this.save();
      return { order: this.store.suggestions.map((s) => s.id) };
    });
  }

  remove(ids: string[]): Promise<{ removed: string[]; unknown: string[] }> {
    return this.serial(async () => {
      const removed = ids.filter((id) =>
        this.store.suggestions.some((s) => s.id === id),
      );
      this.store.suggestions = this.store.suggestions.filter(
        (s) => !ids.includes(s.id),
      );
      for (const id of removed) this.eventStream.clearForSuggestion(id);
      if (removed.length) await this.save();
      return { removed, unknown: ids.filter((id) => !removed.includes(id)) };
    });
  }

  /** Applies a suggestion the reader saw; returns an error message on refusal. */
  accept(id: string, fingerprint: string): Promise<string | undefined> {
    return this.serial(async () => {
      const document = await this.readDocument();
      await this.syncDocument(document);
      if (this.fingerprint(document) !== fingerprint)
        return "The document or suggestions changed since this view was rendered.";
      const blocked = this.blocked();
      if (blocked) return blocked;
      const suggestion = this.store.suggestions.find((s) => s.id === id);
      if (!suggestion) return `Unknown suggestion ${id}.`;
      const { span, problems } = resolve(
        document,
        suggestion,
        suggestion.tracked,
      );
      if (!span) return problems.join(" ");
      const { document: nextDoc, edits } = applySuggestionWithEdits(
        document,
        span,
      );
      const error = await this.write(document, nextDoc);
      if (error) return error;
      this.store.suggestions = this.store.suggestions.filter(
        (s) => s !== suggestion,
      );
      this.eventStream.clearForSuggestion(id);
      this.eventStream.push({ type: "suggestion.accepted", id });
      this.rebasePendingSuggestions(nextDoc, edits);
      this.store.documentSnapshot = nextDoc;
      await this.save();
      return undefined;
    });
  }

  /** Rewrites the document in turn with other session changes; edit returns the new text. */
  edit(edit: (document: string) => Promise<string>): Promise<void> {
    return this.serial(async () => {
      const blocked = this.blocked();
      if (blocked) throw new Error(blocked);
      const document = await this.readDocument();
      await this.syncDocument(document);
      const next = await edit(document);
      if (next === document) return;
      const error = await this.write(document, next);
      if (error) throw new Error(error);
      await this.syncDocument(next);
      this.emit("change");
    });
  }

  /** Queues the reader's request until an agent waits for it; returns an error message on refusal. */
  request(message: RequestMessage): Promise<string | undefined> {
    return this.serial(async () => {
      if (this.pending) return "Another request is waiting for the agent.";
      this.pending = message;
      this.emit("status");
      const [first] = this.waiters;
      if (first) {
        this.waiters.delete(first[0]);
        first[1](await this.deliver());
      }
      return undefined;
    });
  }

  addComment(
    markdown: string,
  ): Promise<{ revision: string; markdown: string }> {
    return this.serial(async () => {
      if (!markdown.trim()) throw new Error("A comment needs text.");
      const revision = randomUUID();
      this.store.comment = { revision, reply: markdown };
      await this.save();
      return { revision, markdown };
    });
  }

  readComment(): Promise<{ revision: string; markdown: string } | null> {
    return this.serial(async () => {
      const comment = this.store.comment;
      return comment?.reply === undefined
        ? null
        : {
            revision: comment.revision ?? comment.reply,
            markdown: comment.reply,
          };
    });
  }

  /** Withdraws the request unless the agent already has it. */
  withdraw(id: string): Promise<string | undefined> {
    return this.serial(async () => {
      if (this.pending?.id !== id)
        return this.delivered === id
          ? "The agent already picked up this request."
          : "No such request.";
      this.pending = undefined;
      this.emit("status");
      return undefined;
    });
  }

  /** Flushes the session event stream on Send, including declines, outdated blocks, and reader request. */
  private async deliver(): Promise<SessionEvent[]> {
    const message = this.pending;
    if (!message) {
      this.setAgent(this.waiters.size ? "listening" : "away");
      return [];
    }
    this.pending = undefined;
    this.delivered = message.id;

    const document = await this.readDocument();
    await this.syncDocument(document);

    const declined = this.take(message.declined);
    for (const suggestion of declined) {
      this.eventStream.clearForSuggestion(suggestion.id);
      this.eventStream.push({
        type: "suggestion.declined",
        suggestion: publicSuggestion(suggestion),
      });
    }

    const outdated = await this.documents
      .outdated(document, this.documentPath)
      .catch(() => []);
    if (outdated.length) {
      this.eventStream.push({ type: "blocks.outdated", blocks: outdated });
    }

    const { text, selection, selected } = message;
    this.eventStream.push({
      type: "reader.request",
      ...(text && { text }),
      ...(selection && { selection }),
      ...(selected && { selected }),
    });

    const events = this.eventStream.flush();
    if (declined.length || this.store.pendingEvents?.length) {
      await this.save();
    } else {
      await this.persist();
    }

    this.setAgent(this.waiters.size ? "listening" : "working");
    this.emit("status");
    return events;
  }

  status(): StatusMessage {
    return {
      type: "status",
      agent: this.agent,
      since: this.agentSince,
      ...(this.pending && { pending: this.pending }),
      ...(this.delivered && { delivered: this.delivered }),
    };
  }

  private setAgent(state: AgentState): void {
    if (state === this.agent) return;
    this.agent = state;
    this.agentSince = Date.now();
    this.emit("status");
  }

  /** Removes declined suggestions; ids the agent already removed are skipped. */
  private take(ids: string[] = []): Suggestion[] {
    const taken = this.store.suggestions.filter((s) => ids.includes(s.id));
    this.store.suggestions = this.store.suggestions.filter(
      (s) => !taken.includes(s),
    );
    return taken;
  }

  /** Works on an existing Markdown file instead of the scratch document; returns an error message on refusal. */
  setDocument(file: string): Promise<string | undefined> {
    return this.serial(async () => {
      const problem = await markdownFile(file);
      if (problem) return problem;
      const real = await fs.promises.realpath(file);
      const content = await fs.promises.readFile(real, "utf8");
      this.store = {
        nextId: this.store.nextId,
        suggestions: [],
        document: real,
        documentSnapshot: content,
      };
      this.eventStream.clear();
      this.pending = undefined;
      this.watch();
      await this.save();
      this.emit("status");
      return undefined;
    });
  }

  /** Resolves with the flushed session event stream on Send, or an empty list after the timeout. */
  wait(key: string | number, timeoutMs: number): Promise<SessionEvent[]> {
    if (this.pending) return this.serial(() => this.deliver());
    return new Promise((done) => {
      const timer = setTimeout(() => this.cancel(key), timeoutMs);
      this.waiters.set(key, (events) => {
        clearTimeout(timer);
        done(events);
      });
      this.setAgent("listening");
    });
  }

  /** Ends a wait without a request, so a cancelled one cannot consume it. */
  cancel(key: string | number): void {
    const waiter = this.waiters.get(key);
    if (!waiter) return;
    this.waiters.delete(key);
    if (!this.waiters.size) this.setAgent("away");
    waiter([]);
  }
}
