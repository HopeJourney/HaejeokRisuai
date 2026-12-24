/**
 * RisuHelper Native Integration — Context Detector
 * Uses HaejeokRisuai reactive stores + ISqlStorage + optional focused element hints
 * instead of fragile iframe DOM scraping.
 */

import { get } from "svelte/store";
import { CharConfigSubMenu } from "../character/stores.svelte";
import {
  openPersonaList,
  selectedCharID,
  SettingsMenuIndex,
  settingsOpen,
} from "../core/stores.svelte";
import { activeSelection } from "../storage/sql/activeSelection.svelte";
import {
  listHelperModules,
  listHelperPersonas,
  loadActiveHelperCharacter,
} from "./sqlHelpers";
import {
  CHAR_FIELD_META,
  SCREEN_LABELS,
  type HelperContext,
  type HelperScreen,
  type HelperTarget,
} from "./types";

function detectScreenFromStores(): HelperScreen {
  if (get(openPersonaList)) return "persona";
  if (get(settingsOpen)) {
    const idx = get(SettingsMenuIndex);
    // In Settings.svelte: 14 = modules, 12 = persona, others = settings
    if (idx === 14) return "module";
    if (idx === 12) return "persona";
    return "settings";
  }
  const hasChar = Boolean(activeSelection.chaId) || get(selectedCharID) >= 0;
  if (!hasChar) return "unknown";

  const sub = get(CharConfigSubMenu);
  // CharConfig tabs: 0=basic, 1=display/advanced, 2=lorebook, 3=scripts, 4=tts, 5=advanced, 6=share
  if (sub === 2) return "lorebook";
  if (sub === 3) return "scripts";
  if (sub === 0 || sub === 1 || sub === 5) return "character";
  return "chat";
}

function detectFocusedChatInput(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return false;
  if (el.closest("[data-risu-helper-panel]")) return false;
  const tag = el.tagName?.toLowerCase();
  if (tag !== "textarea") return false;
  return Boolean(
    el.classList.contains("text-input-area") ||
      el.closest(".default-chat-screen") ||
      el.getAttribute("data-chat-input") === "true",
  );
}

/**
 * Detects the active UI and SQL storage context for RisuHelper.
 * RisuHelper의 현재 UI 및 SQL 저장소 문맥을 감지함.
 *
 * @param manualTarget - Optional user-pinned target. 사용자가 수동 고정한 대상.
 */
export async function detectNativeContext(
  manualTarget: HelperTarget | null,
): Promise<HelperContext> {
  const screen = detectScreenFromStores();
  const active = await loadActiveHelperCharacter();
  const charName = active?.data.name || "선택된 캐릭터 없음";

  if (manualTarget && manualTarget.targetKind !== "general") {
    return await buildContextFromTarget(manualTarget, screen, active?.data.name);
  }

  if (screen === "persona") {
    const personas = await listHelperPersonas();
    const idx = personas.activeIndex;
    const p = personas.list[idx];
    return {
      screen: "persona",
      targetKind: "persona",
      fieldKey: "personaPrompt",
      personaIndex: idx,
      labelText: `페르소나 · ${p?.name || `#${idx + 1}`}`,
    };
  }

  if (screen === "module") {
    const modules = await listHelperModules();
    if (modules.list.length > 0) {
      return {
        screen: "module",
        targetKind: "general",
        freeTalk: true,
        screenHint: SCREEN_LABELS.module,
        labelText: "모듈 화면 (자유대화 · 수동 선택 가능)",
      };
    }
  }

  if (screen === "settings") {
    return {
      screen: "settings",
      targetKind: "config",
      labelText: "설정 / 컨피그",
    };
  }

  if (active) {
    if (detectFocusedChatInput()) {
      return {
        screen: "chat",
        targetKind: "chat_input",
        fieldKey: "input",
        labelText: `채팅 입력창 · ${charName} (유저 대필)`,
      };
    }
    if (screen === "lorebook") {
      return {
        screen: "lorebook",
        targetKind: "general",
        freeTalk: true,
        screenHint: `로어북 (${charName})`,
        labelText: `로어북 · ${charName} (자유대화)`,
      };
    }
    if (screen === "scripts") {
      return {
        screen: "scripts",
        targetKind: "char_lua",
        labelText: `스크립트 · ${charName} (Lua / 정규식)`,
      };
    }
    return {
      screen: screen === "unknown" ? "chat" : screen,
      targetKind: "general",
      freeTalk: true,
      screenHint: `${SCREEN_LABELS[screen]} (${charName})`,
      labelText: `${charName} · 자유대화`,
    };
  }

  return {
    screen,
    targetKind: "general",
    freeTalk: true,
    screenHint: SCREEN_LABELS[screen],
    labelText: "일반 / 자유대화",
  };
}

