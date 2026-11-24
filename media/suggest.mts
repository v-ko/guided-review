import type { Mermaid } from "mermaid";
import { diagramTheme } from "./theme.mjs";
import { fromEmbed, replaceKeepingFrames, startEmbeds } from "./embeds.mjs";
import { diffText, findQuote, matchText } from "./match.mjs";
import type {
  AgentState,
  PageAction,
  PageMessage,
  RenderMessage,
  RequestMessage,
  SelectedText,
  StatusMessage,
  SuggestHostMessage,
  SuggestionView,
} from "../src/suggest-protocol.js";

interface VsCodeApi {
  getState(): ViewState | undefined;
  setState(state: ViewState): void;
  postMessage(message: PageMessage): void;
}

interface ViewState {
  session?: string;
  documentWidth?: number;
  commentHeight?: number;
  commentCollapsed?: boolean;
  commentRevision?: string;
}

declare function acquireVsCodeApi(): VsCodeApi;

function requiredElement<T extends HTMLElement = HTMLElement>(
  id: string,
  type?: new () => T,
): T {
  const element = document.getElementById(id);
  if (!(element instanceof (type ?? HTMLElement)))
    throw new Error(`Missing required element: ${id}`);
  return element as T;
}

const documentView = requiredElement("document");
const suggestionsView = requiredElement("suggestions");
const statusView = requiredElement("status");
const promptForm = requiredElement("prompt", HTMLFormElement);
const promptText = requiredElement("prompt-text", HTMLInputElement);
const promptSend = requiredElement("prompt-send", HTMLButtonElement);
const promptCancel = requiredElement("prompt-cancel", HTMLButtonElement);
const commentPanel = requiredElement("comment-panel");
const commentToggle = requiredElement("comment-toggle", HTMLButtonElement);
const commentReply = requiredElement("comment-reply");
const main = document.querySelector("main")!;
const sidebar = requiredElement("sidebar");
const selectionView = requiredElement("selection");
const selectionSource = requiredElement("selection-source");
const selectionText = requiredElement("selection-text");
const declinedView = requiredElement("declined");
const documentName = requiredElement("document-name");
const agentView = requiredElement("agent");

const vscode = acquireVsCodeApi();
const viewState: ViewState = vscode.getState() ?? {};
function saveViewState(): void {
  vscode.setState(viewState);
}
function setCommentCollapsed(collapsed: boolean): void {
  viewState.commentCollapsed = collapsed;
  commentPanel.classList.toggle("collapsed", collapsed);
  commentToggle.setAttribute("aria-expanded", String(!collapsed));
  saveViewState();
}
setCommentCollapsed(viewState.commentCollapsed === true);
function setDocumentWidth(value: number): void {
  viewState.documentWidth = Math.max(20, Math.min(80, value));
  main.style.setProperty("--document-width", `${viewState.documentWidth}%`);
  const divider = requiredElement("column-divider");
  divider.setAttribute(
    "aria-valuenow",
    String(Math.round(viewState.documentWidth)),
  );
  divider.setAttribute("aria-valuemin", "20");
  divider.setAttribute("aria-valuemax", "80");
}
function setCommentHeight(value: number): void {
  const limit = sidebar.clientHeight * 0.65;
  const minimum = Math.min(160, limit);
  viewState.commentHeight = Math.max(minimum, Math.min(limit, value));
  commentPanel.style.setProperty(
    "--comment-height",
    `${viewState.commentHeight}px`,
  );
  const divider = requiredElement("comment-divider");
  divider.setAttribute(
    "aria-valuenow",
    String(Math.round(viewState.commentHeight)),
  );
  divider.setAttribute("aria-valuemin", String(Math.round(minimum)));
  divider.setAttribute("aria-valuemax", String(Math.round(limit)));
}
setDocumentWidth(viewState.documentWidth ?? 60);
setCommentHeight(viewState.commentHeight ?? 200);
function resizer(
  element: HTMLElement,
  move: (event: PointerEvent) => void,
  step: (event: KeyboardEvent) => void,
): void {
  element.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    element.setPointerCapture(event.pointerId);
    element.classList.add("dragging");
  });
  element.addEventListener("pointermove", (event) => {
    if (element.hasPointerCapture(event.pointerId)) move(event);
  });
  const finish = () => {
    element.classList.remove("dragging");
    saveViewState();
  };
  element.addEventListener("lostpointercapture", finish);
  element.addEventListener("pointerup", (event) => {
    if (element.hasPointerCapture(event.pointerId))
      element.releasePointerCapture(event.pointerId);
  });
  element.addEventListener("keydown", (event) => {
    if (
      !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)
    )
      return;
    event.preventDefault();
    step(event);
    saveViewState();
  });
}
resizer(
  requiredElement("column-divider"),
  (event) => {
    const bounds = main.getBoundingClientRect();
    setDocumentWidth((100 * (event.clientX - bounds.left)) / bounds.width);
  },
  (event) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight")
      setDocumentWidth(
        (viewState.documentWidth ?? 60) + (event.key === "ArrowRight" ? 2 : -2),
      );
  },
);
resizer(
  requiredElement("comment-divider"),
  (event) => {
    setCommentHeight(sidebar.getBoundingClientRect().bottom - event.clientY);
  },
  (event) => {
    if (event.key === "ArrowUp" || event.key === "ArrowDown")
      setCommentHeight(
        (viewState.commentHeight ?? 200) + (event.key === "ArrowUp" ? 20 : -20),
      );
  },
);
commentToggle.addEventListener("click", () =>
  setCommentCollapsed(!viewState.commentCollapsed),
);
window.addEventListener("resize", () =>
  setCommentHeight(viewState.commentHeight ?? 200),
);
const replies = new Map<number, (error: string | undefined) => void>();
let calls = 0;

