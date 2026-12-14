/**
 * RisuHelper Native Integration — Text Patching, Diffing & Lorebook Folder Utilities
 * Adapted from RisuHelper v1.0.0 (GPL-3.0-only).
 */

import { v4 as uuidv4 } from "uuid";
import type { DiffLine, TextEdit } from "./types";

export const LORE_FOLDER_PREFIX = "\uf000folder:";

export interface PatchResult {
  ok: boolean;
  result?: string;
  error?: string;
  appliedCount?: number;
}

/**
 * Applies exact substring replacements sequentially.
 * Fails if any `before` segment is missing or ambiguous (matches > 1 location).
 */
export function applyPatchEdits(original: string, edits: TextEdit[]): PatchResult {
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, error: "부분 편집(edits) 항목이 비어 있습니다." };
  }
  let text = String(original ?? "");
  let applied = 0;

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i];
    if (!edit || typeof edit.before !== "string" || typeof edit.after !== "string") {
      return { ok: false, error: `edits[${i}]에 문자열 before/after가 필요합니다.` };
    }
    const before = edit.before;
    const after = edit.after;
    if (before.length === 0) {
      return { ok: false, error: `edits[${i}]의 before가 비어 있습니다. 전체 교체는 replace_text를 사용하세요.` };
    }

    const firstIdx = text.indexOf(before);
    if (firstIdx === -1) {
      // Retry with normalized line endings if LF/CRLF mismatch
      const normText = text.replace(/\r\n/g, "\n");
      const normBefore = before.replace(/\r\n/g, "\n");
      const normIdx = normText.indexOf(normBefore);
      if (normIdx === -1) {
        const preview = before.length > 80 ? before.slice(0, 80) + "…" : before;
        return {
          ok: false,
          error: `edits[${i}]의 before 문자열을 원문에서 찾을 수 없습니다: "${preview.replace(/\n/g, "\\n")}"`,
        };
      }
      const secondNormIdx = normText.indexOf(normBefore, normIdx + normBefore.length);
      if (secondNormIdx !== -1) {
        return {
          ok: false,
          error: `edits[${i}]의 before 문자열이 원문에 2곳 이상 일치합니다. 앞뒤 문맥을 더 포함해 유일하게 지정해 주세요.`,
        };
      }
      text = normText.slice(0, normIdx) + after.replace(/\r\n/g, "\n") + normText.slice(normIdx + normBefore.length);
      applied++;
      continue;
    }

    const secondIdx = text.indexOf(before, firstIdx + before.length);
    if (secondIdx !== -1) {
      return {
        ok: false,
        error: `edits[${i}]의 before 문자열이 원문에 2곳 이상 일치합니다. 앞뒤 문맥을 더 포함해 유일하게 지정해 주세요.`,
      };
    }

    text = text.slice(0, firstIdx) + after + text.slice(firstIdx + before.length);
    applied++;
  }

  return { ok: true, result: text, appliedCount: applied };
}

/**
 * Computes a compact line-based diff preview capped to avoid memory spikes on large inputs.
 */
