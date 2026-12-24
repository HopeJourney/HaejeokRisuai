import type {
  SqlCharacterListItem,
  SqlChatListItem,
} from "@risuai/storage-core/sqlStorage";
import type {
  CharacterFields,
  CharacterUpdate,
} from "@risuai/protocol/domain/character.ts";
import type { ChatFields } from "@risuai/protocol/domain/chat.ts";
import type { Message } from "@risuai/protocol/domain/database.ts";
import type {
  GroupChatFields,
  GroupChatUpdate,
} from "@risuai/protocol/domain/groupChat.ts";
import type { ModuleFields } from "@risuai/protocol/domain/module.ts";
import type { PersonaFields } from "@risuai/protocol/domain/persona.ts";
import type { SettingFields } from "@risuai/protocol/domain/setting.ts";
import { get } from "svelte/store";
import { selectedCharID } from "../core/stores.svelte";
import { activeSelection } from "../storage/sql/activeSelection.svelte";
import { getSqlStorage } from "../storage/sql/sqlStorageFactory";

/**
 * Character fields loaded by RisuHelper for inspection and editing.
 * RisuHelper가 조회 및 편집에 사용하는 캐릭터 필드 목록.
 */
export const HELPER_CHARACTER_KEYS = [
  "type",
  "chaId",
  "name",
  "desc",
  "firstMessage",
  "personality",
  "scenario",
  "exampleMessage",
  "systemPrompt",
  "postHistoryInstructions",
  "replaceGlobalNote",
  "additionalText",
  "creatorNotes",
  "notes",
  "alternateGreetings",
  "globalLore",
  "customscript",
  "triggerscript",
  "depth_prompt",
  "loreSettings",
  "bias",
  "tags",
  "backgroundHTML",
  "backgroundCSS",
  "defaultVariables",
  "customModuleToggle",
  "firstMsgIndex",
  "nickname",
  "translatorNote",
  "virtualscript",
] as const;

/**
 * Group chat fields loaded by RisuHelper for inspection and editing.
 * RisuHelper가 조회 및 편집에 사용하는 그룹 채팅 필드 목록.
 */
export const HELPER_GROUP_KEYS = [
  "type",
  "chaId",
  "name",
  "firstMessage",
  "characters",
  "characterTalks",
  "characterActive",
  "autoMode",
  "useCharacterLore",
  "orderByOrder",
  "oneAtTime",
  "globalLore",
  "customscript",
  "alternateGreetings",
  "creatorNotes",
  "backgroundHTML",
  "backgroundCSS",
  "defaultVariables",
  "loreSettings",
  "nickname",
  "virtualscript",
] as const;

/**
 * Chat fields loaded by RisuHelper for context and editing.
 * RisuHelper가 문맥 및 편집에 사용하는 채팅 필드 목록.
 */
export const HELPER_CHAT_KEYS = [
  "id",
  "characterId",
  "position",
  "name",
  "note",
  "localLore",
  "scriptstate",
  "modules",
  "fmIndex",
  "folderId",
  "hypaV3Data",
  "supaMemoryData",
  "lastDate",
  "bindedPersona",
] as const;

export type HelperCharacterData = Pick<
  CharacterFields,
  (typeof HELPER_CHARACTER_KEYS)[number]
>;

export type HelperGroupData = Pick<
  GroupChatFields,
  (typeof HELPER_GROUP_KEYS)[number]
>;

export type HelperChatData = Pick<
  ChatFields,
  (typeof HELPER_CHAT_KEYS)[number]
>;

export type LoadedHelperCharacter =
  | {
      kind: "character";
      chaId: string;
      charIndex: number;
      data: HelperCharacterData;
    }
  | {
      kind: "group";
      chaId: string;
      charIndex: number;
      data: HelperGroupData;
    };

export interface LoadedHelperChat {
  char: LoadedHelperCharacter;
  chat: HelperChatData;
  chatId: string;
  chatIndex: number;
  chats: SqlChatListItem[];
}

export interface PersonaListSnapshot {
  list: Array<
    Pick<
      PersonaFields,
      "name" | "personaPrompt" | "note" | "icon" | "largePortrait"
    > & { id: string; position: number }
  >;
  activeIndex: number;
  activeId: string | null;
}

export interface ModuleListSnapshot {
  list: Array<
    Pick<
      ModuleFields,
      | "name"
      | "description"
      | "namespace"
      | "lorebook"
      | "regex"
      | "trigger"
      | "backgroundEmbedding"
      | "customModuleToggle"
    > & { id: string; position: number }
  >;
  enabledModules: string[];
}

