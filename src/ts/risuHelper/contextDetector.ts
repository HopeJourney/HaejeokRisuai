/**
 * RisuHelper Native Integration — Context Detector
 * Uses HaejeokRisuai reactive stores + optional focused element hints
 * instead of fragile iframe DOM scraping.
 */

import { get } from "svelte/store";
import {
  CharConfigSubMenu,
  openPersonaList,
  selectedCharID,
  SettingsMenuIndex,
  settingsOpen,
} from "../stores.svelte";
import { characterStore, moduleStore, personaStore } from "../stores/domain";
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
  const charId = get(selectedCharID);
  if (charId < 0) return "unknown";

  const sub = get(CharConfigSubMenu);
  // CharConfig tabs: 0=basic, 1=display/advanced, 2=lorebook, 3=scripts, 4=tts, 5=advanced, 6=share
  if (sub === 2) return "lorebook";
  if (sub === 3) return "scripts";
  if (sub === 0 || sub === 1 || sub === 5) return "character";
  return "chat";
}

function detectFocusedChatInput(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  if (el.closest("[data-risu-helper-panel]")) return false;
  const tag = el.tagName?.toLowerCase();
  if (tag !== "textarea") return false;
  return Boolean(
    el.classList.contains("text-input-area") ||
      el.closest(".default-chat-screen") ||
      el.getAttribute("data-chat-input") === "true",
  );
}

export function detectNativeContext(manualTarget: HelperTarget | null): HelperContext {
  const screen = detectScreenFromStores();
  const char = characterStore.getCurrentCharacter();
  const charName = char?.name || "선택된 캐릭터 없음";

  if (manualTarget && manualTarget.targetKind !== "general") {
    return buildContextFromTarget(manualTarget, screen);
  }

  if (screen === "persona") {
    const idx = personaStore.activeIndex ?? 0;
    const p = personaStore.list[idx];
    return {
      screen: "persona",
      targetKind: "persona",
      fieldKey: "personaPrompt",
      personaIndex: idx,
      labelText: `페르소나 · ${p?.name || `#${idx + 1}`}`,
    };
  }

  if (screen === "module" && moduleStore.list.length > 0) {
    return {
      screen: "module",
      targetKind: "general",
      freeTalk: true,
      screenHint: SCREEN_LABELS.module,
      labelText: "모듈 화면 (자유대화 · 수동 선택 가능)",
    };
  }

  if (screen === "settings") {
    return {
      screen: "settings",
      targetKind: "config",
      labelText: "설정 / 컨피그",
    };
  }

  if (char) {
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

export function buildContextFromTarget(target: HelperTarget, screen: HelperScreen): HelperContext {
  const char = characterStore.getCurrentCharacter();
  const charName = char?.name || "캐릭터";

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
      const idxLabel = typeof target.loreIndex === "number" ? ` #${target.loreIndex + 1}` : "";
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
      const mod = typeof target.moduleIndex === "number" ? moduleStore.list[target.moduleIndex] : null;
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
      const mod = typeof target.moduleIndex === "number" ? moduleStore.list[target.moduleIndex] : null;
      return {
        ...target,
        screen: "module",
        labelText: `모듈 "${mod?.name || "?"}" · 정규식 #${(target.regexIndex ?? 0) + 1}`,
      };
    }
    case "module_field": {
      const mod = typeof target.moduleIndex === "number" ? moduleStore.list[target.moduleIndex] : null;
      return {
        ...target,
        screen: "module",
        labelText: `모듈 "${mod?.name || "?"}" · ${target.fieldKey || "backgroundEmbedding"}`,
      };
    }
    case "persona": {
      const idx = target.personaIndex ?? personaStore.activeIndex ?? 0;
      const p = personaStore.list[idx];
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
