import type { MessageGenerationInfo } from "@risuai/protocol/domain/database.ts";
import type { ISqlStorage } from "@risuai/storage-core/sqlStorage";

/**
 * Persists generation metadata onto the specified assistant message without overwriting edits.
 * 편집 내용을 덮어쓰지 않고 지정된 어시스턴트 메시지에 생성 메타데이터를 저장함.
 *
 * @param storage - SQL storage handle. SQL 저장소 핸들.
 * @param _chatId - Owning chat ID (retained for call-site clarity). 소속 채팅 ID.
 * @param messageId - Target assistant message ID. 대상 어시스턴트 메시지 ID.
 * @param generationInfo - Generation metadata to persist. 저장할 생성 메타데이터.
 */
export async function saveGenerationInfo(
  storage: ISqlStorage,
  _chatId: string,
  messageId: string,
  generationInfo: MessageGenerationInfo,
): Promise<void> {
  try {
    const { role } = await storage.message.read(messageId, "role");
    if (role !== "char") return;
    await storage.message.update(messageId, { generationInfo });
  } catch {
    // Message may have been deleted before generation finalized.
  }
}
