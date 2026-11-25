const SVG_NS = "http://www.w3.org/2000/svg";

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number> = {},
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function unionRect(elements: HTMLElement[]): DOMRect | undefined {
  if (!elements.length) return undefined;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const el of elements) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  if (!Number.isFinite(left)) return elements[0].getBoundingClientRect();
  return new DOMRect(left, top, right - left, bottom - top);
}

export interface ArrowTargetInfo {
  id: string;
  kind: "replace" | "insert" | "move";
}

/**
 * Draws thin, semi-transparent SVG overlays inside <main>:
 * 1. Elliptic arc arrows over #document for `move` suggestions (source block -> destination marker).
 * 2. Connector lines from visible suggestion cards in #suggestions to their target in #document
 *    (clipped cleanly at #document's top/bottom edge when the target is scrolled out of view).
 */
export class ArrowsOverlay {
  private raf = 0;
  private activeId: string | undefined;
  private selectedId: string | undefined;
  private items: ArrowTargetInfo[] = [];

  constructor(
    private readonly svg: SVGSVGElement,
    private readonly main: HTMLElement,
    private readonly documentView: HTMLElement,
    private readonly suggestionsView: HTMLElement,
  ) {
    const schedule = () => this.scheduleDraw();
    documentView.addEventListener("scroll", schedule, { passive: true });
    suggestionsView.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(schedule);
      ro.observe(main);
      ro.observe(documentView);
      ro.observe(suggestionsView);
    }
  }

  setItems(items: ArrowTargetInfo[], selectedId?: string): void {
    this.items = items;
    this.selectedId = selectedId;
    this.scheduleDraw();
  }

  setActive(id: string | undefined): void {
    this.activeId = id;
    this.updateActiveClasses();
  }

  setSelected(id: string | undefined): void {
    this.selectedId = id;
    this.updateActiveClasses();
  }

  private updateActiveClasses(): void {
    const highlight = this.activeId ?? this.selectedId;
    for (const path of this.svg.querySelectorAll<SVGPathElement>(
      "path[data-id]",
    )) {
      path.classList.toggle("active", path.dataset.id === highlight);
    }
  }

  scheduleDraw(): void {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  draw(): void {
    const mainRect = this.main.getBoundingClientRect();
    if (mainRect.width <= 0 || mainRect.height <= 0) {
      this.svg.replaceChildren();
      return;
    }
    const docRect = this.documentView.getBoundingClientRect();
    const sugRect = this.suggestionsView.getBoundingClientRect();

    // Coordinates relative to <main>
    const docLeft = docRect.left - mainRect.left;
    const docTop = docRect.top - mainRect.top;
    const docRight = docRect.right - mainRect.left;
    const docBottom = docRect.bottom - mainRect.top;
    const sugLeft = sugRect.left - mainRect.left;
    const sugTop = sugRect.top - mainRect.top;
    const sugBottom = sugRect.bottom - mainRect.top;

    this.svg.setAttribute(
      "viewBox",
      `0 0 ${mainRect.width} ${mainRect.height}`,
    );

    const defs = svgEl("defs");
    // Clip path for move arcs (stay inside #document viewport)
    const docClip = svgEl("clipPath", { id: "gr-doc-clip" });
    docClip.append(
      svgEl("rect", {
        x: docLeft,
        y: docTop,
        width: Math.max(0, docRight - docLeft),
        height: Math.max(0, docBottom - docTop),
      }),
    );
    defs.append(docClip);

    // Arrowhead markers per semantic kind
    for (const [name, cls] of [
      ["replace", "arrow-head replace"],
      ["insert", "arrow-head insert"],
      ["move", "arrow-head move"],
    ] as const) {
      const marker = svgEl("marker", {
        id: `gr-head-${name}`,
        viewBox: "0 0 8 8",
        refX: 7,
        refY: 4,
        markerWidth: 6,
        markerHeight: 6,
        orient: "auto-start-reverse",
      });
      marker.append(svgEl("path", { d: "M 0 1 L 7 4 L 0 7 z", class: cls }));
      defs.append(marker);
    }

    const moveGroup = svgEl("g", { "clip-path": "url(#gr-doc-clip)" });
    const connGroup = svgEl("g");

    const highlight = this.activeId ?? this.selectedId;
    const docMidX = (docLeft + docRight) / 2;

    for (const item of this.items) {
      const isHighlighted = item.id === highlight;
      const siteEls = [
        ...this.documentView.querySelectorAll<HTMLElement>(
          `.site-${CSS.escape(item.id)}`,
        ),
      ];
      const siteRect = unionRect(siteEls);

      // 1. Move parabola in the vertical plane: middle of source -> middle of destination
      if (item.kind === "move" && siteRect) {
        const dstEl = this.documentView.querySelector<HTMLElement>(
          `.move-dest-${CSS.escape(item.id)}`,
        );
        if (dstEl) {
          const dr = dstEl.getBoundingClientRect();
          const sx = clamp(
            (siteRect.left + siteRect.right) / 2 - mainRect.left,
            docLeft + 16,
            docRight - 16,
          );
          const sy = (siteRect.top + siteRect.bottom) / 2 - mainRect.top;
          const dx = clamp(
            (dr.left + dr.right) / 2 - mainRect.left,
            docLeft + 16,
            docRight - 16,
          );
          const dy = (dr.top + dr.bottom) / 2 - mainRect.top;

          const minY = Math.min(sy, dy);
          const maxY = Math.max(sy, dy);
          if (maxY >= docTop - 40 && minY <= docBottom + 40) {
            const spanY = Math.abs(dy - sy);
            const bow = clamp(spanY * 0.35, 32, (docRight - docLeft) * 0.38);
            const cx = clamp(
              Math.max(sx, dx, docMidX) + bow,
              docLeft + 24,
              docRight - 12,
            );
            const cy = (sy + dy) / 2;
            const d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)}, ${dx.toFixed(1)} ${dy.toFixed(1)}`;
            const path = svgEl("path", {
              d,
              class: `arrow-move${isHighlighted ? " active" : ""}`,
              "data-id": item.id,
              "marker-end": "url(#gr-head-move)",
            });
            moveGroup.append(path);
          }
        }
      }

      // 2. Card-to-document connector parabola (card left edge -> middle of target/marker)
      const cardEl = this.suggestionsView.querySelector<HTMLElement>(
        `.card[data-id="${CSS.escape(item.id)}"]`,
      );
      if (!cardEl || !siteRect) continue;
      const cr = cardEl.getBoundingClientRect();
      // Skip cards scrolled completely outside #suggestions viewport
      if (cr.bottom < sugRect.top || cr.top > sugRect.bottom) continue;

      const anchorBtn = cardEl.querySelector<HTMLElement>("header") ?? cardEl;
      const ar = anchorBtn.getBoundingClientRect();
      const x1 = sugLeft + 2;
      const y1 = clamp(
        (ar.top + ar.bottom) / 2 - mainRect.top,
        sugTop + 4,
        sugBottom - 4,
      );

      // For inserts, target the marker itself; for replace/move, target the center of the site.
      const markerEl =
        item.kind === "insert"
          ? this.documentView.querySelector<HTMLElement>(
              `.insertion.site-${CSS.escape(item.id)}`,
            )
          : null;
      const targetRect = markerEl ? markerEl.getBoundingClientRect() : siteRect;
      const rawX2 = clamp(
        (targetRect.left + targetRect.right) / 2 - mainRect.left,
        docLeft + 12,
        docRight - 8,
      );
      const rawY2 = (targetRect.top + targetRect.bottom) / 2 - mainRect.top;

      const visible = rawY2 >= docTop && rawY2 <= docBottom;
      if (visible) {
        // Monotonic quadratic parabola: leaves card horizontally and arcs smoothly into target center.
        const cx = (x1 + rawX2) / 2;
        const cy = y1;
        const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)}, ${rawX2.toFixed(1)} ${rawY2.toFixed(1)}`;
        const path = svgEl("path", {
          d,
          class: `arrow-connector ${item.kind}${isHighlighted ? " active" : ""}`,
          "data-id": item.id,
          "marker-end": `url(#gr-head-${item.kind})`,
        });
        connGroup.append(path);
      } else {
        // Target is off-screen: draw a clipped line from the card to the top or bottom edge of #document
        const edgeY = rawY2 < docTop ? docTop + 2 : docBottom - 2;
        const t =
          rawY2 !== y1 ? clamp((edgeY - y1) / (rawY2 - y1), 0.05, 1) : 1;
        const clipX = clamp(x1 + (rawX2 - x1) * t, docLeft + 8, docRight - 2);
        const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${clipX.toFixed(1)} ${edgeY.toFixed(1)}`;
        const path = svgEl("path", {
          d,
          class: `arrow-connector ${item.kind} clipped${isHighlighted ? " active" : ""}`,
          "data-id": item.id,
        });
        connGroup.append(path);
      }
    }

    this.svg.replaceChildren(defs, moveGroup, connGroup);
  }
}