const host = {
  /** Resolves with the host's error message, if the action failed. */
  send(message: PageAction): Promise<string | undefined> {
    const call = ++calls;
    return new Promise((resolve) => {
      replies.set(call, resolve);
      vscode.postMessage({ ...message, call });
    });
  },
  listen(listener: (message: RenderMessage | StatusMessage) => void): void {
    window.addEventListener(
      "message",
      (event: MessageEvent<SuggestHostMessage>) => {
        // Embedded pages are not part of the extension's message channel.
        if (fromEmbed(event.source)) return;
        const message = event.data;
        if (!message || typeof message !== "object") return;
        if (message.type === "render" || message.type === "status")
          return listener(message);
        if (message.type !== "reply") return;
        replies.get(message.call)?.(message.error);
        replies.delete(message.call);
      },
    );
    vscode.postMessage({ type: "ready" });
  },
};

interface TextIndex {
  text: string;
  nodes: (Text | HTMLElement)[];
  offsets: number[];
}

interface Decoration {
  start: number;
  end: number;
  classes: string[];
  label?: string;
}

function textIndex(root: Element, anchors = false): TextIndex {
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    {
      acceptNode: (node) => {
        // A fence anchors by its Markdown source, not its generated code, buttons or SVG.
        if (node.parentElement?.closest(".anchor-block"))
          return NodeFilter.FILTER_REJECT;
        if (
          node instanceof HTMLElement &&
          node.classList.contains("anchor-block")
        )
          return anchors ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
        return node instanceof Text
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    },
  );
  const index: TextIndex = { text: "", nodes: [], offsets: [] };
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text || node instanceof HTMLElement)) continue;
    index.nodes.push(node);
    index.offsets.push(index.text.length);
    index.text +=
      node instanceof Text ? node.data : (node.dataset.anchorSource ?? "");
  }
  return index;
}

function decorate(index: TextIndex, decorations: Decoration[]): void {
  index.nodes.forEach((node, n) => {
    if (node instanceof HTMLElement) {
      const start = index.offsets[n];
      const end = start + (node.dataset.anchorSource?.length ?? 0);
      for (const decoration of decorations.filter(
        (d) => d.classes.includes("covered") && d.start < end && d.end > start,
      )) {
        node.classList.add(...decoration.classes);
        if (decoration.label) node.dataset.label = decoration.label;
      }
      return;
    }
    // Whitespace-only nodes sit between block elements, where a mark does not belong.
    if (!node.data.trim()) return;
    const nodeStart = index.offsets[n];
    const length = node.data.length;
    const relevant = decorations.filter(
      (d) => d.start < nodeStart + length && d.end > nodeStart,
    );
    if (!relevant.length) return;
    const cuts = new Set([0, length]);
    for (const d of relevant) {
      cuts.add(Math.max(0, d.start - nodeStart));
      cuts.add(Math.min(length, d.end - nodeStart));
    }
    const points = [...cuts].sort((a, b) => a - b);
    const fragment = document.createDocumentFragment();
    for (let k = 0; k + 1 < points.length; k++) {
      const piece = node.data.slice(points[k], points[k + 1]);
      const at = nodeStart + points[k];
      const covering = relevant.filter((d) => d.start <= at && d.end > at);
      if (!covering.length) {
        fragment.append(piece);
        continue;
      }
      const mark = document.createElement("mark");
      mark.className = covering.flatMap((d) => d.classes).join(" ");
      const label = covering.find((d) => d.label && d.start === at)?.label;
      if (label) mark.dataset.label = label;
      mark.textContent = piece;
      fragment.append(mark);
    }
    node.replaceWith(fragment);
  });
}

