/**
 * `events.stream()` against a fetch double that serves real SSE bodies,
 * chunk by chunk, so a stall is a body that genuinely stops producing bytes
 * and leaving the loop genuinely cancels it.
 */

import { describe, expect, it } from "vitest";

import { BillKit } from "../src/client.js";
import {
  APIError,
  AuthenticationError,
  InvalidRequestError,
  ServerError,
} from "../src/errors.js";
import { SseParser, type StreamTuning } from "../src/eventStream.js";
import type { BillKitLogger, LogContext } from "../src/logging.js";
import type { EventsStreamParams } from "../src/params.js";
import { Events } from "../src/resources.js";
import type { RetryPolicy } from "../src/retry.js";
import { Transport, type RequestOptions } from "../src/transport.js";

const BASE = "https://test.billkit.eu";
const NO_WAIT: RetryPolicy = {
  maxAttempts: 1,
  initialBackoffMs: 0,
  backoffMultiplier: 1,
  maxBackoffMs: 0,
  jitter: 0,
};
const FAST: StreamTuning = { stallMs: 60, stableMs: 30_000, rememberIds: 1024 };

/** A body part: text to send, a pause in milliseconds, or HANG to stop sending without closing. */
const HANG = Symbol("hang");
type Part = string | number | typeof HANG;

interface Staged {
  status?: number;
  /** For a stream: the body, in the chunks it arrives in. */
  parts?: Part[];
  /** For anything else: a JSON body. */
  json?: unknown;
}

interface Call {
  url: URL;
  headers: Headers;
  /** Set once the SDK cancelled this response's body. */
  cancelled: boolean;
  /** The request body, when one was sent. */
  body: string | undefined;
}

function event(id: string, type = "customer.created", extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    object: "event",
    type,
    created: 1_700_000_000,
    livemode: false,
    data: { id: `cus_${id}`, object: "customer" },
    previous_attributes: null,
    ...extra,
  });
}

function frame(id: string, type?: string): string {
  return `id: ${id}\nevent: message\ndata: ${event(id, type)}\n\n`;
}

function fakeApi(staged: Staged[]): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...staged];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call: Call = {
      url: new URL(typeof input === "string" ? input : input.toString()),
      headers: new Headers(init?.headers),
      cancelled: false,
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    const next = queue.shift();
    if (!next) throw new Error(`no staged response for ${call.url.pathname}${call.url.search}`);
    const status = next.status ?? 200;
    if (next.parts === undefined) {
      return new Response(JSON.stringify(next.json ?? {}), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    const parts = [...next.parts];
    const encoder = new TextEncoder();
    let release: (() => void) | undefined;
    let ctl: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          ctl = controller;
        },
        pull(controller) {
          const part = parts.shift();
          if (part === undefined) {
            controller.close();
            return;
          }
          if (typeof part === "number") {
            // A pause, then the next part: no bytes at all in between.
            return new Promise<void>((resolve) => setTimeout(resolve, part)).then(() => {
              const after = parts.shift();
              if (typeof after === "string") controller.enqueue(encoder.encode(after));
              else controller.close();
            });
          }
          if (part === HANG) {
            return new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          controller.enqueue(encoder.encode(part));
        },
        cancel() {
          call.cancelled = true;
          release?.();
        },
      },
      { highWaterMark: 0 },
    );
    // As fetch does: an abort errors the body with the signal's reason.
    init?.signal?.addEventListener("abort", () => {
      ctl?.error(init.signal?.reason);
      release?.();
    });
    return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
  };
  return { fetchImpl, calls };
}

/** Events with the test seam opened up. */
class TunedEvents extends Events {
  run(params: EventsStreamParams, options: RequestOptions | undefined, tuning: StreamTuning) {
    return this.streamWith(params, options, tuning);
  }
}

