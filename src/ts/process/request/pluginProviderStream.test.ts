import { get } from "svelte/store";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginV2 } from "src/ts/plugins/plugins.svelte";
import { requestPlugin } from "./browserRuntimeProviders";
import {
  modelRequestNotices,
  notifyModelRequest,
  trackModelResponse,
} from "./modelRequestNotices";
import type { RequestDataArgumentExtended } from "./requestContracts";

function makeRequestArg(
  overrides: Partial<RequestDataArgumentExtended> = {},
): RequestDataArgumentExtended {
  return {
    formated: [{ role: "user", content: "hello" }],
    bias: {},
    biasString: [],
    aiModel: "pluginmodel:::test-stream-provider",
    mode: "otherAx",
    maxTokens: 128,
    useStreaming: false,
    ...overrides,
  } as RequestDataArgumentExtended;
}

function makeStringStream(chunks: string[]): ReadableStream<string> {
  return new ReadableStream<string>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe("requestPlugin stream handling", () => {
  afterEach(() => {
    pluginV2.providers.delete("test-stream-provider");
    pluginV2.providerOptions.delete("test-stream-provider");
    vi.restoreAllMocks();
  });

  it("collects a plugin ReadableStream into a success string when useStreaming is false", async () => {
    pluginV2.providers.set("test-stream-provider", async () => ({
      success: true,
      content: makeStringStream(["Rainy ", "Café ", "Chat"]),
    }));

    const finish = notifyModelRequest("test-stream-provider", "otherAx");
    const res = await trackModelResponse(
      requestPlugin(makeRequestArg({ useStreaming: false })),
      finish,
    );

    expect(res).toEqual({
      type: "success",
      result: "Rainy Café Chat",
      model: "pluginmodel:::test-stream-provider",
    });

    const latestNotice = get(modelRequestNotices).at(-1);
    expect(latestNotice?.endedAt).toBeDefined();
    expect(latestNotice?.failed).toBe(false);
    expect(latestNotice?.outputText).toBe("Rainy Café Chat");
  });

  it("returns a streaming response when useStreaming is true", async () => {
    pluginV2.providers.set("test-stream-provider", async () => ({
      success: true,
      content: makeStringStream(["Hello ", "world"]),
    }));

    const res = await requestPlugin(makeRequestArg({ useStreaming: true }));

    expect(res.type).toBe("streaming");
    if (res.type !== "streaming") return;

    const reader = res.result.getReader();
    const chunks: string[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value["0"]);
    }
    expect(chunks).toEqual(["Hello ", "Hello world"]);
  });

  it("cancels the stream and returns Aborted when aborted while buffering non-streaming output", async () => {
    let cancelled = false;
    const stream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue("partial");
      },
      cancel() {
        cancelled = true;
      },
    });
    pluginV2.providers.set("test-stream-provider", async () => ({
      success: true,
      content: stream,
    }));

    const controller = new AbortController();
    const promise = requestPlugin(
      makeRequestArg({
        useStreaming: false,
        abortSignal: controller.signal,
      }),
    );

    await Promise.resolve();
    controller.abort();

    const res = await promise;
    expect(res).toEqual({
      type: "fail",
      result: "Aborted",
      model: "pluginmodel:::test-stream-provider",
    });
    expect(cancelled).toBe(true);
  });
});