function card(
  suggestion: SuggestionView,
  fingerprint: string,
): { element: HTMLElement; replacement: HTMLElement; jump: HTMLButtonElement } {
  const element = document.createElement("article");
  const replaces = suggestion.from !== undefined;
  element.className = replaces ? `card ${suggestion.kind}` : "card insert";
  element.classList.toggle("selected", chosen === suggestion.id);
  element.dataset.id = suggestion.id;
  element.title = "Click to select it for the next request";
  element.addEventListener("click", (event) => {
    // Buttons and links act on their own; a click that ends a text selection is not a pick.
    if ((event.target as Element).closest("button, a") || sentId) return;
    if (document.getSelection()?.toString().trim()) return;
    chosen = chosen === suggestion.id ? undefined : suggestion.id;
    for (const other of suggestionsView.querySelectorAll<HTMLElement>(".card"))
      other.classList.toggle("selected", other.dataset.id === chosen);
  });
  const header = document.createElement("header");
  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = suggestion.id;
  const jump = document.createElement("button");
  jump.type = "button";
  jump.className = "anchor";
  jump.title = "Show in the document";
  jump.textContent = replaces
    ? `${suggestion.kind === "edit" ? "Rewords" : "Replaces"} “${suggestion.from}” … “${suggestion.to}”`
    : suggestion.after !== undefined
      ? `Inserts after “${suggestion.after}”`
      : "Appends to the end";
  jump.addEventListener("click", () => showSite(suggestion.id));
  header.append(badge, jump);
  const replacement = document.createElement("div");
  replacement.className = "markdown replacement";
  replacement.innerHTML = suggestion.html; // Rendered by the server with Markdown HTML disabled.
  element.append(header, replacement);
  if (suggestion.problems.length) {
    const problems = document.createElement("ul");
    problems.className = "problems";
    for (const problem of suggestion.problems) {
      const item = document.createElement("li");
      item.textContent = problem;
      problems.append(item);
    }
    element.append(problems);
  }
  const accept = document.createElement("button");
  accept.textContent = "Accept";
  accept.disabled = suggestion.problems.length > 0;
  accept.addEventListener("click", async () => {
    accept.disabled = true;
    statusView.textContent = "Applying…";
    const error = await host
      .send({ type: "accept", id: suggestion.id, fingerprint })
      .catch((reason: unknown) => String(reason));
    statusView.textContent = error ?? "";
    if (error) accept.disabled = false;
  });
  const decline = document.createElement("button");
  decline.className = "secondary";
  decline.textContent = "Decline";
  decline.addEventListener("click", () => {
    declined.push(suggestion.id);
    if (chosen === suggestion.id) chosen = undefined;
    showDeclined();
    if (latest) queueRender(latest);
  });
  const actions = document.createElement("div");
  actions.className = "actions";
  actions.append(decline, accept);
  element.append(actions);
  return { element, replacement, jump };
}

const siteClass = (id: string) => `site-${id}`;

/** Scrolls the document to where a suggestion applies and flashes it. */
function showSite(id: string): void {
  const site = [...documentView.getElementsByClassName(siteClass(id))];
  site[0]?.scrollIntoView({ behavior: "smooth", block: "center" });
  for (const element of site)
    element.animate(
      [
        { outlineColor: "var(--vscode-focusBorder)" },
        { outlineColor: "transparent" },
      ],
      { duration: 1500, easing: "ease-in" },
    );
}

/** Marks where an insertion lands: after its quote, or at the end of the document. */
function insertMarker(suggestion: SuggestionView, root = documentView): void {
  const marker = document.createElement("span");
  marker.className = `insertion ${siteClass(suggestion.id)}`;
  marker.dataset.label = suggestion.id;
  if (suggestion.after === undefined) {
    root.append(marker);
    return;
  }
  if (suggestion.target?.structural) {
    const destination = structuralSite(suggestion, root);
    if (!destination) return;
    destination.classList.add(siteClass(suggestion.id));
    if (destination.tagName === "TR")
      destination.lastElementChild?.append(marker);
    else if (destination.tagName === "LI") destination.append(marker);
    else destination.after(marker);
    return;
  }
  // Re-indexed per marker: decorations and earlier markers split text nodes.
  const index = textIndex(root, true);
  const found = findQuote(index.text, suggestion.after, 0);
  if (!found) return;
  let n = 0;
  while (n + 1 < index.nodes.length && index.offsets[n + 1] < found[1]) n++;
  const node = index.nodes[n];
  if (node instanceof Text) node.splitText(found[1] - index.offsets[n]);
  node.after(marker);
}