function harness(staged: Staged[], logger?: BillKitLogger, maxRetries = 0) {
  const { fetchImpl, calls } = fakeApi(staged);
  const transport = new Transport({
    apiKey: "bk_test_x",
    baseUrl: BASE,
    fetch: fetchImpl,
    retryPolicy: NO_WAIT,
    maxRetries,
    logger,
  });
  return { events: new TunedEvents(transport), calls };
}

async function take<T>(it: AsyncGenerator<T>, n: number): Promise<T[]> {
  const out: T[] = [];
  for await (const item of it) {
    out.push(item);
    if (out.length === n) break;
  }
  return out;
}

const noEvents: Staged = { json: { object: "list", data: [], has_more: false } };
const newest = (id: string): Staged => ({ json: { object: "list", data: [{ id }], has_more: true } });

describe("SseParser", () => {
  it("parses LF, CRLF and CR line endings, across any chunking", () => {
    const text = "id: 1\nevent: message\ndata: a\n\nid: 2\r\ndata: b\r\n\r\nid: 3\rdata: c\r\r: tail\n";
    const whole = new SseParser().feed(text);
    expect(whole.map((f) => [f.id, f.data])).toEqual([
      ["1", "a"],
      ["2", "b"],
      ["3", "c"],
    ]);
    // One character at a time, so every CR lands at a chunk boundary once.
    const parser = new SseParser();
    const split = [...text].flatMap((ch) => parser.feed(ch));
    expect(split).toEqual(whole);
  });

  it("joins data lines, drops comments and empty frames, and defaults the event name", () => {
    const frames = new SseParser().feed(
      ": keep-alive\n\ndata: one\ndata:two\ndata\n\nevent: timeout\n\nevent: timeout\ndata: {}\n\n",
    );
    expect(frames).toEqual([
      { event: "message", data: "one\ntwo\n", id: undefined },
      { event: "timeout", data: "{}", id: undefined },
    ]);
  });

  it("keeps an id to its own frame", () => {
    const frames = new SseParser().feed("id: evt_1\ndata: x\n\ndata: y\n\n");
    expect(frames.map((f) => f.id)).toEqual(["evt_1", undefined]);
  });
});

