import type { GlobalFetchArgs } from "./shared";
import {
  attachFetchLogToResponse,
  pipeFetchLogStream,
} from "./streamedFetchLog";

export interface fetchLog {
  body: string;
  header: string;
  response: string;
  success: boolean;
  date: string;
  url: string;
  responseType?: string;
  chatId?: string;
  status?: number;
}

const fetchLogs: fetchLog[] = [];

/**
 * Retrieves fetch data for a given chat ID.
 * 주어진 채팅 ID에 해당하는 페치 로그 항목을 조회함.
 *
 * @param id - Chat ID to search for in the fetch log. 페치 로그에서 검색할 채팅 ID.
 * @returns Matching fetch log entry, or null when not found. 일치하는 페치 로그 항목, 없으면 null.
 */
export function getFetchData(id: string) {
  for (const log of fetchLogs) if (log.chatId === id) return log;

  return null;
}

/** Arguments for constructing a fetch log entry. 페치 로그 항목을 생성하기 위한 인자. */
export interface FetchLogInput {
  body: unknown;
  headers?: { [key: string]: string };
  response: unknown;
  success: boolean;
  url: string;
  resType?: string;
  chatId?: string;
  status?: number;
}

const MAX_FETCH_LOGS = 20;

/**
 * Builds a fetch log entry without inserting it into the log list yet.
 * 로그 목록에 아직 추가하지 않고 페치 로그 항목을 생성함.
 *
 * @param arg - Arguments for the fetch log entry. 페치 로그 항목 인자.
 * @returns Newly created fetch log entry. 새로 생성된 페치 로그 항목.
 */
export function createFetchLogEntry(arg: FetchLogInput): fetchLog {
  return {
    body:
      typeof arg.body === "string"
        ? arg.body
        : JSON.stringify(arg.body, null, 2),
    header: JSON.stringify(arg.headers ?? {}, null, 2),
    response:
      typeof arg.response === "string"
        ? arg.response
        : JSON.stringify(arg.response, null, 2),
    responseType: arg.resType ?? "json",
    success: arg.success,
    date: new Date().toLocaleTimeString(),
    url: arg.url,
    chatId: arg.chatId,
    status: arg.status,
  };
}

/**
 * Inserts a completed fetch log entry at the front of the request log list,
 * capping the retained history to the latest 20 entries.
 * 완료된 페치 로그 항목을 요청 로그 목록의 맨 앞에 추가하고 최근 20개만 유지함.
 *
 * @param entry - Completed fetch log entry to record. 기록할 완료된 페치 로그 항목.
 */
export function recordFetchLogEntry(entry: fetchLog): void {
  entry.date = new Date().toLocaleTimeString();
  fetchLogs.unshift(entry);
  if (fetchLogs.length > MAX_FETCH_LOGS) fetchLogs.pop();
}

/**
 * Adds a fetch log entry and returns the stored entry reference.
 * 페치 로그 항목을 추가하고 저장된 항목 참조를 반환함.
 *
 * @param arg - Arguments for the fetch log entry. 페치 로그 항목 인자.
 * @returns Added fetch log entry. 추가된 페치 로그 항목.
 */
export function addFetchLogEntry(arg: FetchLogInput): fetchLog {
  const entry = createFetchLogEntry(arg);
  recordFetchLogEntry(entry);
  return entry;
}

/**
 * Adds a fetch log entry.
 * 페치 로그 항목을 추가함.
 *
 * @param arg - Arguments for the fetch log entry (body, headers, response, success, url, resType, chatId, status). 페치 로그 항목 인자(body, headers, response, success, url, resType, chatId, status).
 * @returns Index of the added fetch log entry. 추가된 페치 로그 항목의 인덱스.
 */
export function addFetchLog(arg: FetchLogInput): number {
  addFetchLogEntry(arg);
  return 0;
}

/**
 * Metadata describing the outcome of a global fetch attempt.
 * 전역 페치 시도의 결과를 설명하는 메타데이터.
 */
export type FetchLogOutcome = {
  success: boolean;
  status?: number;
};

/**
 * Adds a fetch log entry in the global fetch log.
 *
 * @param response - The response data.
 * @param url - The URL of the fetch request.
 * @param arg - The arguments for the fetch request.
 * @param outcome - Success flag and HTTP status of the attempt.
 */