function structuralSite(
  suggestion: SuggestionView,
  root: HTMLElement,
): HTMLElement | undefined {
  const target = suggestion.target;
  if (!target) return undefined;
  const candidates = [
    ...root.querySelectorAll<HTMLElement>("[data-source-start]"),
  ]
    .filter(
      (element) =>
        (suggestion.operation !== "insert-table-rows" ||
          element.tagName === "TR") &&
        (suggestion.operation !== "insert-list-items" ||
          element.tagName === "LI") &&
        Number(element.dataset.sourceStart) <= target.startLine &&
        Number(element.dataset.sourceEnd) >= target.endLine,
    )
    .sort(
      (a, b) =>
        Number(a.dataset.sourceEnd) -
        Number(a.dataset.sourceStart) -
        (Number(b.dataset.sourceEnd) - Number(b.dataset.sourceStart)),
    );
  if (candidates.length) return candidates[0];
  // A replacement may cover several blocks; navigate to its first visible block.
  return [...root.querySelectorAll<HTMLElement>("[data-source-start]")].find(
    (element) =>
      Number(element.dataset.sourceStart) >= target.startLine &&
      Number(element.dataset.sourceStart) < target.endLine,
  );
}

let mermaid: Mermaid | undefined;
let chartId = 0;
let revision = 0;
let latest: RenderMessage | undefined;
let pending: RenderMessage | undefined;
let rendering = false;
// Hidden locally until the agent picks up a request carrying them.
let declined: string[] = [];
// The card the reader picked for the next request; none by default.
let chosen: string | undefined;

function showDeclined(): void {
  declinedView.replaceChildren(
    ...declined.map((id) => {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "pill";
      pill.textContent = `${id} declined ×`;
      pill.title = "Restore this suggestion";
      pill.addEventListener("click", () => {
        declined = declined.filter((d) => d !== id);
        showDeclined();
        if (latest) queueRender(latest);
      });
      return pill;
    }),
  );
}

async function diagrams(
  root: HTMLElement,
  currentRevision: number,
): Promise<void> {
  const nodes = [...root.querySelectorAll<HTMLElement>(".mermaid-source")];
  if (!nodes.length) return;
  try {
    if (!mermaid) {
      const url = requiredElement("client").dataset.mermaid;
      if (!url) throw new Error("Missing Mermaid resource URL");
      mermaid = ((await import(url)) as { default: Mermaid }).default;
    }
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      ...diagramTheme(getComputedStyle(document.body), document.body.classList),
      maxTextSize: 20000,
      maxEdges: 200,
      secure: [
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "maxEdges",
        "themeCSS",
        "fontFamily",
        "themeVariables",
      ],
    });
    for (const node of nodes) {
      if (revision !== currentRevision) return;
      const source = node.textContent ?? "";
      // Documents supply diagram syntax, not renderer configuration.
      if (/%%\s*\{/.test(source) || /^\s*---/.test(source)) {
        node.textContent =
          "Diagram configuration directives are disabled.\n\n" + source;
        continue;
      }
      const measurement = document.createElement("div");
      node.after(measurement);
      try {
        const { svg } = await mermaid.render(
          `layout-suggest-diagram-${++chartId}`,
          source,
          measurement,
        );
        if (revision !== currentRevision) return;
        const wrapper = document.createElement("div");
        wrapper.className = "diagram";
        wrapper.innerHTML = svg; // Mermaid strict-mode sanitized output.
        node.replaceWith(wrapper);
      } catch {
        node.classList.add("diagram-error");
        node.textContent = "Unable to render diagram. Source:\n\n" + source;
      } finally {
        measurement.remove();
      }
    }
  } catch {
    for (const node of nodes)
      node.textContent =
        "Mermaid could not load. Source:\n\n" + node.textContent;
  }
}

function scrollAnchor(root: HTMLElement): () => void {
  const top = root.getBoundingClientRect().top;
  const scroll = root.scrollTop;
  const key = (element: Element): string =>
    element instanceof HTMLElement && element.dataset.id
      ? `card:${element.dataset.id}`
      : `${element.tagName}:${element.getAttribute("data-anchor-source") ?? element.textContent}`;
  const children = [...root.children];
  const anchors = children
    .filter((element) => !element.classList.contains("insertion"))
    .map((element) => ({
      key: key(element),
      occurrence: children
        .slice(0, children.indexOf(element))
        .filter((other) => key(other) === key(element)).length,
      offset: element.getBoundingClientRect().top - top,
      bottom: element.getBoundingClientRect().bottom - top,
    }))
    .sort((a, b) => {
      const distance = (anchor: typeof a) =>
        anchor.bottom > 0 && anchor.offset <= 0 ? 0 : Math.abs(anchor.offset);
      return distance(a) - distance(b);
    });
  return () => {
    root.scrollTop = scroll;
    for (const anchor of anchors) {
      const element = [...root.children].filter(
        (candidate) => key(candidate) === anchor.key,
      )[anchor.occurrence];
      if (!element) continue;
      root.scrollTop +=
        element.getBoundingClientRect().top -
        root.getBoundingClientRect().top -
        anchor.offset;
      break;
    }
  };
}

