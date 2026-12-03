/**
 * `events.stream()`: the live event feed, `GET /v1/events/stream`, as an
 * async iterator that survives reconnects.
 *
 * The route is Server-Sent Events. Each `message` frame carries one event,
 * byte for byte the body a webhook delivery of it carries. Everything the
 * caller should not have to think about lives here: resuming from the last
 * event after a dropped connection, skipping an event a resume sends twice,
 * telling a dead socket from a quiet account, and telling a refusal (raise)
 * from a hiccup (reconnect). `sdk/AGENTS.md` ("Event stream contract") is
 * the shared contract; python and php implement the same one.
 */

import {
  APIConnectionError,
  APIError,
  AuthenticationError,
  RateLimitError,
} from "./errors.js";
import type { UnknownWebhookEvent, WebhookEvent } from "./generated/models.js";
import type { BillKitLogger } from "./logging.js";
import { backoffForMs, sleep, type RetryPolicy } from "./retry.js";

/** One parsed Server-Sent Events frame. */
export interface SseFrame {
  /** The `event:` field; `message` when the frame names none. */
  event: string;
  /** Every `data:` line of the frame, joined with `\n`. */
  data: string;
  /** The frame's own `id:` field, when it has one. */
  id: string | undefined;
}

/**
 * An incremental SSE parser: feed it text as it arrives, in chunks of any
 * size, and it hands back the frames completed so far.
 *
 * Follows the WHATWG event-stream rules that matter here: a line ends at
 * CRLF, LF or CR; a line starting with `:` is a comment; a field without a
 * colon has an empty value; one space after the colon is dropped; `data`
 * lines join with `\n`; a blank line dispatches, and a frame with no data
 * is dropped. Unlike a browser `EventSource`, `id` belongs to the frame it
 * came in rather than persisting, because the cursor the SDK keeps is the
 * last event it handed over, not the last id it parsed.
 */
export class SseParser {
  private buffer = "";
  private event = "";
  private data: string[] = [];
  private id: string | undefined;
  private hasData = false;

  /** Parse a chunk. A CR at the very end waits for the next chunk, in case it is half of a CRLF. */
  feed(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch !== "\n" && ch !== "\r") continue;
      if (ch === "\r") {
        if (i + 1 === this.buffer.length) break;
        const line = this.buffer.slice(start, i);
        if (this.buffer[i + 1] === "\n") i++;
        start = i + 1;
        this.line(line, frames);
        continue;
      }
      this.line(this.buffer.slice(start, i), frames);
      start = i + 1;
    }
    this.buffer = this.buffer.slice(start);
    return frames;
  }

  /** Bytes held back waiting for the end of their line. */
  get pending(): number {
    return this.buffer.length;
  }

  private line(line: string, frames: SseFrame[]): void {
    if (line === "") {
      if (this.hasData) {
        frames.push({ event: this.event || "message", data: this.data.join("\n"), id: this.id });
      }
      this.event = "";
      this.data = [];
      this.id = undefined;
      this.hasData = false;
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    switch (field) {
      case "event":
        this.event = value;
        break;
      case "data":
        this.data.push(value);
        this.hasData = true;
        break;
      case "id":
        // The spec ignores an id containing NUL; so does this.
        if (!value.includes("\0")) this.id = value;
        break;
      default:
        // `retry` and anything unknown: nothing to do.
        break;
    }
  }
}

/** Timing and memory knobs. Fields, not constants, so tests run in milliseconds. */
export interface StreamTuning {
  /**
   * How long an open stream may produce no bytes at all before it counts as
   * dead. The server sends a keep-alive comment every 15 seconds of quiet,
   * so 45 seconds is three missed ones.
   */
  stallMs: number;
  /** How long a connection must last before the reconnect backoff starts over. */
  stableMs: number;
  /** How many yielded event ids to remember, to skip one a resume sends again. */
  rememberIds: number;
}

export const DEFAULT_STREAM_TUNING: StreamTuning = {
  stallMs: 45_000,
  stableMs: 30_000,
  rememberIds: 1024,
};

/** What the stream needs from the client. Internal. */
export interface StreamDeps {
  /**
   * Open one connection. Resolves once the response headers are in and the
   * status is 2xx; rejects with the SDK's typed error otherwise, after the
   * transport's own retry budget.
   */
  open(startingAfter: string | undefined): Promise<ReadableStream<Uint8Array>>;
  /** The newest event id in the account, or `undefined` when there is none. */
  newestEventId(): Promise<string | undefined>;
  logger: BillKitLogger;
  policy: RetryPolicy;
  /** The stream URL with no query string, for logging. */
  loggedUrl: string;
  signal: AbortSignal | undefined;
  startingAfter: string | undefined;
  tuning: StreamTuning;
}

/** A bounded memory of ids, oldest forgotten first. */
class RecentIds {
  private readonly ids = new Set<string>();
  private readonly order: string[] = [];

  constructor(private readonly cap: number) {}

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    if (this.ids.has(id)) return;
    this.ids.add(id);
    this.order.push(id);
    if (this.order.length > this.cap) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.ids.delete(oldest);
    }
  }
}

/** Why one connection ended without an error the caller has to see. */
type EndReason = "end of stream" | "server timeout" | "stalled";

/** The stream stopped producing bytes. Internal: it only ever means "reconnect". */
class StallError extends Error {}

/**
 * Whether a failure to open (or keep) a connection is worth another try
 * once the stream has been up: the network, a stall, a 5xx, a 429. Every
 * other API error is the server's considered answer, and asking again gets
 * the same one.
 */