export function addFetchLogInGlobalFetch(
  response: unknown,
  url: string,
  arg: GlobalFetchArgs,
  outcome: FetchLogOutcome,
) {
  try {
    fetchLogs.unshift({
      body: JSON.stringify(arg.body, null, 2),
      header: JSON.stringify(arg.headers ?? {}, null, 2),
      response: JSON.stringify(response, null, 2),
      success: outcome.success,
      date: new Date().toLocaleTimeString(),
      url: url,
      chatId: arg.chatId,
      status: outcome.status,
    });
  } catch {
    fetchLogs.unshift({
      body: JSON.stringify(arg.body, null, 2),
      header: JSON.stringify(arg.headers ?? {}, null, 2),
      response: `${response}`,
      success: outcome.success,
      date: new Date().toLocaleTimeString(),
      url: url,
      chatId: arg.chatId,
      status: outcome.status,
    });
  }

  if (fetchLogs.length > 20) fetchLogs.pop();
}

/**
 * Retrieves the request log as a formatted string.
 * 요청 로그를 포맷된 문자열로 반환함.
 *
 * @returns Formatted request log. 포맷된 요청 로그 문자열.
 */
export function getRequestLog() {
  let logString = "";
  const b = "\n```json\n";
  const bend = "\n```\n";

  for (const log of fetchLogs) {
    logString +=
      `## ${log.date}\n\n* Request URL\n\n${b}${log.url}${bend}\n\n* Request Body\n\n${b}${log.body}${bend}\n\n* Request Header\n\n${b}${log.header}${bend}\n\n` +
      `* Response Body\n\n${b}${log.response}${bend}\n\n* Response Success\n\n${b}${log.success}${bend}\n\n`;
  }

  return logString;
}

/**
 * Retrieves the fetch logs array.
 * 페치 로그 배열을 반환함.
 *
 * @returns Fetch logs array. 페치 로그 배열.
 */
export function getFetchLogs() {
  return fetchLogs;
}

/**
 * Pipes the fetch log to a readable stream.
 * 페치 로그 기록을 위해 읽기 스트림을 분기함.
 *
 * @param fetchLogIndex - Index of the fetch log. 페치 로그 인덱스.
 * @param readableStream - Readable stream to pipe. 분기할 읽기 스트림.
 * @returns New readable stream for the caller. 호출자가 소비할 새 읽기 스트림.
 */
export function pipeFetchLog(
  fetchLogIndex: number,
  readableStream: ReadableStream<Uint8Array>,
  contentType: string | null = null,
) {
  const entry = fetchLogs.at(fetchLogIndex);
  if (!entry) return readableStream;
  return pipeFetchLogStream(entry, readableStream, contentType);
}

/**
 * Pipes a pending fetch log entry to a readable stream and records the entry
 * into the request log only after the stream completes or errors.
 * 대기 중인 페치 로그 항목을 읽기 스트림에 연결하고, 스트림이 완료되거나
 * 오류가 발생한 뒤에만 요청 로그에 기록함.
 *
 * @param entry - Pending fetch log entry. 대기 중인 페치 로그 항목.
 * @param readableStream - Readable stream to tee for logging. 로깅을 위해 분기할 읽기 스트림.
 * @returns Consumer readable stream. 호출자가 소비할 읽기 스트림.
 */
export function pipeDeferredFetchLog(
  entry: fetchLog,
  readableStream: ReadableStream<Uint8Array>,
  contentType: string | null = null,
): ReadableStream<Uint8Array> {
  return pipeFetchLogStream(entry, readableStream, contentType, () => {
    recordFetchLogEntry(entry);
  });
}

/**
 * Attaches a pending fetch log entry to a Response so the log is recorded only
 * after the response stream finishes (or immediately for empty/binary bodies).
 * 응답 스트림이 끝난 뒤에만 로그가 기록되도록 대기 중인 페치 로그 항목을
 * Response에 연결함(빈 바디 또는 바이너리인 경우 즉시 기록).
 *
 * @param entry - Pending fetch log entry, or null when logging is disabled. 대기 중인 페치 로그 항목, 로깅 비활성 시 null.
 * @param response - HTTP Response to observe. 관찰할 HTTP Response.
 * @returns Response whose body is teed for deferred logging. 지연 로깅을 위해 바디가 분기된 Response.
 */
export function attachDeferredFetchLog(
  entry: fetchLog | null,
  response: Response,
): Response {
  if (!entry) return response;
  return attachFetchLogToResponse(entry, response, () => {
    recordFetchLogEntry(entry);
  });
}