async function render(
  message: RenderMessage,
  currentRevision: number,
): Promise<void> {
  const preparation = document.createElement("div");
  preparation.className = "render-preparation";
  preparation.inert = true;
  preparation.setAttribute("aria-hidden", "true");
  const draft = (live: HTMLElement): HTMLElement => {
    const element = document.createElement("div");
    element.className = live.className;
    element.style.width = `${live.clientWidth}px`;
    const style = getComputedStyle(live);
    element.style.padding = style.padding;
    element.style.display = style.display;
    element.style.flexDirection = style.flexDirection;
    element.style.gap = style.gap;
    preparation.append(element);
    return element;
  };
  const nextDocument = draft(documentView);
  const nextSuggestions = draft(suggestionsView);
  const nextReply = draft(commentReply);
  if (commentPanel.hidden || viewState.commentCollapsed) {
    const bubble = getComputedStyle(requiredElement("comment-content"));
    const inset = [
      bubble.marginLeft,
      bubble.marginRight,
      bubble.paddingLeft,
      bubble.paddingRight,
      bubble.borderLeftWidth,
      bubble.borderRightWidth,
    ].reduce((sum, value) => sum + Number.parseFloat(value || "0"), 0);
    nextReply.style.width = `${Math.max(0, sidebar.clientWidth - inset)}px`;
  }
  nextDocument.innerHTML = message.document;
  nextReply.innerHTML = message.comment?.html ?? "";
  document.body.append(preparation);
  try {
    // Declines of suggestions the agent removed meanwhile are moot.
    declined = declined.filter((id) =>
      message.suggestions.some((s) => s.id === id),
    );
    showDeclined();
    if (chosen && !message.suggestions.some((s) => s.id === chosen))
      chosen = undefined;
    const suggestions = message.suggestions.filter(
      (s) => !declined.includes(s.id),
    );
    const cards = suggestions.map((s) => card(s, message.fingerprint));
    if (cards.length)
      nextSuggestions.replaceChildren(...cards.map((c) => c.element));
    else {
      const ok = document.createElement("p");
      ok.className = "ok";
      ok.textContent = "OK";
      nextSuggestions.replaceChildren(ok);
    }

    const index = textIndex(nextDocument, true);
    const decorations: Decoration[] = [];
    let color = 0;
    suggestions.forEach((suggestion, i) => {
      const { from, to } = suggestion;
      if (suggestion.problems.length || from === undefined || to === undefined)
        return;
      let start: [number, number];
      let end: [number, number];
      if (suggestion.target?.structural) {
        const target = suggestion.target;
        let sites = [
          ...nextDocument.querySelectorAll<HTMLElement>("[data-source-start]"),
        ].filter(
          (element) =>
            Number(element.dataset.sourceStart) >= target.startLine &&
            Number(element.dataset.sourceEnd) <= target.endLine,
        );
        sites = sites.filter(
          (element) =>
            !sites.some(
              (other) => other !== element && other.contains(element),
            ),
        );
        if (!sites.length) {
          const site = structuralSite(suggestion, nextDocument);
          if (site) sites.push(site);
        }
        for (const site of sites) {
          site.classList.add("covered", siteClass(suggestion.id));
          if (site.classList.contains("anchor-block"))
            site.dataset.label = [site.dataset.label, suggestion.id]
              .filter(Boolean)
              .join(" ");
          else {
            const badge = document.createElement("span");
            badge.className = "badge";
            badge.dataset.label = suggestion.id;
            const container =
              site.tagName === "TABLE"
                ? site.querySelector("th, td")
                : ["UL", "OL"].includes(site.tagName)
                  ? site.querySelector(":scope > li")
                  : site;
            container?.prepend(badge);
          }
        }
        // The sites are already greyed whole; their text still gets matched below.
        const inside = index.nodes.flatMap((node, n) =>
          sites.some((site) => site.contains(node)) ? [n] : [],
        );
        if (!inside.length) return;
        const first = inside[0];
        const last = inside[inside.length - 1];
        const lastNode = index.nodes[last];
        const lastEnd =
          index.offsets[last] +
          (lastNode instanceof Text
            ? lastNode.data.length
            : (lastNode.dataset.anchorSource?.length ?? 0));
        start = [index.offsets[first], index.offsets[first]];
        end = [lastEnd, lastEnd];
        // Paragraphs are not widened to whole blocks, so their unreplaced text stays out of the comparison.
        const quotedStart = findQuote(index.text, from, start[0]);
        const anchored = quotedStart && quotedStart[1] <= lastEnd;
        if (anchored && sites[0].tagName === "P") start = quotedStart;
        const quotedEnd =
          anchored && sites[sites.length - 1].tagName === "P"
            ? findQuote(index.text, to, quotedStart[0], quotedStart[1])
            : undefined;
        if (quotedEnd && quotedEnd[1] <= lastEnd) end = quotedEnd;
      } else {
        const foundStart = findQuote(index.text, from, 0);
        const foundEnd =
          foundStart && findQuote(index.text, to, foundStart[0], foundStart[1]);
        if (!foundStart || !foundEnd) return;
        start = foundStart;
        end = foundEnd;
        decorations.push({
          start: start[0],
          end: end[1],
          classes: ["covered", siteClass(suggestion.id)],
          label: suggestion.id,
        });
      }
      const cardIndex = textIndex(cards[i].replacement);
      const cardDecorations: Decoration[] = [];
      // Keep offsets stable, but do not compare fence metadata with replacement prose.
      const source = index.nodes
        .map((node, n) => {
          const text =
            node instanceof Text
              ? node.data
              : " ".repeat(node.dataset.anchorSource?.length ?? 0);
          const offset = index.offsets[n];
          return text.slice(
            Math.max(0, start[0] - offset),
            Math.max(0, Math.min(text.length, end[1] - offset)),
          );
        })
        .join("");
      if (suggestion.kind === "edit") {
        const diff = diffText(source, cardIndex.text);
        for (const [s, e] of diff.removed)
          decorations.push({
            start: start[0] + s,
            end: start[0] + e,
            classes: ["removed"],
          });
        for (const [s, e] of diff.added)
          cardDecorations.push({ start: s, end: e, classes: ["added"] });
        decorate(cardIndex, cardDecorations);
        return;
      }
      for (const match of matchText(source, cardIndex.text)) {
        const classes = ["match", `c${color++ % 8}`];
        decorations.push({
          start: start[0] + match.source[0],
          end: start[0] + match.source[1],
          classes,
        });
        cardDecorations.push({
          start: match.target[0],
          end: match.target[1],
          classes,
        });
      }
      decorate(cardIndex, cardDecorations);
    });
    decorate(index, decorations);
    for (const suggestion of suggestions)
      if (!suggestion.problems.length && suggestion.from === undefined)
        insertMarker(suggestion, nextDocument);
    suggestions.forEach((suggestion, i) => {
      cards[i].jump.disabled = !nextDocument.getElementsByClassName(
        siteClass(suggestion.id),
      ).length;
    });
    await diagrams(preparation, currentRevision);
    if (revision !== currentRevision) return;
    if (
      [documentView, suggestionsView, commentReply].some(
        (live, index) =>
          live.getClientRects().length > 0 &&
          Math.abs(
            live.clientWidth -
              [nextDocument, nextSuggestions, nextReply][
                index
              ].getBoundingClientRect().width,
          ) > 1,
      )
    ) {
      queueRender(message);
      return;
    }
    // Capture at commit time: the reader can scroll while diagrams are prepared.
    const restoreDocument = scrollAnchor(documentView);
    const restoreSuggestions = scrollAnchor(suggestionsView);
    const commentScroll = requiredElement("comment-content").scrollTop;
    if (chosen && !suggestions.some((suggestion) => suggestion.id === chosen))
      chosen = undefined;
    cards.forEach((card, index) =>
      card.element.classList.toggle(
        "selected",
        suggestions[index].id === chosen,
      ),
    );
    replaceKeepingFrames(documentView, nextDocument);
    replaceKeepingFrames(suggestionsView, nextSuggestions);
    replaceKeepingFrames(commentReply, nextReply);
    for (const view of [documentView, suggestionsView, commentReply])
      startEmbeds(view);
    commentPanel.hidden = !message.comment;
    const newComment =
      message.comment && viewState.commentRevision !== message.comment.revision
        ? message.comment
        : undefined;
    if (newComment) {
      viewState.commentRevision = newComment.revision;
      setCommentCollapsed(false);
    }
    restoreDocument();
    restoreSuggestions();
    requiredElement("comment-content").scrollTop = newComment
      ? 0
      : commentScroll;
    documentName.textContent = message.path.split("/").pop() ?? "";
    documentName.title = message.path;
    viewState.session = message.session;
    saveViewState();
  } finally {
    preparation.remove();
  }
}