describe("events.stream", () => {
  it("seeds a cursor from the newest event, then streams typed events", async () => {
    const { events, calls } = harness([
      newest("evt_seed"),
      { parts: [frame("evt_1"), frame("evt_2", "invoice.paid")] },
    ]);
    const got = await take(events.run({ type: ["customer.created", "invoice.paid"] }, undefined, FAST), 2);
    expect(got.map((e) => [e.id, e.type])).toEqual([
      ["evt_1", "customer.created"],
      ["evt_2", "invoice.paid"],
    ]);
    expect(got[0]!.previous_attributes).toBeNull();
    expect(calls[0]!.url.pathname).toBe("/v1/events");
    expect(calls[0]!.url.searchParams.get("limit")).toBe("1");
    const stream = calls[1]!;
    expect(stream.url.pathname).toBe("/v1/events/stream");
    expect(stream.url.searchParams.get("starting_after")).toBe("evt_seed");
    expect(stream.url.searchParams.get("type")).toBe("customer.created,invoice.paid");
    expect(stream.headers.get("accept")).toBe("text/event-stream");
    expect(stream.headers.get("accept-encoding")).toBe("identity");
  });

  it("sends no cursor when the account has no events yet", async () => {
    const { events, calls } = harness([noEvents, { parts: [frame("evt_1")] }]);
    await take(events.run({}, undefined, FAST), 1);
    expect(calls[1]!.url.searchParams.has("starting_after")).toBe(false);
  });

  it("does not seed over a caller's starting_after", async () => {
    const { events, calls } = harness([{ parts: [frame("evt_9")] }]);
    await take(events.run({ starting_after: "evt_mine" }, undefined, FAST), 1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url.searchParams.get("starting_after")).toBe("evt_mine");
  });

  it("forwards a parameter it does not know, as every other call does", async () => {
    const { events, calls } = harness([
      { parts: [frame("evt_1")] },
    ]);
    const params = { starting_after: "evt_0", future_filter: "x" } as EventsStreamParams;
    await take(events.run(params, undefined, FAST), 1);
    expect(calls[0]!.url.searchParams.get("future_filter")).toBe("x");
  });

  it("reconnects after the body ends and resumes after the last event it yielded", async () => {
    const { events, calls } = harness([
      newest("evt_seed"),
      { parts: [frame("evt_1"), frame("evt_2")] },
      { parts: [frame("evt_3")] },
    ]);
    const got = await take(events.run({ type: ["customer.created"] }, undefined, FAST), 3);
    expect(got.map((e) => e.id)).toEqual(["evt_1", "evt_2", "evt_3"]);
    expect(calls[2]!.url.searchParams.get("starting_after")).toBe("evt_2");
    // The filter survives the reconnect.
    expect(calls[2]!.url.searchParams.get("type")).toBe("customer.created");
  });

  it("skips an event a resume sends again", async () => {
    const { events, calls } = harness([
      { parts: [frame("evt_1"), frame("evt_2")] },
      { parts: [frame("evt_2"), frame("evt_3")] },
    ]);
    const got = await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 3);
    expect(got.map((e) => e.id)).toEqual(["evt_1", "evt_2", "evt_3"]);
    expect(calls).toHaveLength(2);
  });

  it("reconnects on the server's timeout frame", async () => {
    const { events, calls } = harness([
      { parts: [frame("evt_1"), 'event: timeout\ndata: {"message":"Stream time limit reached."}\n\n'] },
      { parts: [frame("evt_2")] },
    ]);
    const got = await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 2);
    expect(got.map((e) => e.id)).toEqual(["evt_1", "evt_2"]);
    expect(calls[0]!.cancelled).toBe(true);
    expect(calls[1]!.url.searchParams.get("starting_after")).toBe("evt_1");
  });

  it("reconnects at once, without a warning, after the hourly close of a lasting connection", async () => {
    const warns: string[] = [];
    const logger: BillKitLogger = { debug: () => undefined, warn: (m) => warns.push(m) };
    const { events } = harness(
      [{ parts: [frame("evt_1"), "event: timeout\ndata: {}\n\n"] }, { parts: [frame("evt_2")] }],
      logger,
    );
    // stableMs 0: every connection counts as having lasted.
    const got = await take(events.run({ starting_after: "evt_0" }, undefined, { ...FAST, stableMs: 0 }), 2);
    expect(got.map((e) => e.id)).toEqual(["evt_1", "evt_2"]);
    expect(warns).toEqual([]);
  });

  it("backs off a timeout frame that comes soon after connecting", async () => {
    const warns: Array<LogContext | undefined> = [];
    const logger: BillKitLogger = { debug: () => undefined, warn: (_m, c) => warns.push(c) };
    const { events } = harness(
      [{ parts: [frame("evt_1"), "event: timeout\ndata: {}\n\n"] }, { parts: [frame("evt_2")] }],
      logger,
    );
    await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 2);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ reason: "server timeout" });
  });

  it("raises the server's unauthorized frame and never reconnects into it", async () => {
    const { events, calls } = harness([
      {
        parts: [
          frame("evt_1"),
          'event: unauthorized\ndata: {"message":"This credential is no longer valid. The stream has ended."}\n\n',
        ],
      },
      { parts: [frame("evt_2")] },
    ]);
    const seen: string[] = [];
    const run = async () => {
      for await (const e of events.run({ starting_after: "evt_0" }, undefined, FAST)) seen.push(e.id);
    };
    const err = await run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    expect((err as AuthenticationError).message).toContain("This credential is no longer valid");
    expect((err as AuthenticationError).statusCode).toBe(401);
    expect(seen).toEqual(["evt_1"]);
    expect(calls).toHaveLength(1);
  });

  it("raises a refusal before the first connection instead of retrying it", async () => {
    const { events, calls } = harness([
      {
        status: 400,
        json: {
          error: {
            type: "invalid_request_error",
            code: "parameter_invalid",
            param: "type",
            message: "Unknown event type.",
          },
        },
      },
    ]);
    const err = await take(events.run({ type: ["nope"], starting_after: "evt_0" }, undefined, FAST), 1).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(InvalidRequestError);
    expect((err as InvalidRequestError).param).toBe("type");
    expect(calls).toHaveLength(1);
  });

  it("raises a 5xx before the first connection, once the retry budget is spent", async () => {
    const { events } = harness([{ status: 503, json: {} }]);
    await expect(take(events.run({ starting_after: "evt_0" }, undefined, FAST), 1)).rejects.toBeInstanceOf(
      ServerError,
    );
  });

  it("reconnects through a 5xx once the stream has been up", async () => {
    const { events, calls } = harness([
      { parts: [frame("evt_1")] },
      { status: 503, json: {} },
      { status: 502, json: {} },
      { parts: [frame("evt_2")] },
    ]);
    const got = await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 2);
    expect(got.map((e) => e.id)).toEqual(["evt_1", "evt_2"]);
    expect(calls.map((c) => c.url.searchParams.get("starting_after"))).toEqual([
      "evt_0",
      "evt_1",
      "evt_1",
      "evt_1",
    ]);
  });

  it("raises a 4xx on reconnect: a stale cursor is never silently dropped", async () => {
    const { events, calls } = harness([
      { parts: [frame("evt_1")] },
      {
        status: 400,
        json: {
          error: {
            type: "invalid_request_error",
            code: "parameter_invalid",
            param: "starting_after",
            message: "No such event for cursor.",
          },
        },
      },
    ]);
    const seen: string[] = [];
    const err = await (async () => {
      for await (const e of events.run({ starting_after: "evt_0" }, undefined, FAST)) seen.push(e.id);
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvalidRequestError);
    expect((err as InvalidRequestError).param).toBe("starting_after");
    expect(seen).toEqual(["evt_1"]);
    expect(calls).toHaveLength(2);
  });

  it("drops a stalled connection and resumes", async () => {
    const { events, calls } = harness([
      { parts: [frame("evt_1"), HANG] },
      { parts: [frame("evt_2")] },
    ]);
    const got = await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 2);
    expect(got.map((e) => e.id)).toEqual(["evt_1", "evt_2"]);
    expect(calls[0]!.cancelled).toBe(true);
    expect(calls[1]!.url.searchParams.get("starting_after")).toBe("evt_1");
  });

  it("keep-alive comments keep a quiet stream alive", async () => {
    // Each comment arrives inside the stall window; together they span
    // several windows, so only the comments explain the stream surviving.
    const { events, calls } = harness([
      { parts: [40, ": keep-alive\n\n", 40, ": keep-alive\n\n", 40, frame("evt_1")] },
    ]);
    const got = await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 1);
    expect(got[0]!.id).toBe("evt_1");
    expect(calls).toHaveLength(1);
  });

  it("does not count the caller's own time as a stall", async () => {
    const { events, calls } = harness([{ parts: [frame("evt_1"), frame("evt_2")] }]);
    const got: string[] = [];
    for await (const e of events.run({ starting_after: "evt_0" }, undefined, FAST)) {
      got.push(e.id);
      if (got.length === 2) break;
      // Three stall windows spent in the loop body.
      await new Promise((r) => setTimeout(r, FAST.stallMs * 3));
    }
    expect(got).toEqual(["evt_1", "evt_2"]);
    expect(calls).toHaveLength(1);
  });

  it("closes the connection when the caller leaves the loop", async () => {
    const { events, calls } = harness([{ parts: [frame("evt_1"), HANG] }]);
    await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 1);
    expect(calls[0]!.cancelled).toBe(true);
  });

  it("stops with the signal's reason when the caller aborts", async () => {
    const { events } = harness([{ parts: [frame("evt_1"), HANG] }]);
    const controller = new AbortController();
    const err = await (async () => {
      for await (const _ of events.run({ starting_after: "evt_0" }, { signal: controller.signal }, {
        ...FAST,
        stallMs: 60_000,
      })) {
        controller.abort(new Error("shutting down"));
      }
    })().catch((e: unknown) => e);
    expect((err as Error).message).toBe("shutting down");
  });

  it("raises a message frame whose data is not a JSON object", async () => {
    const { events } = harness([{ parts: ["id: evt_bad\ndata: not json\n\n"] }]);
    const err = await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 1).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).message).toContain("evt_bad");
  });

  it("ignores an event name it does not know", async () => {
    const { events } = harness([{ parts: ['event: something_new\ndata: {"x":1}\n\n', frame("evt_1")] }]);
    const got = await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 1);
    expect(got[0]!.id).toBe("evt_1");
  });

  it("is reachable as client.events.stream()", async () => {
    const { fetchImpl, calls } = fakeApi([newest("evt_seed"), { parts: [frame("evt_1")] }]);
    const client = new BillKit({ apiKey: "bk_test_x", baseUrl: BASE, fetch: fetchImpl });
    const got = await take(client.events.stream(), 1);
    expect(got[0]!.id).toBe("evt_1");
    expect(calls[1]!.url.pathname).toBe("/v1/events/stream");
  });
});

