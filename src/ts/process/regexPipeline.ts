import type { customscript } from "../storage/database/schema";
import type { ScriptMode } from "./scripts";

const DATA_PLACEHOLDER_RE = /{{data}}/g;
const META_TAG_RE = /<(.+?)>/g;
const LEGACY_CBS_ALIAS_RE = /<(?:user|char|bot)>/i;

export type PreparedRegexKind =
  | "replace"
  | "move_top"
  | "move_bottom"
  | "side_effect";

export interface PreparedRegexScript {
  /** Original script reference for JS fallback or side-effect execution */
  readonly original: customscript;
  /** Raw regex source pattern (before optional <cbs> evaluation) */
  readonly rawIn: string;
  /** Preprocessed replacement template ($n -> \n, {{data}} -> $&, optional trailing \n) */
  readonly outTemplate: string;
  /** Sanitized JS regex flags */
  readonly flags: string;
  /** Parsed <order N> priority (higher runs first) */
  readonly order: number;
  /** Parsed <...> action tags */
  readonly actions: readonly string[];
  /** Whether <cbs> action requires evaluating rawIn through risuChatParser */
  readonly hasCbsIn: boolean;
  /** Normalized execution category */
  readonly kind: PreparedRegexKind;
  /** Whether this script can be executed by the pure Rust regex engine */
  readonly canRunInRust: boolean;
}

export interface RustRegexScriptInput {
  pattern: string;
  replacement: string;
  flags: string;
  kind: "replace" | "move_top" | "move_bottom";
  /** Original index in the prepared list so Rust can report exact fallback/pause positions */
  index: number;
}

/**
 * Checks whether a string may contain any CBS syntax or legacy alias
 * (`<user>`, `<char>`, `<bot>`) that `risuChatParser` would transform.
 */
export function needsCbsEvaluation(text: string): boolean {
  return text.includes("{{") || LEGACY_CBS_ALIAS_RE.test(text);
}

/**
 * Pure preprocessing of custom regex scripts for a given `ScriptMode`:
 * - filters by mode and non-empty pattern
 * - extracts `<order N>` and `<action>` metadata without cloning full objects
 * - normalizes flags and replacement templates identically to `scripts.ts`
 * - classifies scripts into pure Rust-eligible operations vs host side effects
 */
export function prepareRegexScripts(
  scripts: readonly customscript[],
  mode: ScriptMode,
): PreparedRegexScript[] {
  const prepared: PreparedRegexScript[] = [];
  let orderChanged = false;

  for (let i = 0; i < scripts.length; i++) {
    const script = scripts[i];
    if (!script || script.type !== mode || script.in === "") {
      continue;
    }

    let order = 0;
    const actions: string[] = [];
    let rawFlag = script.ableFlag ? script.flag || "g" : "g";

    if (script.ableFlag && script.flag?.includes("<")) {
      rawFlag = script.flag.replace(META_TAG_RE, (_match, inner: string) => {
        const parts = inner.split(",");
        for (let j = 0; j < parts.length; j++) {
          const item = parts[j].trim();
          if (item.startsWith("order ")) {
            order = parseInt(item.substring(6), 10);
            orderChanged = true;
          } else if (item.length > 0) {
            actions.push(item);
          }
        }
        return "";
      });
    }

    let outTemplate = script.out
      .replaceAll("$n", "\n")
      .replace(DATA_PLACEHOLDER_RE, "$&");

    const isMoveTop =
      outTemplate.startsWith("@@move_top") || actions.includes("move_top");
    const isMoveBottom =
      outTemplate.startsWith("@@move_bottom") || actions.includes("move_bottom");

    if (isMoveTop || isMoveBottom) {
      rawFlag = rawFlag.replace("g", "");
    }

    if (outTemplate.endsWith(">") && !actions.includes("no_end_nl")) {
      outTemplate += "\n";
    }

    // Keep only valid JS regex flags and deduplicate
    const cleaned = rawFlag.trim().replace(/[^dgimsuvy]/g, "");
    let flags = "";
    for (let j = 0; j < cleaned.length; j++) {
      const ch = cleaned[j];
      if (!flags.includes(ch)) {
        flags += ch;
      }
    }
    if (flags.length === 0) {
      flags = "u";
    }

    const isSideEffect =
      outTemplate.startsWith("@@emo ") ||
      outTemplate.startsWith("@@inject") ||
      actions.includes("inject") ||
      outTemplate.startsWith("@@repeat_back") ||
      actions.includes("repeat_back");

    let kind: PreparedRegexKind = "replace";
    if (isSideEffect) {
      kind = "side_effect";
    } else if (isMoveTop) {
      kind = "move_top";
    } else if (isMoveBottom) {
      kind = "move_bottom";
    }

    // Rust regex/fancy-regex supports g, i, m, s, u (and ignores d).
    // JS-only flags 'v' (unicodeSets) and 'y' (sticky) fall back to JS RegExp.
    const canRunInRust =
      kind !== "side_effect" && !flags.includes("v") && !flags.includes("y");

    prepared.push({
      original: script,
      rawIn: script.in,
      outTemplate,
      flags,
      order,
      actions,
      hasCbsIn: actions.includes("cbs"),
      kind,
      canRunInRust,
    });
  }

  if (orderChanged) {
    prepared.sort((a, b) => b.order - a.order);
  }

  return prepared;
}