async function drain(): Promise<void> {
  if (rendering) return;
  rendering = true;
  try {
    // Mermaid's shared configuration must not race a newer render.
    while (pending) {
      const message = pending;
      const currentRevision = revision;
      pending = undefined;
      try {
        await render(message, currentRevision);
      } catch (error) {
        console.error("Suggestion page render failed:", error);
        statusView.textContent = `Unable to update the page: ${String(error)}`;
      }
    }
  } finally {
    rendering = false;
  }
}

function queueRender(message: RenderMessage): void {
  latest = pending = message;
  revision++;
  void drain();
}

// VS Code changes body classes and variables with the theme; diagrams take hex colors, so they render again.
let themeSignature: string | undefined;
const themeObserver = new MutationObserver(() => {
  const signature = JSON.stringify(
    diagramTheme(getComputedStyle(document.body), document.body.classList),
  );
  if (signature === themeSignature) return;
  themeSignature = signature;
  if (latest) queueRender(latest);
});
for (const node of [document.body, document.documentElement])
  themeObserver.observe(node, {
    attributes: true,
    attributeFilter: ["class", "style", "data-vscode-theme-id"],
  });

document.addEventListener("click", async (event) => {
  const link = (event.target as Element).closest<HTMLAnchorElement>(
    "a.document-link[data-href]",
  );
  if (!link) return;
  event.preventDefault();
  const href = link.dataset.href ?? "";
  if (!href) return;
  if (href.startsWith("#")) {
    const slug = (text: string) =>
      text
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s+/g, "-");
    let target = href.slice(1);
    try {
      target = decodeURIComponent(target);
    } catch {
      // Keep raw fragment when percent-encoding is malformed.
    }
    target = target.toLowerCase();
    const heading = [
      ...documentView.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6"),
    ].find((h) => slug(h.textContent ?? "") === target);
    heading?.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  const error = await host
    .send({ type: "openLink", href })
    .catch((reason: unknown) => String(reason));
  if (error) statusView.textContent = error;
});