describe("events.stream review fixes", () => {
  it("raises a 2xx that is not an event stream before the first connection", async () => {
    const { events, calls } = harness([{ json: { hello: "portal" } }]);
    const err = await take(events.run({ starting_after: "evt_0" }, undefined, FAST), 1).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).statusCode).toBe(200);
    expect((err as APIError).message).toContain("text/event-stream");
    expect(calls).toHaveLength(1);
  });

  it("raises a 2xx that is not an event stream after the stream has been up, too", async () => {
    const { events, calls } = harness([{ parts: [frame("evt_1")] }, { json: { hello: "portal" } }]);
    const seen: string[] = [];
    const err = await (async () => {
      for await (const e of events.run({ starting_after: "evt_0" }, undefined, FAST)) seen.push(e.id);
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(APIError);
    expect(seen).toEqual(["evt_1"]);
    expect(calls).toHaveLength(2);
  });

  it("hands over nothing more once the caller aborts, even what is already buffered", async () => {
    const { events } = harness([{ parts: [frame("evt_1") + frame("evt_2") + frame("evt_3"), HANG] }]);
    const controller = new AbortController();
    const got: string[] = [];
    const err = await (async () => {
      for await (const e of events.run({ starting_after: "evt_0" }, { signal: controller.signal }, FAST)) {
        got.push(e.id);
        controller.abort(new Error("stop"));
      }
    })().catch((e: unknown) => e);
    expect(got).toEqual(["evt_1"]);
    expect((err as Error).message).toBe("stop");
  });

  it("logs a failure's class, never its message, which can quote the URL", async () => {
    const warns: Array<LogContext | undefined> = [];
    const logger: BillKitLogger = { debug: () => undefined, warn: (_m, c) => warns.push(c) };
    let n = 0;
    const base = fakeApi([{ parts: [frame("evt_1")] }, { parts: [frame("evt_2")] }]).fetchImpl;
    const fetchImpl: typeof fetch = async (input, init) => {
      n++;
      if (n === 2) {
        throw new Error(`request to ${String(input)} failed, reason: connect ECONNREFUSED`);
      }
      return base(input, init);
    };
    const transport = new Transport({
      apiKey: "bk_test_x",
      baseUrl: BASE,
      fetch: fetchImpl,
      retryPolicy: NO_WAIT,
      maxRetries: 0,
      logger,
    });
    const got = await take(
      new TunedEvents(transport).run({ starting_after: "evt_secret" }, undefined, FAST),
      2,
    );
    expect(got.map((e) => e.id)).toEqual(["evt_1", "evt_2"]);
    const logged = JSON.stringify(warns);
    expect(logged).not.toContain("?");
    expect(logged).not.toContain("starting_after");
    expect(logged).toContain("APIConnectionError");
  });
});

