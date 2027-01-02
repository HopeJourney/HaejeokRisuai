import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import type { Message } from "@risuai/protocol/domain/database.ts";
import type { ScriptingApiDefinition } from "../../types";

const logger = getLogger(["haejeok", "lua", "chat"]);

const fullChatItemSchema = z.object({
  role: z
    .string()
    .transform((role): "user" | "char" => (role === "user" ? "user" : "char")),
  data: z.string().optional(),
  chatId: z.string().optional(),
});

const fullChatSchema = z.union([
  z.array(fullChatItemSchema),
  z
    .strictObject({})
    .transform(
      (): Array<{ role: "user" | "char"; data?: string; chatId?: string }> =>
        [],
    ),
]);

/**
 * Scripting API definition for `setFullChatMain`.
 * Replaces the entire current chat message list with the parsed JSON array,
 * preserving extra fields from the previous messages, when the id is a safe
 * id and a chat exists, marking the messages as mutated.
 *
 * `setFullChatMain` 스크립팅 API 정의.
 * id가 안전한 id이고 채팅이 존재하는 경우 파싱된 JSON 배열로 현재 채팅 메시지
 * 목록 전체를 교체하며, 이전 메시지의 추가 필드를 보존하고 메시지가
 * 변경되었음을 표시함.
 */
export const setFullChatMainApi: ScriptingApiDefinition = {
  name: "setFullChatMain",
  /**
   * Creates the `setFullChatMain` handler bound to the given scripting context.
   * 주어진 스크립팅 컨텍스트에 바인딩된 `setFullChatMain` 핸들러를 생성함.
   */
  create: (ctx) => {
    return (id: string, value: string) => {
      logger.debug("setFullChatMain called: length={length}, count={count}", {
        length: value.length,
        count: ctx.state.chat?.message.length ?? 0,
        mode: ctx.mode,
      });
      if (!ctx.safeIds.has(id) || !ctx.state.chat) {
        logger.debug("setFullChatMain: permission denied or no chat available");
        return;
      }

      const realValue = fullChatSchema.parse(JSON.parse(value));
      const byChatId = new Map<string, Message>();
      for (const message of ctx.state.chat.message) {
        if (message.chatId) {
          byChatId.set(message.chatId, message);
        }
      }

      const previousMessages = ctx.state.chat.message;
      ctx.state.chat.message = realValue.map((v, index) => {
        const existing = v.chatId
          ? byChatId.get(v.chatId)
          : previousMessages.at(index);
        if (existing) {
          if (v.chatId) byChatId.delete(v.chatId);
          return {
            ...existing,
            role: v.role,
            data: v.data ?? "",
          };
        }
        return {
          chatId: v.chatId || crypto.randomUUID(),
          illustrations: [],
          role: v.role,
          data: v.data ?? "",
          saying: "",
          time: Date.now(),
          generationInfo: {},
          promptInfo: {},
          name: "",
          otherUser: false,
          disabled: false,
          isComment: false,
        };
      });
      ctx.state.messagesMutated = true;
      ctx.state.scheduleFlushMessages?.();
    };
  },
};