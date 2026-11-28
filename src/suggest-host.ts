import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import type * as vscode from "vscode";
import { escape } from "./util.js";
import { contained, filePath, git } from "./git.js";
import { SyntaxHighlighter } from "./syntax.js";
import { FileWatchers, type WatchTargets } from "./watchers.js";
import {
  captureInspection,
  describeCore,
  liveDiff,
  nearbyUncoveredRuns,
  overlaps,
  rangeCores,
  repositoryOf,
  splitRunProblems,
  stageCores,
  uncoveredCores,
  type Core,
  type FileDiff,
  type Span,
} from "./spans.js";
import {
  parseBlocks,
  navigationTargets,
  renderMarkdown,
  resolveBlocks,
  setApproval,
  type Block,
  type BlockContext,
  type NavigationTarget,
} from "./suggest-render.js";
import { markdownFile, Session, type Documents } from "./suggest-session.js";
import {
  decodePageMessage,
  type NavigateLineMessage,
  type NavigateMessage,
  type SuggestHostMessage,
} from "./suggest-protocol.js";
import {
  McpHttpServer,
  type McpCancellationToken,
  type McpToolHandler,
} from "./mcp.js";

interface Entry {
  session: Session;
  panel?: vscode.WebviewPanel;
  watchers: FileWatchers;
  positions: Map<string, { start: number; size: number }>;
  rendering: boolean;
  again: boolean;
  /** Set when the session is deleted, so queued approvals stop. */
  closed: boolean;
}

interface SessionInput {
  session: string;
}

interface CaptureInput extends SessionInput {
  files: { file: string; ranges?: string[] }[];
  block?: string;
}

const VIEW = "layoutSuggest.session";