describe("params pass through on the hand-built bodies", () => {
  const cases: Array<[string, (c: BillKit, p: Record<string, unknown>) => Promise<unknown>, Record<string, unknown>]> = [
    ["subscriptions.update", (c, p) => c.subscriptions.update("sub_1", p as never), { target_price_id: "price_2" }],
    ["subscriptions.previewUpdate", (c, p) => c.subscriptions.previewUpdate("sub_1", p as never), { target_price_id: "price_2" }],
    ["subscriptions.reauthorizePaymentMethod", (c, p) => c.subscriptions.reauthorizePaymentMethod("sub_1", p as never), { return_url: "https://a.example" }],
    ["customers.purge", (c, p) => c.customers.purge("cus_1", p as never), { confirmed: true }],
  ];

  for (const [name, call, params] of cases) {
    it(`${name} refuses an idempotencyKey in its parameters, as the upgrade guide says`, async () => {
      const { fetchImpl, calls } = fakeApi([{ json: {} }]);
      const client = new BillKit({ apiKey: "bk_test_x", baseUrl: BASE, fetch: fetchImpl });
      await expect(call(client, { ...params, idempotencyKey: "mine-1" })).rejects.toBeInstanceOf(TypeError);
      expect(calls).toHaveLength(0);
    });

    it(`${name} sends a field this SDK does not know yet`, async () => {
      const { fetchImpl, calls } = fakeApi([{ json: {} }]);
      const client = new BillKit({ apiKey: "bk_test_x", baseUrl: BASE, fetch: fetchImpl });
      await call(client, { ...params, future_field: "x" });
      expect(JSON.parse(calls[0]!.body!)).toEqual({ ...params, future_field: "x" });
    });
  }
});

