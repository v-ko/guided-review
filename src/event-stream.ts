import type { SelectedText } from "./suggest-protocol.js";
import type { Suggestion } from "./suggestions.js";

/** A code block in the document whose spans no longer match the code. */
export interface OutdatedBlock {
  id: string;
  file: string;
  problems: string[];
}

export type AnchorField = "from" | "to" | "anchor";

/**
 * Events accumulated during a session turn and flushed to the agent when the reader clicks Send.
 */
export type SessionEvent =
  | {
      type: "suggestion.accepted";
      id: string;
    }
  | {
      type: "suggestion.declined";
      suggestion: Suggestion;
    }
  | {
      type: "anchor.ambiguous";
      id: string;
      field: AnchorField;
      matches: number;
    }
  | {
      type: "anchor.broken";
      id: string;
      problems: string[];
    }
  | {
      type: "blocks.outdated";
      blocks: OutdatedBlock[];
    }
  | {
      type: "reader.request";
      text?: string;
      selection?: SelectedText;
      selected?: string;
    };

/**
 * Per-session event buffer. Events accumulate as the reader interacts with the document
 * (accepts, doc edits making other anchors ambiguous or broken, etc.) and flush atomically
 * when the reader sends feedback to the polling agent.
 */
export class SessionEventStream {
  private events: SessionEvent[] = [];

  push(event: SessionEvent): void {
    // Deduplicate repeatable state notifications for the same suggestion/field.
    if (event.type === "anchor.ambiguous") {
      this.events = this.events.filter(
        (e) =>
          !(
            e.type === "anchor.ambiguous" &&
            e.id === event.id &&
            e.field === event.field
          ),
      );
    } else if (event.type === "anchor.broken") {
      this.events = this.events.filter(
        (e) => !(e.type === "anchor.broken" && e.id === event.id),
      );
    } else if (event.type === "blocks.outdated") {
      this.events = this.events.filter((e) => e.type !== "blocks.outdated");
    }
    this.events.push(event);
  }

  /** Removes pending anchor warnings for suggestions that were accepted, declined, or removed. */
  clearForSuggestion(id: string): void {
    this.events = this.events.filter(
      (e) =>
        !(
          (e.type === "anchor.ambiguous" || e.type === "anchor.broken") &&
          e.id === id
        ),
    );
  }

  /** Atomically drains and returns all buffered events. */
  flush(): SessionEvent[] {
    return this.events.splice(0);
  }

  peek(): readonly SessionEvent[] {
    return this.events;
  }

  clear(): void {
    this.events = [];
  }

  load(events: SessionEvent[]): void {
    this.events = Array.isArray(events) ? [...events] : [];
  }

  toJSON(): SessionEvent[] {
    return [...this.events];
  }
}