/**
 * Lists characters in storage order up to the requested limit.
 * 저장 순서대로 요청된 상한까지 캐릭터 목록을 조회함.
 *
 * @param limit - Maximum number of characters to return. 반환할 최대 캐릭터 수.
 */
export async function listHelperCharacters(
  limit = 200,
): Promise<SqlCharacterListItem[]> {
  const sql = await getSqlStorage();
  return await sql.character.list({ offset: 0, limit });
}

/**
 * Loads a character or group record by its ID and known kind.
 * ID와 종류를 기준으로 캐릭터 또는 그룹 레코드를 로드함.
 *
 * @param chaId - Character or group ID. 캐릭터 또는 그룹 ID.
 * @param kind - Record kind ("character" or "group"). 레코드 종류.
 * @param charIndex - Position index in the character list. 캐릭터 목록 내 위치 인덱스.
 */
export async function loadHelperCharacterById(
  chaId: string,
  kind: "character" | "group",
  charIndex: number,
): Promise<LoadedHelperCharacter | null> {
  const sql = await getSqlStorage();
  try {
    if (kind === "group") {
      const data = await sql.group.read(chaId, ...HELPER_GROUP_KEYS);
      return { kind: "group", chaId, charIndex, data };
    }
    const data = await sql.character.read(chaId, ...HELPER_CHARACTER_KEYS);
    return { kind: "character", chaId, charIndex, data };
  } catch {
    return null;
  }
}

/**
 * Resolves the currently active character or group from SQL storage.
 * SQL 저장소에서 현재 활성화된 캐릭터 또는 그룹을 조회함.
 */
export async function loadActiveHelperCharacter(): Promise<LoadedHelperCharacter | null> {
  const list = await listHelperCharacters(500);
  if (list.length === 0) return null;

  const activeChaId = activeSelection.chaId;
  if (activeChaId) {
    const idx = list.findIndex((item) => item.chaId === activeChaId);
    if (idx !== -1) {
      return await loadHelperCharacterById(
        list[idx].chaId,
        list[idx].type,
        idx,
      );
    }
  }

  const legacyIndex = get(selectedCharID);
  if (legacyIndex >= 0 && legacyIndex < list.length) {
    const item = list[legacyIndex];
    return await loadHelperCharacterById(item.chaId, item.type, legacyIndex);
  }

  return null;
}

/**
 * Loads a character or group by its zero-based list index.
 * 0-기반 목록 인덱스로 캐릭터 또는 그룹을 로드함.
 *
 * @param index - Zero-based character index. 0-기반 캐릭터 인덱스.
 */
export async function loadHelperCharacterByIndex(
  index: number,
): Promise<LoadedHelperCharacter | null> {
  if (!Number.isInteger(index) || index < 0) return null;
  const list = await listHelperCharacters(Math.max(index + 1, 200));
  const item = list[index];
  if (!item) return null;
  return await loadHelperCharacterById(item.chaId, item.type, index);
}

/**
 * Resolves the currently active chat for the active character.
 * 활성 캐릭터의 현재 선택된 채팅을 조회함.
 */
export async function loadActiveHelperChat(): Promise<LoadedHelperChat | null> {
  const char = await loadActiveHelperCharacter();
  if (!char) return null;
  const sql = await getSqlStorage();
  const chats = await sql.chat.list(char.chaId, { offset: 0, limit: 200 });
  if (chats.length === 0) return null;

  const activeChatId = activeSelection.chatId;
  let chatIndex = activeChatId
    ? chats.findIndex((c) => c.id === activeChatId)
    : -1;
  if (chatIndex === -1) chatIndex = 0;

  const targetChat = chats[chatIndex];
  const chat = await sql.chat.read(targetChat.id, ...HELPER_CHAT_KEYS);
  return {
    char,
    chat,
    chatId: targetChat.id,
    chatIndex,
    chats,
  };
}

/**
 * Loads a specific chat by index for a character.
 * 캐릭터의 특정 인덱스 채팅을 로드함.
 *
 * @param chaId - Character ID. 캐릭터 ID.
 * @param chatIndex - Zero-based chat index. 0-기반 채팅 인덱스.
 */