describe("events.stream logging", () => {
  it("warns once per reconnect with a query-free URL and never logs an event", async () => {
    const lines: Array<{ level: string; message: string; context: LogContext | undefined }> = [];
    const logger: BillKitLogger = {
      debug: (message, context) => lines.push({ level: "debug", message, context }),
      warn: (message, context) => lines.push({ level: "warn", message, context }),
    };
    const { events } = harness(
      [{ parts: [frame("evt_1")] }, { parts: [frame("evt_2")] }],
      logger,
    );
    await take(events.run({ type: ["customer.created"], starting_after: "evt_secret_cursor" }, undefined, FAST), 2);
    const warns = lines.filter((l) => l.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]!.message).toBe("BillKit event stream reconnecting");
    expect(warns[0]!.context).toMatchObject({ url: `${BASE}/v1/events/stream`, reason: "end of stream" });
    const everything = JSON.stringify(lines);
    expect(everything).not.toContain("?");
    expect(everything).not.toContain("cus_evt_1");
    expect(everything).not.toContain("evt_secret_cursor");
  });
});

describe("ping", () => {
  it("GETs /v1/ping and returns the typed answer", async () => {
    const { fetchImpl, calls } = fakeApi([
      { json: { object: "ping", tenant_id: "7b0f7c4e-0000-4000-8000-000000000000", mode: "test" } },
    ]);
    const client = new BillKit({ apiKey: "bk_test_x", baseUrl: BASE, fetch: fetchImpl });
    const pong = await client.ping();
    expect(pong).toEqual({ object: "ping", tenant_id: "7b0f7c4e-0000-4000-8000-000000000000", mode: "test" });
    expect(calls[0]!.url.pathname).toBe("/v1/ping");
    expect(calls[0]!.url.search).toBe("");
  });

  it("takes the request options and refuses a parameter", async () => {
    const { fetchImpl, calls } = fakeApi([{ json: { object: "ping", tenant_id: "t", mode: "live" } }]);
    const client = new BillKit({ apiKey: "bk_live_x", baseUrl: BASE, fetch: fetchImpl });
    await client.ping({}, { headers: { "X-Trace": "1" } });
    expect(calls[0]!.headers.get("x-trace")).toBe("1");
    await expect(client.ping({ verbose: "1" } as never)).rejects.toBeInstanceOf(TypeError);
  });
});