/**
 * Builds a concrete HelperContext from a manually chosen target.
 * 수동으로 선택한 대상으로부터 구체적인 HelperContext를 생성함.
 *
 * @param target - Selected helper target. 선택된 헬퍼 대상.
 * @param screen - Currently active screen. 현재 활성 화면.
 * @param preloadedCharName - Optional preloaded active character name. 미리 로드된 활성 캐릭터 이름.
 */
export async function buildContextFromTarget(
  target: HelperTarget,
  screen: HelperScreen,
  preloadedCharName?: string,
): Promise<HelperContext> {
  const charName =
    preloadedCharName ??
    (await loadActiveHelperCharacter())?.data.name ??
    "캐릭터";

  switch (target.targetKind) {
    case "char_field": {
      const fk = target.fieldKey || "desc";
      const meta = CHAR_FIELD_META[fk];
      return {
        ...target,
        screen: "character",
        fieldKey: fk,
        labelText: `${charName} · ${meta?.label || fk}`,
      };
    }
    case "char_alt_greeting": {
      const idx = target.greetingIndex ?? 0;
      return {
        ...target,
        screen: "character",
        fieldKey: "alternateGreetings",
        labelText: `${charName} · 추가 첫 메시지 #${idx + 1}`,
      };
    }
    case "char_lorebook":
    case "chat_lorebook":
    case "module_lorebook": {
      const scopeLabel =
        target.targetKind === "chat_lorebook"
          ? "채팅 로어북"
          : target.targetKind === "module_lorebook"
            ? "모듈 로어북"
            : "캐릭터 로어북";
      const idxLabel =
        typeof target.loreIndex === "number" ? ` #${target.loreIndex + 1}` : "";
      return {
        ...target,
        screen: "lorebook",
        fieldKey: target.fieldKey || "content",
        labelText: `${scopeLabel}${idxLabel}`,
      };
    }
    case "char_lua":
      return {
        ...target,
        screen: "scripts",
        labelText: `${charName} · Lua 트리거 스크립트`,
      };
    case "module_lua": {
      const modules = await listHelperModules();
      const mod =
        typeof target.moduleIndex === "number"
          ? modules.list[target.moduleIndex]
          : null;
      return {
        ...target,
        screen: "module",
        labelText: `모듈 "${mod?.name || "?"}" · Lua 스크립트`,
      };
    }
    case "char_regex":
      return {
        ...target,
        screen: "scripts",
        labelText: `${charName} · 정규식 #${(target.regexIndex ?? 0) + 1}`,
      };
    case "module_regex": {
      const modules = await listHelperModules();
      const mod =
        typeof target.moduleIndex === "number"
          ? modules.list[target.moduleIndex]
          : null;
      return {
        ...target,
        screen: "module",
        labelText: `모듈 "${mod?.name || "?"}" · 정규식 #${(target.regexIndex ?? 0) + 1}`,
      };
    }
    case "module_field": {
      const modules = await listHelperModules();
      const mod =
        typeof target.moduleIndex === "number"
          ? modules.list[target.moduleIndex]
          : null;
      return {
        ...target,
        screen: "module",
        labelText: `모듈 "${mod?.name || "?"}" · ${target.fieldKey || "backgroundEmbedding"}`,
      };
    }
    case "persona": {
      const personas = await listHelperPersonas();
      const idx = target.personaIndex ?? personas.activeIndex;
      const p = personas.list[idx];
      return {
        ...target,
        screen: "persona",
        fieldKey: target.fieldKey || "personaPrompt",
        personaIndex: idx,
        labelText: `페르소나 · ${p?.name || `#${idx + 1}`}`,
      };
    }
    case "chat_note":
      return {
        ...target,
        screen: "chat",
        fieldKey: "note",
        labelText: `${charName} · 작가의 노트`,
      };
    case "chat_input":
      return {
        ...target,
        screen: "chat",
        fieldKey: "input",
        labelText: `채팅 입력창 · ${charName} (유저 대필)`,
      };
    case "config":
      return {
        ...target,
        screen: "settings",
        labelText: target.fieldKey ? `설정 · ${target.fieldKey}` : "설정 / 컨피그",
      };
    default:
      return {
        ...target,
        screen,
        freeTalk: true,
        labelText: "자유대화",
      };
  }
}