export async function loadHelperChatByIndex(
  chaId: string,
  chatIndex: number,
): Promise<{ chat: HelperChatData; chatId: string; chats: SqlChatListItem[] } | null> {
  const sql = await getSqlStorage();
  const chats = await sql.chat.list(chaId, { offset: 0, limit: 200 });
  if (!Number.isInteger(chatIndex) || chatIndex < 0 || chatIndex >= chats.length) {
    return null;
  }
  const target = chats[chatIndex];
  const chat = await sql.chat.read(target.id, ...HELPER_CHAT_KEYS);
  return { chat, chatId: target.id, chats };
}

/**
 * Lists all personas along with the active persona ID and index.
 * 모든 페르소나와 활성 페르소나 ID 및 인덱스를 조회함.
 */
export async function listHelperPersonas(): Promise<PersonaListSnapshot> {
  const sql = await getSqlStorage();
  const [list, active] = await Promise.all([
    sql.persona.list(
      { offset: 0, limit: 200 },
      "name",
      "personaPrompt",
      "note",
      "icon",
      "largePortrait",
    ),
    sql.persona.active.get(),
  ]);
  const activeId = active?.id ?? null;
  const foundIdx = activeId ? list.findIndex((p) => p.id === activeId) : -1;
  return {
    list,
    activeIndex: foundIdx >= 0 ? foundIdx : 0,
    activeId,
  };
}

/**
 * Lists all modules with RisuHelper-relevant fields and global enablement state.
 * RisuHelper가 사용하는 필드와 전역 활성화 상태를 포함해 모든 모듈을 조회함.
 */
export async function listHelperModules(): Promise<ModuleListSnapshot> {
  const sql = await getSqlStorage();
  const [list, enabled] = await Promise.all([
    sql.module.list(
      { offset: 0, limit: 200 },
      "name",
      "description",
      "namespace",
      "lorebook",
      "regex",
      "trigger",
      "backgroundEmbedding",
      "customModuleToggle",
    ),
    sql.setting.get("enabledModules"),
  ]);
  return {
    list,
    enabledModules: Array.isArray(enabled) ? enabled : [],
  };
}

/**
 * Updates a character record in SQL storage.
 * SQL 저장소의 캐릭터 레코드를 업데이트함.
 *
 * @param chaId - Character ID. 캐릭터 ID.
 * @param patch - Partial character update fields. 캐릭터 부분 업데이트 필드.
 */
export async function updateHelperCharacterRecord(
  chaId: string,
  patch: CharacterUpdate,
): Promise<void> {
  const sql = await getSqlStorage();
  await sql.character.update(chaId, patch);
}

/**
 * Updates a group chat record in SQL storage.
 * SQL 저장소의 그룹 채팅 레코드를 업데이트함.
 *
 * @param chaId - Group chat ID. 그룹 채팅 ID.
 * @param patch - Partial group chat update fields. 그룹 채팅 부분 업데이트 필드.
 */
export async function updateHelperGroupRecord(
  chaId: string,
  patch: GroupChatUpdate,
): Promise<void> {
  const sql = await getSqlStorage();
  await sql.group.update(chaId, patch);
}

/**
 * Replaces the full message sequence of a chat via `ISqlStorage.message` APIs.
 * `ISqlStorage.message` API를 통해 채팅의 전체 메시지 시퀀스를 교체함.
 *
 * @param chatId - Chat ID. 채팅 ID.
 * @param prevMessages - Previous message list. 이전 메시지 목록.
 * @param nextMessages - Desired message list. 적용할 메시지 목록.
 */
export async function syncChatMessages(
  chatId: string,
  prevMessages: readonly Message[],
  nextMessages: readonly Message[],
): Promise<void> {
  const sql = await getSqlStorage();
  const nextIds = new Set<string>();
  for (const m of nextMessages) {
    if (typeof m.chatId === "string" && m.chatId.length > 0) {
      nextIds.add(m.chatId);
    }
  }
  for (const prev of prevMessages) {
    if (prev.chatId && !nextIds.has(prev.chatId)) {
      await sql.message.delete(chatId, prev.chatId);
    }
  }
  for (let i = 0; i < nextMessages.length; i++) {
    await sql.message.save(chatId, { ...nextMessages[i], position: i });
  }
}

/**
 * Reads a map of root settings by key from SQL storage.
 * SQL 저장소에서 키 목록에 해당하는 루트 설정 맵을 조회함.
 *
 * @param keys - Setting keys to read. 읽을 설정 키 목록.
 */
export async function readHelperSettings<K extends keyof SettingFields>(
  keys: readonly K[],
): Promise<Partial<Pick<SettingFields, K>>> {
  const sql = await getSqlStorage();
  return await sql.setting.getMany(keys);
}