/** Registers suggest sessions: their panels, commands and agent tools. */
export function registerSuggestHost(
  vscode: typeof import("vscode"),
  context: vscode.ExtensionContext,
): void {
  const storage = path.join(
    (context.storageUri ?? context.globalStorageUri).fsPath,
    "layout-suggest",
  );
  const entries = new Map<string, Entry>();
  const loading = new Map<string, Promise<Entry>>();
  let stagingWrites: Promise<unknown> = Promise.resolve();
  let opening: Promise<unknown> = Promise.resolve();
  let waits = 0;
  const syntax = new SyntaxHighlighter(vscode);
  context.subscriptions.push(syntax);

  async function allowed(root: string): Promise<boolean> {
    if (!vscode.workspace.isTrusted) return false;
    const folders = await Promise.all(
      (vscode.workspace.workspaceFolders ?? [])
        .filter((folder) => folder.uri.scheme === "file")
        .map((folder) => fs.realpath(folder.uri.fsPath).catch(() => "")),
    );
    return folders.some((folder) => folder && contained(folder, root));
  }

  function unsaved(file: string): boolean {
    return vscode.workspace.textDocuments.some(
      (d) => d.isDirty && d.uri.scheme === "file" && d.uri.fsPath === file,
    );
  }

  function blockContext(
    documentPath: string,
    positions?: Entry["positions"],
  ): BlockContext {
    return {
      documentPath,
      allowed,
      highlight: (file, text, wanted) =>
        syntax.highlightLines(file, text, wanted),
      positions,
      location,
    };
  }

  function headUri(diff: FileDiff, emptyWorking = false): vscode.Uri {
    return vscode.Uri.from({
      scheme: "layout-suggest-git",
      path: `/${emptyWorking ? "working" : "HEAD"}/${diff.file}`,
      query: JSON.stringify({
        root: diff.root,
        file: diff.file,
        head: emptyWorking || diff.base === null ? null : diff.head,
      }),
    });
  }

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider("layout-suggest-git", {
      async provideTextDocumentContent(uri) {
        const value: unknown = JSON.parse(uri.query);
        if (!value || typeof value !== "object")
          throw new Error("Invalid Git document.");
        const entry = value as Record<string, unknown>;
        filePath(entry.file);
        if (
          typeof entry.root !== "string" ||
          !(
            entry.head === null ||
            (typeof entry.head === "string" &&
              /^[0-9a-f]{40,64}$/.test(entry.head))
          )
        )
          throw new Error("Invalid Git document.");
        const root = await fs.realpath(entry.root);
        if (!(await allowed(root)) || (await repositoryOf(root)) !== root)
          throw new Error("The Git document is outside the open workspace.");
        return entry.head === null
          ? ""
          : git(root, ["show", `${entry.head}:${entry.file}`]);
      },
    }),
  );

  async function location(
    diff: FileDiff,
    target: NavigationTarget,
  ): Promise<string | undefined> {
    const uri = target.next
      ? vscode.Uri.file(path.join(diff.root, diff.file))
      : headUri(diff);
    const source = target.next ? diff.working : diff.base;
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      if (document.getText() !== source) return undefined;
      const symbols = await vscode.commands.executeCommand<
        (vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined
      >("vscode.executeDocumentSymbolProvider", uri);
      const range = target.next ?? target.old!;
      let found: string | undefined;
      let size = Infinity;
      const visit = (
        items: (vscode.DocumentSymbol | vscode.SymbolInformation)[],
        parents: string[],
      ): void => {
        for (const symbol of items) {
          const extent =
            "location" in symbol ? symbol.location.range : symbol.range;
          const names = [...parents, symbol.name];
          if (
            ![
              vscode.SymbolKind.Variable,
              vscode.SymbolKind.Constant,
              vscode.SymbolKind.Field,
              vscode.SymbolKind.Property,
              vscode.SymbolKind.EnumMember,
            ].includes(symbol.kind) &&
            extent.start.line <= range[0] - 1 &&
            extent.end.line >= range[1] - 1 &&
            extent.end.line - extent.start.line < size
          ) {
            found = names.join(".");
            size = extent.end.line - extent.start.line;
          }
          if ("children" in symbol) visit(symbol.children, names);
        }
      };
      visit(symbols ?? [], []);
      return found;
    } catch (error) {
      console.warn(
        `Suggest diff location lookup failed for ${diff.file}:`,
        error,
      );
      return undefined;
    }
  }

  function selection(
    document: vscode.TextDocument,
    lines: [number, number] | undefined,
    point: number,
  ): vscode.Selection {
    const start = Math.min(
      document.lineCount - 1,
      Math.max(0, (lines?.[0] ?? point) - 1),
    );
    const end = Math.min(
      document.lineCount - 1,
      Math.max(start, (lines?.[1] ?? point) - 1),
    );
    return new vscode.Selection(
      start,
      0,
      end,
      lines ? document.lineAt(end).text.length : 0,
    );
  }

  async function navigate(
    entry: Entry,
    message: NavigateMessage,
  ): Promise<void> {
    const markdown = await entry.session.readDocument();
    const { blocks } = parseBlocks(markdown);
    await resolveBlocks(blocks, blockContext(entry.session.documentPath));
    const block = blocks.find((block) => block.ref?.id === message.block);
    const target =
      block &&
      navigationTargets(block).find((target) => target.id === message.target);
    if (!block?.diff || !target || entry.closed)
      throw new Error(
        "The original location is unavailable. Capture the block again.",
      );
    await openDiffOrSource(entry, block.diff, message.type, target);
  }

  async function navigateLine(
    entry: Entry,
    message: NavigateLineMessage,
  ): Promise<void> {
    const markdown = await entry.session.readDocument();
    const { blocks } = parseBlocks(markdown);
    await resolveBlocks(blocks, blockContext(entry.session.documentPath));
    const block = blocks.find((block) => block.ref?.id === message.block);
    if (!block?.diff || block.problems.length || entry.closed)
      throw new Error(
        "The original location is unavailable. Capture the block again.",
      );
    let target: NavigationTarget;
    if (message.side === "new") {
      target = {
        id: "",
        next: [message.line, message.line],
        workingLine: message.line,
      };
    } else {
      const lines = block.diff.lines;
      const index = lines.findIndex((line) => line.old === message.line);
      const exact = index >= 0 ? lines[index].new : undefined;
      const following =
        index >= 0
          ? lines.slice(index + 1).find((line) => line.new !== undefined)?.new
          : undefined;
      const preceding =
        index >= 0
          ? lines
              .slice(0, index)
              .reverse()
              .find((line) => line.new !== undefined)?.new
          : undefined;
      target = {
        id: "",
        old: [message.line, message.line],
        workingLine: exact ?? following ?? (preceding ?? 0) + 1,
      };
    }
    await openDiffOrSource(
      entry,
      block.diff,
      message.side === "new" ? "source" : "diff",
      target,
    );
  }

  async function openDiffOrSource(
    entry: Entry,
    diff: FileDiff,
    mode: "source" | "diff",
    target: NavigationTarget,
  ): Promise<void> {
    const file = vscode.Uri.file(path.join(diff.root, diff.file));
    const column = entry.panel?.viewColumn ?? vscode.ViewColumn.Active;
    const working =
      diff.working === null
        ? undefined
        : await vscode.workspace.openTextDocument(file);
    if (working && working.getText() !== diff.working)
      throw new Error(
        "The working file has unsaved changes. Save it before navigating.",
      );
    if (mode === "source") {
      if (!working)
        throw new Error(
          "This file was deleted. Use Open diff to inspect its original location.",
        );
      const range = selection(working, target.next, target.workingLine);
      const editor = await vscode.window.showTextDocument(working, {
        viewColumn: column,
        preview: true,
        selection: range,
      });
      editor.selection = range;
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      return;
    }
    const before = headUri(diff);
    const after = working?.uri ?? headUri(diff, true);
    await vscode.commands.executeCommand(
      "vscode.diff",
      before,
      after,
      `${diff.file} (HEAD ↔ working)`,
      {
        viewColumn: column,
        preview: true,
        ...(working && {
          selection: selection(working, target.next, target.workingLine),
        }),
      },
    );
    // Opening a native diff can finish before its text editors are exposed.
    await new Promise<void>((resolve, reject) => {
      const desired = target.next ? after : before;
      const apply = (): void => {
        let found = false;
        for (const editor of vscode.window.visibleTextEditors) {
          const uri = editor.document.uri.toString();
          const old = uri === before.toString();
          if (!old && uri !== after.toString()) continue;
          if (
            column !== vscode.ViewColumn.Active &&
            editor.viewColumn !== undefined &&
            editor.viewColumn !== column
          )
            continue;
          const range = selection(
            editor.document,
            old ? target.old : target.next,
            old ? (target.old?.[0] ?? 1) : target.workingLine,
          );
          editor.selection = range;
          editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
          found ||= uri === desired.toString();
        }
        if (found) {
          clearTimeout(timeout);
          subscription.dispose();
          resolve();
        }
      };
      const subscription = vscode.window.onDidChangeVisibleTextEditors(apply);
      const timeout = setTimeout(() => {
        subscription.dispose();
        reject(
          new Error(
            "The comparison opened, but its target editor is unavailable.",
          ),
        );
      }, 3000);
      apply();
    });
  }

  async function watchTargets(blocks: Block[]): Promise<WatchTargets> {
    const gitPaths = new Set<string>();
    const files = new Set<string>();
    for (const root of new Set(blocks.flatMap((b) => b.root ?? []))) {
      const branch = (
        await git(root, ["symbolic-ref", "-q", "HEAD"], [0, 1])
      ).trim();
      for (const ref of [
        "index",
        "HEAD",
        "packed-refs",
        ...(branch ? [branch] : []),
      ])
        gitPaths.add(
          path.resolve(
            root,
            (await git(root, ["rev-parse", "--git-path", ref])).trim(),
          ),
        );
    }
    for (const block of blocks)
      if (block.root && block.ref)
        files.add(path.join(block.root, block.ref.file));
    return { gitPaths: [...gitPaths], files: [...files] };
  }

  function documents(entry: () => Entry): Documents {
    return {
      async render(markdown, documentPath, approvable, operation) {
        const rendering = blockContext(
          documentPath,
          approvable ? entry().positions : undefined,
        );
        rendering.imageUri = async (source) => {
          const webview = entry().panel?.webview;
          if (!webview) return undefined;
          const uri = await localResource(source, documentPath);
          return uri && webview.asWebviewUri(uri).toString();
        };
        rendering.htmlSource = async (source) => {
          const webview = entry().panel?.webview;
          if (!webview)
            throw new Error("Interactive HTML is unavailable in this view.");
          const uri = await localResource(source, documentPath);
          if (!uri || !/\.html?$/i.test(uri.fsPath))
            throw new Error(
              "Use an existing .html file inside the trusted workspace.",
            );
          const limit = 256 * 1024;
          if ((await fs.stat(uri.fsPath)).size > limit)
            throw new Error("Interactive HTML must not exceed 256 KiB.");
          const content = await fs.readFile(uri.fsPath, "utf8");
          if (Buffer.byteLength(content) > limit)
            throw new Error("Interactive HTML must not exceed 256 KiB.");
          const folder = vscode.Uri.joinPath(
            uri.with({ query: "", fragment: "" }),
            "..",
          );
          return {
            content,
            base: webview.asWebviewUri(folder).toString().replace(/\/?$/, "/"),
          };
        };
        const { html, blocks } = await renderMarkdown(
          markdown,
          rendering,
          approvable,
          operation,
        );
        if (approvable)
          void entry()
            .watchers.update(watchTargets(blocks))
            .catch(() => {});
        return html;
      },
      async outdated(markdown, documentPath) {
        const { blocks } = parseBlocks(markdown);
        await resolveBlocks(blocks, blockContext(documentPath));
        return blocks
          .filter((b) => !b.approved && (b.invalid || b.problems.length))
          .map((b) => ({
            id: b.ref?.id ?? "",
            file: b.ref?.file ?? "",
            problems: b.invalid ? [b.invalid] : b.problems,
          }));
      },
      unsaved,
    };
  }

  async function openLink(entry: Entry, rawHref: string): Promise<void> {
    const href = rawHref.trim();
    if (!href || href.startsWith("//"))
      throw new Error("Unsupported link target.");
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href)?.[1].toLowerCase();
    if (scheme === "http" || scheme === "https" || scheme === "mailto") {
      await vscode.env.openExternal(vscode.Uri.parse(href));
      return;
    }
    const lineMatch = /^(.+?):(\d+)(?::\d+)?(?:#.*)?$/.exec(href);
    const bareFileLine =
      scheme !== undefined &&
      lineMatch !== null &&
      !["javascript", "vbscript", "data", "blob", "command", "vscode"].includes(
        scheme,
      ) &&
      !lineMatch[1].includes(":");
    if (scheme && scheme !== "file" && !bareFileLine)
      throw new Error(`Unsupported link scheme: ${scheme}:`);
    let uri = bareFileLine
      ? undefined
      : await localResource(href, entry.session.documentPath);
    let line: number | undefined;
    if (!uri && lineMatch) {
      uri = await localResource(lineMatch[1], entry.session.documentPath);
      if (uri) line = Number.parseInt(lineMatch[2], 10);
    }
    if (!uri)
      throw new Error(
        "Link target not found or outside the trusted workspace.",
      );
    const stat = await fs.stat(uri.fsPath).catch(() => undefined);
    if (!stat?.isFile()) throw new Error("Link target is not a file.");
    if (line === undefined && uri.fragment) {
      const frag = /^L(\d+)(?:-L?\d+)?$/i.exec(uri.fragment);
      if (frag) line = Number.parseInt(frag[1], 10);
    }
    const fileUri = vscode.Uri.file(uri.fsPath);
    const viewColumn = entry.panel?.viewColumn ?? vscode.ViewColumn.Active;
    if (line !== undefined && line >= 1) {
      const doc = await vscode.workspace.openTextDocument(fileUri);
      const range = selection(doc, [line, line], line);
      const editor = await vscode.window.showTextDocument(doc, {
        viewColumn,
        preview: true,
        selection: range,
      });
      editor.selection = range;
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      return;
    }
    await vscode.commands.executeCommand("vscode.open", fileUri, {
      viewColumn,
      preview: true,
    });
  }

  async function localResource(
    source: string,
    documentPath: string,
  ): Promise<vscode.Uri | undefined> {
    if (!source || source.startsWith("//")) return undefined;
    let uri: vscode.Uri;
    try {
      uri = vscode.Uri.parse(new URL(source, pathToFileURL(documentPath)).href);
    } catch (error) {
      if (error instanceof TypeError) return undefined;
      throw error;
    }
    if (uri.scheme !== "file") return undefined;
    let real: string;
    try {
      real = await fs.realpath(uri.fsPath);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ENOENT" ||
        (error as NodeJS.ErrnoException).code === "ENOTDIR"
      )
        return undefined;
      throw error;
    }
    if (!(await allowed(real))) return undefined;
    return vscode.Uri.file(real).with({
      query: uri.query,
      fragment: uri.fragment,
    });
  }

  function post(entry: Entry, message: SuggestHostMessage): void {
    void entry.panel?.webview.postMessage(message);
  }

  async function render(entry: Entry): Promise<void> {
    if (!entry.panel) return;
    if (entry.rendering) {
      entry.again = true;
      return;
    }
    entry.rendering = true;
    try {
      post(entry, await entry.session.view());
    } catch (error) {
      console.error(
        `Suggest view render failed for ${entry.session.name}:`,
        error,
      );
    } finally {
      entry.rendering = false;
      if (entry.again) {
        entry.again = false;
        void render(entry);
      }
    }
  }

  function validName(name: unknown): name is string {
    return typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name);
  }

  async function sessionNames(): Promise<string[]> {
    const names = await fs.readdir(storage).catch(() => []);
    return names.filter(validName).sort();
  }

  /** The document a stored session works on, without loading it. */
  async function storedDocument(name: string): Promise<string | undefined> {
    try {
      const store = JSON.parse(
        await fs.readFile(path.join(storage, name, "suggestions.json"), "utf8"),
      ) as { document?: unknown };
      return typeof store.document === "string" ? store.document : undefined;
    } catch {
      return undefined;
    }
  }

  function load(name: string): Promise<Entry> {
    const loaded = entries.get(name);
    if (loaded) return Promise.resolve(loaded);
    let task = loading.get(name);
    if (!task) {
      task = (async () => {
        const document = await storedDocument(name);
        if (
          document &&
          !(await allowed(await fs.realpath(document).catch(() => document)))
        )
          throw new Error(
            `The document of session ${name} is outside the open workspace.`,
          );
        const entry: Entry = {
          session: new Session(
            path.join(storage, name),
            documents(() => entry),
          ),
          watchers: new FileWatchers(vscode, () => entry.session.refresh()),
          positions: new Map(),
          rendering: false,
          again: false,
          closed: false,
        };
        await entry.session.start();
        entry.session.on("change", () => void render(entry));
        entry.session.on("status", () => post(entry, entry.session.status()));
        entries.set(name, entry);
        return entry;
      })().finally(() => loading.delete(name));
      loading.set(name, task);
    }
    return task;
  }

  /** A loaded session the agent names; it must exist already. */
  async function named(input: unknown): Promise<Entry> {
    const name = (input as Partial<SessionInput> | undefined)?.session;
    if (!validName(name) || !(await sessionNames()).includes(name))
      throw new Error(
        `Unknown session ${String(name)}. Start one with guidedReview_openSession.`,
      );
    return load(name);
  }

  async function uniqueName(base: string): Promise<string> {
    const taken = new Set(await sessionNames());
    const slug =
      base
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^[-_]+|-+$/g, "")
        .slice(0, 50) || "session";
    let name = slug;
    for (let n = 2; taken.has(name); n++) name = `${slug}-${n}`;
    return name;
  }

  /**
   * Joins the suggestion session of a Markdown file, or starts one with a blank document.
   * Opens run one at a time, so two cannot take the same name.
   */
  function open(file?: string): Promise<Entry> {
    const task = opening.catch(() => {}).then(() => openNow(file));
    opening = task;
    return task;
  }

  async function openNow(file?: string): Promise<Entry> {
    if (!vscode.workspace.isTrusted)
      throw new Error("The suggest view requires a trusted workspace.");
    if (file === undefined) return load(await uniqueName("scratch"));
    const problem = await markdownFile(file);
    if (problem) throw new Error(problem);
    const real = await fs.realpath(file);
    if (!(await allowed(real)))
      throw new Error("The document is outside the open workspace.");
    for (const name of await sessionNames())
      if ((await storedDocument(name)) === real) return load(name);
    const entry = await load(await uniqueName(path.parse(real).name));
    const error = await entry.session.setDocument(real);
    if (error) throw new Error(error);
    return entry;
  }

  async function show(
    entry: Entry,
    restored?: vscode.WebviewPanel,
  ): Promise<void> {
    const template = await fs.readFile(
      vscode.Uri.joinPath(context.extensionUri, "media", "suggest.html").fsPath,
      "utf8",
    );
    if (entry.closed) throw new Error("The session was deleted while opening.");
    if (entry.panel) {
      if (restored) restored.dispose();
      entry.panel.reveal();
      return;
    }
    const title = `Suggest: ${entry.session.name}`;
    const options = {
      enableScripts: true,
      localResourceRoots: [
        context.extensionUri,
        ...(vscode.workspace.workspaceFolders ?? [])
          .filter((folder) => folder.uri.scheme === "file")
          .map((folder) => folder.uri),
      ],
    };
    // VS Code revives restored tabs only once they show; replace this session's unrevived tab.
    const stale = restored
      ? []
      : vscode.window.tabGroups.all
          .flatMap((group) => group.tabs)
          .filter(
            (tab) =>
              tab.input instanceof vscode.TabInputWebview &&
              tab.input.viewType.endsWith(VIEW) &&
              tab.label === title,
          );
    const panel =
      restored ??
      vscode.window.createWebviewPanel(
        VIEW,
        title,
        stale[0]?.group.viewColumn ?? vscode.ViewColumn.Active,
        {
          ...options,
          retainContextWhenHidden: true,
          enableFindWidget: true,
        },
      );
    if (stale.length) void vscode.window.tabGroups.close(stale);
    panel.title = title;
    panel.webview.options = options;
    try {
      panel.webview.html = webviewHtml(
        template,
        vscode,
        panel.webview,
        context.extensionUri,
      );
    } catch (error) {
      panel.dispose();
      throw error;
    }
    entry.panel = panel;
    const subscriptions = [
      panel.webview.onDidReceiveMessage((message: unknown) =>
        handle(entry, message),
      ),
    ];
    panel.onDidDispose(() => {
      subscriptions.forEach((s) => s.dispose());
      if (entry.panel === panel) entry.panel = undefined;
    });
  }

  async function approve(
    entry: Entry,
    id: string,
    fingerprint: string,
  ): Promise<void> {
    if (!vscode.workspace.isTrusted)
      throw new Error("Approval requires a trusted workspace.");
    const session = entry.session;
    const find = async (document: string): Promise<Block | undefined> => {
      const { blocks } = parseBlocks(document);
      await resolveBlocks(blocks, blockContext(session.documentPath));
      return blocks.find((b) => b.ref?.id === id);
    };
    const check = (diff: FileDiff): void => {
      if (entry.closed)
        throw new Error("The session was deleted. Nothing was staged.");
      if (unsaved(session.documentPath))
        throw new Error(
          "The document has unsaved changes in an editor. Save them first.",
        );
      if (unsaved(path.join(diff.root, diff.file)))
        throw new Error(`Save ${diff.file} before approving.`);
    };
    // Staging and the approval mark happen in one session edit, so no accept replaces the block in between.
    await session.edit(async (document) => {
      const block = await find(document);
      if (
        !block?.diff ||
        !block.cores ||
        !block.groups ||
        block.approved ||
        block.fingerprint !== fingerprint
      )
        throw new Error(
          "The block changed. Review the updated diff before staging.",
        );
      const diff: FileDiff = block.diff;
      const cores: Core[] = block.cores;
      const groups = block.groups;
      check(diff);
      const task = stagingWrites
        .catch(() => {})
        .then(() =>
          stageCores(
            diff,
            cores,
            async () => {
              check(diff);
              // The approval mark goes into this text; refuse if it changed, before anything is staged.
              const current = await session.readDocument();
              if (current !== document)
                throw new Error("The document changed. Nothing was staged.");
              const fresh = await find(current);
              if (fresh?.fingerprint !== fingerprint || fresh.approved)
                throw new Error(
                  "Content changed before the changes could be staged.",
                );
            },
            () => {
              if (entry.closed)
                throw new Error("The session was deleted. Nothing was staged.");
            },
          ),
        );
      stagingWrites = task;
      await task;
      if (entry.closed)
        throw new Error("The session was deleted after staging.");
      return setApproval(document, id, groups);
    });
  }

  async function handle(entry: Entry, raw: unknown): Promise<void> {
    const message = decodePageMessage(raw);
    if (!message) return;
    const session = entry.session;
    if (message.type === "ready") {
      post(entry, session.status());
      return render(entry);
    }
    let error: string | undefined;
    try {
      switch (message.type) {
        case "malformed":
          error = "Malformed message.";
          break;
        case "accept":
          error = await session.accept(message.id, message.fingerprint);
          break;
        case "request": {
          const { call: _call, ...request } = message;
          error = await session.request(request);
          break;
        }
        case "cancel":
          error = await session.withdraw(message.id);
          break;
        case "open":
          await vscode.window.showTextDocument(
            vscode.Uri.file(session.documentPath),
            { viewColumn: entry.panel?.viewColumn ?? vscode.ViewColumn.Active },
          );
          break;
        case "source":
        case "diff":
          await navigate(entry, message);
          break;
        case "sourceLine":
          await navigateLine(entry, message);
          break;
        case "openLink":
          await openLink(entry, message.href);
          break;
        case "approve":
          await approve(entry, message.block, message.fingerprint);
          break;
        case "unapprove":
          await session.edit(async (document) =>
            setApproval(document, message.block, undefined),
          );
          break;
      }
    } catch (failure) {
      error = (failure as Error).message;
    }
    post(entry, { type: "reply", call: message.call, ...(error && { error }) });
  }

  async function capture(entry: Entry, input: CaptureInput): Promise<object> {
    if (!Array.isArray(input.files) || !input.files.length)
      throw new Error("files must list at least one file.");
    const documentPath = entry.session.documentPath;
    const { blocks } = parseBlocks(await entry.session.readDocument());
    await resolveBlocks(blocks, blockContext(documentPath));
    let otherBlocksPromise:
      Promise<{ session: string; folder: string; block: Block }[]> | undefined;
    const otherBlocks = () =>
      (otherBlocksPromise ??= loadOtherSessionBlocks(entry.session.name));
    const results: object[] = [];
    for (const { file, ranges } of input.files) {
      const problems: string[] = [];
      try {
        if (typeof file !== "string" || !path.isAbsolute(file))
          throw new Error(`Use an absolute file path: ${String(file)}`);
        const real = path.join(
          await fs.realpath(path.dirname(file)),
          path.basename(file),
        );
        const root = await repositoryOf(path.dirname(real));
        if (!(await allowed(root)))
          throw new Error("The file is outside the open workspace.");
        const relative = path.relative(root, real).split(path.sep).join("/");
        const diff = await liveDiff(root, relative);
        const taken = blocks.flatMap((b) =>
          b.root === root &&
          b.ref?.file === relative &&
          b.ref.id !== input.block &&
          b.cores
            ? b.cores.map((core) => ({ core, id: b.ref!.id }))
            : [],
        );
        let cores: Core[];
        if (ranges?.length) {
          const parsed = rangeCores(diff, ranges);
          problems.push(...parsed.problems);
          cores = [];
          for (const core of parsed.cores) {
            const other =
              taken.find((t) => overlaps(core, t.core, diff))?.id ??
              (cores.some((c) => overlaps(core, c, diff))
                ? "this call"
                : undefined);
            if (other)
              problems.push(
                `Lines ${describeCore(diff, core)} overlap ${other === "this call" ? "another range" : `block ${other}`}.`,
              );
            else cores.push(core);
          }
        } else
          cores = uncoveredCores(
            diff,
            taken.map((t) => t.core),
          );
        const spans: (Span & { shows: string })[] = [];
        const captured: Core[] = [];
        for (const core of cores) {
          const span = diff.span(core);
          if (span) {
            spans.push({ ...span, shows: describeCore(diff, core) });
            captured.push(core);
          } else
            problems.push(
              `Lines ${describeCore(diff, core)} repeat too often to anchor uniquely.`,
            );
        }
        problems.push(...splitRunProblems(diff, captured));
        const notes: string[] = [];
        if (ranges?.length && captured.length) {
          for (const run of nearbyUncoveredRuns(
            diff,
            captured,
            taken.map((t) => t.core),
          ))
            notes.push(
              `Uncovered change run (${describeCore(diff, run)}) sits within a few context lines of this capture.`,
            );
        }
        if (captured.length)
          notes.push(
            ...(await otherSessionOverlaps(
              await otherBlocks(),
              root,
              relative,
              captured,
              diff,
            )),
          );
        const repo =
          path
            .relative(path.dirname(documentPath), root)
            .split(path.sep)
            .join("/") || ".";
        results.push({
          file,
          ...(spans.length && {
            block: {
              repo,
              file: relative,
              spans: spans.map(({ shows: _shows, ...span }) => span),
            },
            shows: spans.map((s) => s.shows),
            inspection: captureInspection(diff, spans, captured),
          }),
          ...(!ranges?.length && !spans.length && { covered: true }),
          ...(problems.length && { problems }),
          ...(notes.length && { notes }),
        });
      } catch (error) {
        results.push({
          file,
          problems: [...problems, (error as Error).message],
        });
      }
    }
    return { files: results };
  }

  /** Loads unapproved blocks from all other sessions once per capture call. */
  async function loadOtherSessionBlocks(
    currentSession: string,
  ): Promise<{ session: string; folder: string; block: Block }[]> {
    const found: { session: string; folder: string; block: Block }[] = [];
    for (const name of await sessionNames()) {
      if (name === currentSession) continue;
      const docPath = await storedDocument(name);
      const target = docPath ?? path.join(storage, name, "document.md");
      const realDoc = await fs.realpath(target).catch(() => undefined);
      if (!realDoc || (docPath && !(await allowed(realDoc)))) continue;
      const markdown = await fs
        .readFile(realDoc, "utf8")
        .catch(() => undefined);
      if (!markdown) continue;
      const folder = path.dirname(realDoc);
      for (const block of parseBlocks(markdown).blocks)
        if (block.ref && !block.approved)
          found.push({ session: name, folder, block });
    }
    return found;
  }

  /** Reports unapproved blocks in other sessions that overlap the captured cores. */
  async function otherSessionOverlaps(
    candidates: { session: string; folder: string; block: Block }[],
    root: string,
    file: string,
    cores: Core[],
    diff: FileDiff,
  ): Promise<string[]> {
    const notes: string[] = [];
    for (const { session, folder, block } of candidates) {
      if (!block.ref || block.ref.file !== file) continue;
      const blockRoot = await fs
        .realpath(path.resolve(folder, block.ref.repo))
        .catch(() => undefined);
      if (blockRoot !== root) continue;
      for (const span of block.ref.spans) {
        const found = diff.locate(span);
        if ("problem" in found) continue;
        const hit = cores.find((core) => overlaps(core, found.core, diff));
        if (hit) {
          notes.push(
            `Lines ${describeCore(diff, hit)} also appear in unapproved block "${block.ref.id}" of session "${session}".`,
          );
          break;
        }
      }
    }
    return notes;
  }

  async function deleteSessions(): Promise<void> {
    const names = await sessionNames();
    if (!names.length) {
      void vscode.window.showInformationMessage(
        "There are no suggest sessions.",
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(
      await Promise.all(
        names.map(async (name) => {
          const document = await storedDocument(name);
          return {
            label: name,
            description: document
              ? vscode.workspace.asRelativePath(document)
              : "Dictation",
          };
        }),
      ),
      { canPickMany: true, placeHolder: "Choose the sessions to delete" },
    );
    for (const { label } of picked ?? []) {
      const entry =
        entries.get(label) ??
        (await loading.get(label)?.catch(() => undefined));
      if (entry) {
        entry.closed = true;
        entry.panel?.dispose();
        entry.session.close();
        entry.watchers.dispose();
        entries.delete(label);
      }
      // Only session state goes: suggestions and the scratch file, never the opened document.
      await fs.rm(path.join(storage, label), { recursive: true, force: true });
    }
  }

  async function pickSession(existingOnly = false): Promise<void> {
    if (!vscode.workspace.isTrusted)
      throw new Error("The suggest view requires a trusted workspace.");
    const names = await sessionNames();
    if (existingOnly && !names.length) {
      void vscode.window.showInformationMessage(
        "There are no suggest sessions.",
      );
      return;
    }
    const picked = await vscode.window.showQuickPick(
      [
        ...(existingOnly
          ? []
          : [{ label: "New suggestion session", name: undefined }]),
        ...(await Promise.all(
          names.map(async (name) => {
            const document = await storedDocument(name);
            return {
              label: name,
              description: document
                ? vscode.workspace.asRelativePath(document)
                : "Blank document",
              name,
            };
          }),
        )),
      ],
      { placeHolder: "Open a suggestion session" },
    );
    if (!picked) return;
    await show(picked.name ? await load(picked.name) : await open());
  }

  async function openCommand(uri?: unknown): Promise<void> {
    let file: string | undefined;
    if (uri instanceof vscode.Uri) file = uri.fsPath;
    else {
      const editor = vscode.window.activeTextEditor?.document;
      if (editor?.languageId === "markdown" && editor.uri.scheme === "file")
        file = editor.uri.fsPath;
      else return pickSession();
    }
    await show(await open(file));
  }

  function run(task: () => Promise<void>): Promise<void> {
    return task().catch((error: unknown) => {
      void vscode.window.showErrorMessage(
        `Suggest view: ${(error as Error).message}`,
      );
    });
  }

  function result(value: unknown): vscode.LanguageModelToolResult {
    return new vscode.LanguageModelToolResult([
      new vscode.LanguageModelTextPart(JSON.stringify(value)),
    ]);
  }

  // Inputs are untrusted JSON; each handler checks the fields it uses.
  function contentOption(value: unknown, fallback: boolean): boolean {
    if (value === undefined) return fallback;
    if (typeof value !== "boolean")
      throw new Error("includeContent must be a boolean.");
    return value;
  }

  const tools: [
    string,
    string,
    (input: never, token: McpCancellationToken) => Promise<unknown>,
  ][] = [
    [
      "listSessions",
      "Listing suggestion sessions",
      async () =>
        Promise.all(
          (await sessionNames()).map(async (name) => ({
            session: name,
            document:
              (await storedDocument(name)) ??
              path.join(storage, name, "document.md"),
            open: !!entries.get(name)?.panel,
          })),
        ),
    ],
    [
      "openSession",
      "Opening a suggestion session",
      async (input: { path?: unknown } | undefined) => {
        if (input?.path !== undefined && typeof input.path !== "string")
          throw new Error("path must be a string.");
        const entry = await open(input?.path);
        await show(entry);
        return {
          session: entry.session.name,
          document: entry.session.documentPath,
        };
      },
    ],
    [
      "waitForFeedback",
      "Waiting for the reader",
      async (
        input: SessionInput & {
          timeoutSeconds?: number;
          includeContent?: unknown;
        },
        token,
      ) => {
        const includeContent = contentOption(input.includeContent, false);
        const entry = await named(input);
        const seconds =
          typeof input.timeoutSeconds === "number"
            ? Math.min(600, Math.max(1, input.timeoutSeconds))
            : 60;
        const key = ++waits;
        const listener = token.onCancellationRequested(() =>
          entry.session.cancel(key),
        );
        try {
          const events = await entry.session.wait(key, seconds * 1000);
          return {
            session: entry.session.name,
            document: entry.session.documentPath,
            events,
            suggestions: await entry.session.list({ includeContent }),
          };
        } finally {
          listener.dispose();
        }
      },
    ],
    [
      "addSuggestions",
      "Adding suggestions",
      async (
        input: SessionInput & { suggestions?: unknown; index?: unknown },
      ) => {
        if (!Array.isArray(input.suggestions))
          throw new Error("suggestions must be an array.");
        const index = input.index === undefined ? 0 : input.index;
        if (
          typeof index !== "number" ||
          !Number.isSafeInteger(index) ||
          index < 0
        )
          throw new Error("index must be a non-negative integer.");
        return (await named(input)).session.add(input.suggestions, index);
      },
    ],
    [
      "moveSuggestions",
      "Moving suggestions",
      async (input: SessionInput & { ids?: unknown; index?: unknown }) => {
        const ids = input.ids;
        if (
          !Array.isArray(ids) ||
          !ids.length ||
          !ids.every((id) => typeof id === "string" && id.length > 0)
        )
          throw new Error("ids must be a non-empty array of strings.");
        if (
          typeof input.index !== "number" ||
          !Number.isSafeInteger(input.index) ||
          input.index < 0
        )
          throw new Error("index must be a non-negative integer.");
        return (await named(input)).session.move(ids, input.index);
      },
    ],
    [
      "removeSuggestions",
      "Removing suggestions",
      async (input: SessionInput & { ids?: unknown }) => {
        const ids = input.ids;
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
          throw new Error("ids must be an array of strings.");
        return (await named(input)).session.remove(ids);
      },
    ],
    [
      "listSuggestions",
      "Listing suggestions",
      async (
        input: SessionInput & { ids?: unknown; includeContent?: unknown },
      ) => {
        const includeContent = contentOption(input.includeContent, true);
        const ids = input.ids;
        if (
          ids !== undefined &&
          (!Array.isArray(ids) ||
            !ids.every((id) => typeof id === "string" && id.length > 0))
        )
          throw new Error("ids must be an array of nonempty strings.");
        return (await named(input)).session.list({ ids, includeContent });
      },
    ],
    [
      "addComment",
      "Adding a session comment",
      async (input: SessionInput & { markdown?: unknown }) => {
        if (typeof input.markdown !== "string")
          throw new Error("markdown must be a string.");
        return (await named(input)).session.addComment(input.markdown);
      },
    ],
    [
      "readComment",
      "Reading the latest session comment",
      async (input: SessionInput) => ({
        comment: await (await named(input)).session.readComment(),
      }),
    ],
    [
      "captureCodeChanges",
      "Capturing code changes",
      async (input: CaptureInput) => capture(await named(input), input),
    ],
  ];
  for (const [name, message, invoke] of tools)
    context.subscriptions.push(
      vscode.lm.registerTool(`guidedReview_${name}`, {
        prepareInvocation: () => ({ invocationMessage: message }),
        async invoke(options, token) {
          return result(await invoke(options.input as never, token));
        },
      }),
    );

  let mcpServer: McpHttpServer | undefined;
  let mcpPort = 0;
  let mcpDisposed = false;
  let mcpSync: Promise<void> = Promise.resolve();

  function configuredMcpPort(): number {
    const value = vscode.workspace
      .getConfiguration("guidedCodeReview")
      .get<number>("mcpPort", 0);
    return typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= 65535
      ? value
      : 0;
  }

  async function loadMcpTools(): Promise<{
    version: string;
    handlers: McpToolHandler[];
  }> {
    const manifestPath = vscode.Uri.joinPath(
      context.extensionUri,
      "package.json",
    ).fsPath;
    const pkg = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
      version?: string;
      contributes?: {
        languageModelTools?: {
          name: string;
          modelDescription?: string;
          inputSchema?: Record<string, unknown>;
        }[];
      };
    };
    const specs = new Map(
      (pkg.contributes?.languageModelTools ?? []).map((spec) => [
        spec.name,
        spec,
      ]),
    );
    const handlers: McpToolHandler[] = tools.map(([name, message, invoke]) => {
      const fullName = `guidedReview_${name}`;
      const spec = specs.get(fullName);
      return {
        name: fullName,
        description: spec?.modelDescription ?? message,
        inputSchema: spec?.inputSchema ?? {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        invoke: (input, token) => invoke(input as never, token),
      };
    });
    return { version: pkg.version ?? "0.0.0", handlers };
  }

  function syncMcp(): Promise<void> {
    const task = mcpSync
      .catch(() => {})
      .then(async () => {
        const desired =
          !mcpDisposed && vscode.workspace.isTrusted ? configuredMcpPort() : 0;
        if (desired === mcpPort && (desired === 0 || mcpServer)) return;
        if (mcpServer) {
          const previous = mcpServer;
          mcpServer = undefined;
          mcpPort = 0;
          await previous.close();
        }
        if (desired === 0 || mcpDisposed) return;
        try {
          const { version, handlers } = await loadMcpTools();
          if (mcpDisposed) return;
          const server = new McpHttpServer({
            port: desired,
            version,
            instructions:
              "Guided Review suggestion sessions for Markdown docs and live code diffs. Read skills/guided-review/SKILL.md before making suggestions. All document edits go through suggestions; wait for reader feedback with guidedReview_waitForFeedback.",
            isTrusted: () => vscode.workspace.isTrusted,
            tools: handlers,
          });
          await server.start();
          if (mcpDisposed) {
            await server.close();
            return;
          }
          mcpServer = server;
          mcpPort = desired;
        } catch (error) {
          console.warn(
            `Guided Review MCP server failed to listen on 127.0.0.1:${desired}:`,
            error,
          );
        }
      });
    mcpSync = task;
    return task;
  }

  void syncMcp();

  function rehighlight(): void {
    syntax.invalidate();
    for (const entry of entries.values()) entry.session.refresh();
  }

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "layoutSuggest.openSession",
      (uri?: unknown) => run(() => openCommand(uri)),
    ),
    vscode.commands.registerCommand("layoutSuggest.openExistingSession", () =>
      run(() => pickSession(true)),
    ),
    vscode.commands.registerCommand("layoutSuggest.deleteSession", () =>
      run(deleteSessions),
    ),
    vscode.window.registerWebviewPanelSerializer(VIEW, {
      async deserializeWebviewPanel(panel, state: unknown) {
        const name = (state as { session?: unknown } | undefined)?.session;
        if (!validName(name) || !(await sessionNames()).includes(name)) {
          panel.dispose();
          return;
        }
        await show(await load(name), panel);
      },
    }),
    vscode.window.onDidChangeActiveColorTheme(rehighlight),
    vscode.extensions.onDidChange(rehighlight),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void syncMcp()),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("guidedCodeReview.mcpPort"))
        void syncMcp();
      if (
        [
          "workbench.colorTheme",
          "workbench.colorCustomizations",
          "editor.tokenColorCustomizations",
          "files.associations",
          "guidedCodeReview.syntaxHighlighting",
        ].some((key) => event.affectsConfiguration(key))
      )
        rehighlight();
    }),
    {
      dispose() {
        mcpDisposed = true;
        void syncMcp();
        for (const entry of entries.values()) {
          entry.session.close();
          entry.watchers.dispose();
        }
      },
    },
  );
}

function webviewHtml(
  template: string,
  vscode: typeof import("vscode"),
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
): string {
  function asset(...parts: string[]): string {
    return webview
      .asWebviewUri(vscode.Uri.joinPath(extensionUri, ...parts))
      .toString();
  }
  const values: Record<string, string> = {
    nonce: crypto.randomBytes(20).toString("hex"),
    cspSource: webview.cspSource,
    styleUri: asset("media", "suggest.css"),
    clientUri: asset("out", "media", "suggest.mjs"),
    mermaidUri: asset("node_modules", "mermaid", "dist", "mermaid.esm.min.mjs"),
  };
  const used = new Set<string>();
  const html = template.replace(/\{\{([^{}]+)\}\}/g, (_match, key: string) => {
    if (!Object.hasOwn(values, key))
      throw new Error(`Unknown webview template placeholder: ${key}`);
    used.add(key);
    return escape(values[key]);
  });
  for (const key of Object.keys(values))
    if (!used.has(key))
      throw new Error(`Missing webview template placeholder: ${key}`);
  return html;
}