async function openDiffLine(
  blockId: string,
  side: "old" | "new",
  line: number,
): Promise<void> {
  if (!Number.isSafeInteger(line) || line < 1) return;
  const error = await host
    .send({ type: "sourceLine", block: blockId, side, line })
    .catch((reason: unknown) => String(reason));
  if (error) statusView.textContent = error;
}

documentView.addEventListener("dblclick", async (event) => {
  if ((event.target as Element).closest("button, a, .line-number")) return;
  const row = (event.target as Element).closest<HTMLElement>(".diff-line");
  if (!row) return;
  const blockId = row.closest<HTMLElement>("[data-block-id]")?.dataset.blockId;
  if (!blockId) return;
  const [oldCell, newCell] = row.querySelectorAll<HTMLElement>(
    ".diff-gutter .line-number",
  );
  const newLine = Number.parseInt(newCell?.textContent ?? "", 10);
  if (Number.isSafeInteger(newLine) && newLine >= 1) {
    await openDiffLine(blockId, "new", newLine);
    return;
  }
  const oldLine = Number.parseInt(oldCell?.textContent ?? "", 10);
  if (Number.isSafeInteger(oldLine) && oldLine >= 1)
    await openDiffLine(blockId, "old", oldLine);
});

documentView.addEventListener("click", async (event) => {
  const gutter = (event.target as Element).closest<HTMLElement>(
    ".diff-gutter .line-number",
  );
  if (gutter) {
    const blockId =
      gutter.closest<HTMLElement>("[data-block-id]")?.dataset.blockId;
    const line = Number.parseInt(gutter.textContent ?? "", 10);
    if (!blockId || !Number.isSafeInteger(line) || line < 1) return;
    const side: "old" | "new" = gutter.previousElementSibling ? "new" : "old";
    await openDiffLine(blockId, side, line);
    return;
  }
  const button = (event.target as Element).closest("button[data-action]");
  if (!(button instanceof HTMLButtonElement) || button.disabled) return;
  const block = button.closest<HTMLElement>("[data-block-id]")?.dataset;
  if (!block?.blockId) return;
  const action = button.dataset.action;
  let message: PageAction | undefined;
  if ((action === "source" || action === "diff") && button.dataset.target)
    message = {
      type: action,
      block: block.blockId,
      target: button.dataset.target,
    };
  if (action === "approve" && block.fingerprint)
    message = {
      type: "approve",
      block: block.blockId,
      fingerprint: block.fingerprint,
    };
  else if (action === "unapprove")
    message = { type: "unapprove", block: block.blockId };
  if (!message) return;
  button.disabled = true;
  statusView.textContent = action === "approve" ? "Staging…" : "";
  const error = await host.send(message);
  statusView.textContent = error ?? "";
  if (error || action === "source" || action === "diff")
    button.disabled = false;
});

// Kept after focus moves to the prompt field, which takes the page selection away.
let selected: SelectedText | undefined;