function isTransient(err: unknown): boolean {
  if (err instanceof APIConnectionError) return true;
  if (err instanceof APIError) return err.statusCode >= 500 || err.statusCode === 429;
  return false;
}

/**
 * What a reconnect warning says about the failure: the error's class, and
 * the status for an API error. Never its message, which can be a foreign
 * library's text quoting the full URL, query string included.
 */
function describe(err: unknown): string {
  if (err instanceof APIError) return `${err.name} (HTTP ${err.statusCode})`;
  if (err instanceof Error) return err.name;
  return "error";
}

function frameMessage(data: string, fallback: string): string {
  try {
    const parsed = JSON.parse(data) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim() !== "") return parsed.message.trim();
  } catch {
    // Fall through to the fallback.
  }
  return fallback;
}

function parseEvent(frame: SseFrame): WebhookEvent | UnknownWebhookEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.data);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    // Raised rather than skipped: skipping loses the event, and resuming
    // from before it would only fetch the same frame again.
    throw new APIError(
      `BillKit: the event stream sent a message frame${frame.id ? ` (${frame.id})` : ""} ` +
        "whose data is not a JSON object. Read the event with events.retrieve, or " +
        "events.list from the last id you handled.",
      { statusCode: 200, rawBody: frame.data },
    );
  }
  return parsed as WebhookEvent | UnknownWebhookEvent;
}

/** Read one chunk, or fail with {@link StallError} after `stallMs` of silence. */
async function readWithin(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  stallMs: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const stall = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new StallError()), stallMs);
  });
  try {
    return await Promise.race([reader.read(), stall]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * The stream itself. See the module comment and `sdk/AGENTS.md` for what
 * reconnects and what is raised.
 */
export async function* streamEvents(
  deps: StreamDeps,
): AsyncGenerator<WebhookEvent | UnknownWebhookEvent, void, undefined> {
  const { logger, policy, loggedUrl, signal, tuning } = deps;
  const seen = new RecentIds(tuning.rememberIds);

  // With no cursor, the first connection starts from "now". A reconnect
  // before the first event arrives would then have no cursor either, and
  // whatever was recorded in between would be skipped without a trace. The
  // newest existing id is an equally valid "now" that a reconnect can
  // resume from. A failure here is the same failure the stream would hit
  // (same scope), so it is raised as it is.
  let cursor = deps.startingAfter ?? (await deps.newestEventId());

  let connected = false;
  // Reconnects since the last connection that lasted `stableMs`.
  let failures = 0;

  for (;;) {
    if (signal?.aborted) throw signal.reason;
    let body: ReadableStream<Uint8Array>;
    try {
      body = await deps.open(cursor);
    } catch (err) {
      if (!connected || !isTransient(err)) throw err;
      failures++;
      await backOff(describe(err), err);
      continue;
    }

    connected = true;
    const openedAt = Date.now();
    logger.debug("BillKit event stream opened", { url: loggedUrl, resuming: cursor !== undefined });

    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    let reason: EndReason = "end of stream";
    let failure: unknown;
    try {
      read: for (;;) {
        const chunk = await readWithin(reader, tuning.stallMs);
        if (chunk.done) break;
        for (const frame of parser.feed(decoder.decode(chunk.value, { stream: true }))) {
          if (frame.event === "message") {
            const event = parseEvent(frame);
            const id = typeof event.id === "string" ? event.id : frame.id;
            if (id !== undefined && seen.has(id)) continue;
            if (id !== undefined) {
              seen.add(id);
              cursor = id;
            }
            // Events already buffered must not outlive an abort: the caller
            // stopped, so nothing more is handed to their loop.
            if (signal?.aborted) throw signal.reason;
            yield event;
          } else if (frame.event === "timeout") {
            reason = "server timeout";
            break read;
          } else if (frame.event === "unauthorized") {
            throw new AuthenticationError(
              `BillKit: the event stream was closed by the server: ${frameMessage(
                frame.data,
                "this API key is no longer valid.",
              )}`,
              { statusCode: 401, type: "authentication_error", rawBody: frame.data },
            );
          }
          // Any other event name is one this SDK predates: ignored.
        }
      }
    } catch (err) {
      if (err instanceof StallError) {
        reason = "stalled";
      } else if (signal?.aborted) {
        throw signal.reason;
      } else if (isTransient(err)) {
        failure = err;
      } else {
        throw err;
      }
    } finally {
      // Closes the connection: on a reconnect, on an error, and when the
      // caller leaves its `for await` loop (which lands here via return()).
      await reader.cancel().catch(() => undefined);
    }

    const lasted = Date.now() - openedAt >= tuning.stableMs;
    if (lasted) failures = 0;
    if (failure !== undefined) {
      failures++;
      await backOff(describe(failure), failure);
    } else if (reason === "server timeout" && lasted) {
      // The server's hourly ceiling, not a fault: straight back in. A
      // timeout soon after connecting is the server shedding a stream that
      // fell behind, and is backed off like any other short connection.
      logger.debug("BillKit event stream ended", { url: loggedUrl, reason });
    } else {
      failures++;
      await backOff(reason, undefined);
    }
  }

  async function backOff(why: string, err: unknown): Promise<void> {
    let delayMs = backoffForMs(failures + 1, policy);
    if (err instanceof RateLimitError && err.retryAfter !== undefined) {
      delayMs = Math.max(delayMs, err.retryAfter * 1000);
    }
    logger.warn("BillKit event stream reconnecting", {
      url: loggedUrl,
      reason: why,
      attempt: failures,
      delayMs,
    });
    await sleep(delayMs, signal);
  }
}