export function buildDiffPreview(
  beforeRaw: string,
  afterRaw: string,
  maxLines = 400,
): { lines: DiffLine[]; added: number; removed: number; truncated: boolean } {
  const beforeLines = String(beforeRaw ?? "").replace(/\r\n/g, "\n").split("\n");
  const afterLines = String(afterRaw ?? "").replace(/\r\n/g, "\n").split("\n");

  // Fast trim common prefix and suffix to keep DP small and fast on mobile
  let start = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (start < minLen && beforeLines[start] === afterLines[start]) {
    start++;
  }

  let endB = beforeLines.length - 1;
  let endA = afterLines.length - 1;
  while (endB >= start && endA >= start && beforeLines[endB] === afterLines[endA]) {
    endB--;
    endA--;
  }

  const midB = beforeLines.slice(start, endB + 1);
  const midA = afterLines.slice(start, endA + 1);

  const out: DiffLine[] = [];
  let added = 0;
  let removed = 0;

  // Context before change (up to 2 lines)
  const ctxStart = Math.max(0, start - 2);
  for (let i = ctxStart; i < start; i++) {
    out.push({ type: "same", text: beforeLines[i] });
  }

  // Use LCS when middle region is reasonable; otherwise fall back to block del+add
  if (midB.length * midA.length <= 250_000) {
    const m = midB.length;
    const n = midA.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midB[i] === midA[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midB[i] === midA[j]) {
        out.push({ type: "same", text: midB[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        out.push({ type: "del", text: midB[i] });
        removed++;
        i++;
      } else {
        out.push({ type: "add", text: midA[j] });
        added++;
        j++;
      }
    }
    while (i < m) {
      out.push({ type: "del", text: midB[i++] });
      removed++;
    }
    while (j < n) {
      out.push({ type: "add", text: midA[j++] });
      added++;
    }
  } else {
    for (const line of midB) {
      out.push({ type: "del", text: line });
      removed++;
    }
    for (const line of midA) {
      out.push({ type: "add", text: line });
      added++;
    }
  }

  // Context after change (up to 2 lines)
  const ctxEnd = Math.min(beforeLines.length, endB + 3);
  for (let i = endB + 1; i < ctxEnd; i++) {
    out.push({ type: "same", text: beforeLines[i] });
  }

  const truncated = out.length > maxLines;
  return {
    lines: truncated ? out.slice(0, maxLines) : out,
    added,
    removed,
    truncated,
  };
}

export function validateRegexPattern(pattern: string, flags = "g"): { ok: boolean; error?: string } {
  try {
    new RegExp(pattern, flags);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function canonicalizeFolderKey(rawKey: unknown): string {
  const s = String(rawKey ?? "").trim();
  if (!s) return LORE_FOLDER_PREFIX + uuidv4();
  if (s.startsWith(LORE_FOLDER_PREFIX)) {
    const suffix = s.slice(LORE_FOLDER_PREFIX.length).trim();
    return LORE_FOLDER_PREFIX + (suffix || uuidv4());
  }
  const literalEscaped = s.match(/^\\+u[fF]000folder:(.*)$/);
  if (literalEscaped) {
    const suffix = literalEscaped[1].trim();
    return LORE_FOLDER_PREFIX + (suffix || uuidv4());
  }
  const barePrefix = s.match(/^folder:(.*)$/i);
  if (barePrefix) {
    const suffix = barePrefix[1].trim();
    return LORE_FOLDER_PREFIX + (suffix || uuidv4());
  }
  return LORE_FOLDER_PREFIX + s;
}

export interface LoreLike {
  mode?: string;
  key?: string;
  comment?: string;
  folder?: string;
}

export function getReachableFolderKeys(list: LoreLike[] | undefined | null): Set<string> {
  if (!Array.isArray(list)) return new Set();
  const folderByKey = new Map<string, LoreLike>();
  for (const e of list) {
    if (e && e.mode === "folder" && typeof e.key === "string" && e.key.length > 0) {
      folderByKey.set(e.key, e);
    }
  }
  const reachable = new Set<string>();
  for (const [key, folder] of folderByKey.entries()) {
    const seen = new Set([key]);
    let cur: LoreLike | undefined = folder;
    let ok = true;
    while (cur && cur.folder) {
      if (seen.has(cur.folder) || !folderByKey.has(cur.folder)) {
        ok = false;
        break;
      }
      seen.add(cur.folder);
      cur = folderByKey.get(cur.folder);
    }
    if (ok) reachable.add(key);
  }
  return reachable;
}

export function findOrphanedLorebooks(list: LoreLike[] | undefined | null): number[] {
  if (!Array.isArray(list)) return [];
  const reachable = getReachableFolderKeys(list);
  const orphaned: number[] = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || typeof e !== "object") continue;
    if (e.folder && !reachable.has(e.folder)) {
      orphaned.push(i);
    }
  }
  return orphaned;
}

export function resolveFolderRef(
  list: LoreLike[] | undefined | null,
  ref: { folder?: unknown; folderName?: unknown; folderIndex?: unknown } = {},
): { ok: true; folderKey: string; folderName: string; folderIndex: number | null; isRoot: boolean } | { ok: false; error: string } {
  const folders: Array<{ index: number; key: string; name: string }> = [];
  if (Array.isArray(list)) {
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e && e.mode === "folder" && typeof e.key === "string" && e.key.length > 0) {
        folders.push({ index: i, key: e.key, name: String(e.comment || "").trim() });
      }
    }
  }

  const hasIndex = ref.folderIndex !== undefined && ref.folderIndex !== null;
  const hasName = typeof ref.folderName === "string" && ref.folderName.trim().length > 0;

  if ((ref.folder === "" || ref.folder === null) && !hasName && !hasIndex) {
    return { ok: true, folderKey: "", folderName: "", folderIndex: null, isRoot: true };
  }

  if (hasIndex) {
    const idx = Number(ref.folderIndex);
    if (!Number.isInteger(idx) || idx < 0 || !Array.isArray(list) || !list[idx]) {
      return { ok: false, error: `폴더 인덱스(#${idx + 1})를 찾을 수 없습니다.` };
    }
    const target = list[idx];
    if (target.mode !== "folder" || typeof target.key !== "string" || !target.key) {
      return { ok: false, error: `항목 #${idx + 1}은(는) 유효한 로어북 폴더가 아닙니다.` };
    }
    return {
      ok: true,
      folderKey: target.key,
      folderName: String(target.comment || "").trim() || "(무제 폴더)",
      folderIndex: idx,
      isRoot: false,
    };
  }

  const matchByName = (rawName: string) => {
    const norm = rawName.trim().toLowerCase();
    if (!norm) return null;
    const hits = folders.filter((f) => f.name.toLowerCase() === norm);
    if (hits.length === 1) {
      return {
        ok: true as const,
        folderKey: hits[0].key,
        folderName: hits[0].name || "(무제 폴더)",
        folderIndex: hits[0].index,
        isRoot: false,
      };
    }
    if (hits.length > 1) {
      return {
        ok: false as const,
        error: `이름이 "${rawName}"인 폴더가 ${hits.length}개 있어 특정할 수 없습니다. folderIndex를 지정해 주세요.`,
      };
    }
    return null;
  };

  if (ref.folder !== undefined && ref.folder !== null && String(ref.folder).trim() !== "") {
    const raw = String(ref.folder).trim();
    const exact = folders.find((f) => f.key === raw);
    if (exact) {
      return { ok: true, folderKey: exact.key, folderName: exact.name || "(무제 폴더)", folderIndex: exact.index, isRoot: false };
    }
    const canon = canonicalizeFolderKey(raw);
    const byCanon = folders.find((f) => f.key === canon);
    if (byCanon) {
      return { ok: true, folderKey: byCanon.key, folderName: byCanon.name || "(무제 폴더)", folderIndex: byCanon.index, isRoot: false };
    }
    const byName = matchByName(raw);
    if (byName) return byName;
  }

  if (hasName) {
    const rawName = String(ref.folderName).trim();
    const exact = folders.find((f) => f.key === rawName);
    if (exact) {
      return { ok: true, folderKey: exact.key, folderName: exact.name || "(무제 폴더)", folderIndex: exact.index, isRoot: false };
    }
    const byName = matchByName(rawName);
    if (byName) return byName;
  }

  const requested = String(ref.folderName ?? ref.folder ?? "").trim().replace(/\uf000/g, "");
  return { ok: false, error: `폴더 "${requested}"을(를) 찾을 수 없습니다.` };
}