function showSelection(): void {
  selectionView.hidden = !selected;
  selectionSource.textContent = selected ? `${selected.source}:` : "";
  selectionText.textContent = selected?.text ?? "";
}

document.addEventListener("selectionchange", () => {
  const selection = document.getSelection();
  const node = selection?.anchorNode;
  const element = node instanceof Element ? node : node?.parentElement;
  const source = element?.closest("#document")
    ? "document"
    : element?.closest("#comment-reply")
      ? "comment"
      : element?.closest<HTMLElement>(".card")?.dataset.id;
  if (!selection || !source || sentId) return;
  const text = selection.toString().trim();
  // Clicking a card to pick it collapses the selection; keep the quoted text.
  if (!text && source !== "document") return;
  selected = text ? { text, source } : undefined;
  showSelection();
});

requiredElement("selection-clear").addEventListener("click", () => {
  if (sentId) return;
  selected = undefined;
  showSelection();
});

// Our request, kept with its prompt on the page until the agent picks it up.
let sentId: string | undefined;
let promptBusy = false;

function showPrompt(): void {
  promptText.readOnly = sentId !== undefined;
  promptSend.classList.toggle("waiting", sentId !== undefined);
  promptSend.title = sentId
    ? "Waiting for the agent to pick up the request"
    : "";
  promptSend.textContent = promptText.value.trim() ? "Send" : "Suggest";
  promptSend.disabled = promptBusy || sentId !== undefined;
  promptCancel.hidden = sentId === undefined;
  promptCancel.disabled = promptBusy;
}

const agentLabels: Record<AgentState, string> = {
  listening: "Agent listening",
  working: "Agent working",
  away: "No agent",
};
let agentTimer: ReturnType<typeof setTimeout> | undefined;

function showAgent({ agent, since }: StatusMessage): void {
  clearTimeout(agentTimer);
  const show = () => {
    agentView.dataset.state = agent;
    agentView.textContent = agentLabels[agent];
    agentView.title = `Since ${new Date(since).toLocaleTimeString()}`;
  };
  // Agents poll again right after a wait times out; only a lasting absence shows.
  if (agent === "away" && agentView.dataset.state === "listening")
    agentTimer = setTimeout(show, 3000);
  else show();
}

function applyStatus(status: StatusMessage): void {
  showAgent(status);
  const { pending } = status;
  if (pending && !sentId) {
    // Sent before a reload or from another tab.
    sentId = pending.id;
    promptText.value = pending.text ?? "";
    selected = pending.selection;
    showSelection();
    declined = [...new Set([...declined, ...(pending.declined ?? [])])];
    showDeclined();
    chosen = pending.selected;
    if (latest) queueRender(latest);
  }
  if (sentId && status.delivered === sentId) {
    sentId = undefined;
    promptText.value = "";
    selected = undefined;
    showSelection();
    chosen = undefined;
    if (latest) queueRender(latest);
    statusView.textContent = "The agent picked up the request.";
  }
  showPrompt();
}

promptText.addEventListener("input", showPrompt);
promptText.addEventListener("keydown", (event) => {
  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "a"
  ) {
    event.preventDefault();
    event.stopPropagation();
    promptText.select();
  }
});

async function submitPrompt(type: "request" | "cancel"): Promise<void> {
  if (promptBusy || (type !== "cancel" && sentId)) return;
  promptBusy = true;
  showPrompt();
  if (type === "cancel" && sentId) {
    const id = sentId;
    const error = await host
      .send({ type: "cancel", id })
      .catch((reason: unknown) => String(reason));
    if (!error && sentId === id) {
      sentId = undefined;
    }
    statusView.textContent = error ?? "Request withdrawn.";
  } else if (type !== "cancel") {
    const id = crypto.randomUUID();
    // Set first: the status naming this id may arrive before the response.
    sentId = id;
    showPrompt();
    const text = promptText.value.trim();
    const message: RequestMessage = {
      type,
      id,
      ...(text && { text }),
      ...(selected && { selection: selected }),
      ...(chosen && { selected: chosen }),
      ...(declined.length ? { declined: [...declined] } : {}),
    };
    const error = await host
      .send(message)
      .catch((reason: unknown) => String(reason));
    if (error) {
      if (sentId === id) {
        sentId = undefined;
      }
      statusView.textContent = error;
    }
  }
  promptBusy = false;
  showPrompt();
}
promptForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitPrompt("request");
});
promptCancel.addEventListener("click", () => void submitPrompt("cancel"));

requiredElement("open-document").addEventListener("click", async () => {
  const error = await host
    .send({ type: "open" })
    .catch((reason: unknown) => String(reason));
  if (error) statusView.textContent = error;
});

host.listen((message) =>
  message.type === "status" ? applyStatus(message) : queueRender(message),
);
