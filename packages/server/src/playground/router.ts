import { type Context, Hono } from "hono";
import { z } from "zod";
import { ApiError } from "../errors.ts";
import {
  PLAYGROUND_RECORDS_PER_PART,
  PLAYGROUND_WORDS,
  type PlaygroundLimit,
  type PlaygroundPartResult,
  type PlaygroundRefusal,
  type PlaygroundService,
} from "./service.ts";

/**
 * The public playground's two routes, to be mounted at `/api/playground` in the site's Worker, on
 * the site's own origin, so they carry no CORS header:
 *  - `POST /runs` opens a run and answers its id and room;
 *  - `POST /runs/<id>/parts` answers one part of the run: one question and 1 to 10 records.
 * Each is parse, one service call, map. No login: so, in this order, before the service hears it,
 *  1. a write another site's page could send is refused by its headers alone (`Content-Type` other
 *     than JSON, or `Sec-Fetch-Site` naming another site), so no page elsewhere spends a visitor's
 *     runs or the day's total from the visitor's browser;
 *  2. the body is read as bytes, at most `PLAYGROUND_BODY_MAX_BYTES`: a declared length past it is
 *     refused unread, and a body that grows past it as the byte that passes it arrives, its stream
 *     cancelled; nothing of it is parsed until it is whole and within the cap;
 *  3. it is parsed as JSON and checked with zod, and refused in fixed words, never what it held.
 * The visitor's address is the caller's (`addressOf`): this file reads no header for it.
 *
 * Nothing of a request reaches a log line: no body, no address, no header, no answer. The log hears
 * one fixed line, with an error's class name, when a request fails on our side. Web APIs only
 * (streams, `TextDecoder`): it runs on Cloudflare's runtime.
 */

/** A2: a part's body at most 150 KB (150 KiB); the same cap holds on `POST /runs`. */
export const PLAYGROUND_BODY_MAX_BYTES = 150 * 1024;

export type PlaygroundRouterDeps = {
  readonly service: PlaygroundService;
  /**
   * The address the request came from, or undefined when there is none (the site reads
   * `CF-Connecting-IP`, which Cloudflare sets and a visitor cannot). The service hashes it at once.
   */
  readonly addressOf: (request: Request) => string | undefined;
  /** Hears fixed words and an error's class name only. */
  readonly log: (line: string) => void;
};

/** A record as the page sends it: a pasted line, or a CSV row of named text fields. */
const record = z.union([z.string(), z.record(z.string(), z.string())]);

/** One part: the run's question (checked by the service with core's schema) and its records. */
const partBody = z.strictObject({
  question: z.unknown(),
  records: z.array(record).min(1).max(PLAYGROUND_RECORDS_PER_PART),
});

const HOW_TO_SEND =
  'Send JSON: {"question": {"type": "noul", "instructions": "<your question>"}, "records": ["<a line of text>", {"<column>": "<text>"}]}.';

const NEW_RUN = "Open a new run and send the part to it.";
const AFTER_MIDNIGHT = "Come back after midnight UTC.";

function bodyTooLarge(): ApiError {
  return new ApiError(
    413,
    "body_too_large",
    "The request is larger than the 150 KB the playground takes.",
    "Send fewer or shorter records in each part.",
  );
}

function invalidBody(): ApiError {
  return new ApiError(
    400,
    "invalid_body",
    "The request is not a part the playground reads.",
    HOW_TO_SEND,
  );
}

const JSON_TYPE = /^application\/json\s*(;|$)/i;

/**
 * Rule 1: only the playground's own page, or a program, may write. A page on another site can send
 * a form or `text/plain` body without the preflight this router never approves, so the body must be
 * declared JSON; and when the browser says where the request came from, it must be this origin
 * (`same-origin`) or the visitor's own address bar (`none`).
 */
function ownPageOnly(request: Request): ApiError | undefined {
  if (!JSON_TYPE.test(request.headers.get("content-type") ?? "")) {
    return new ApiError(
      415,
      "json_only",
      "The playground takes a JSON body sent as application/json.",
      "Send the header Content-Type: application/json, with {} when there is nothing to send.",
    );
  }
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin" && site !== "none") {
    return new ApiError(
      403,
      "other_site",
      "The playground answers its own page only.",
      "Use the playground on its own page.",
    );
  }
  return undefined;
}

/**
 * Rule 2: the body as bytes, at most `PLAYGROUND_BODY_MAX_BYTES`. A declared length past the cap is
 * refused before a byte is read; with no length declared, or a length that understates the body,
 * the stream is read chunk by chunk and cancelled at the chunk that passes the cap: that chunk is
 * never kept, what was kept before it is dropped with the refusal, and nothing of it is parsed.
 */
async function bodyOf(request: Request): Promise<Uint8Array | ApiError> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > PLAYGROUND_BODY_MAX_BYTES) {
    return bodyTooLarge();
  }
  const stream = request.body;
  if (stream === null) {
    return new Uint8Array(0);
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > PLAYGROUND_BODY_MAX_BYTES) {
        return bodyTooLarge();
      }
      chunks.push(value);
    }
  } catch {
    return new ApiError(
      400,
      "unreadable_body",
      "The request's body could not be read to its end.",
      "Send the request again.",
    );
  } finally {
    // Ends the upload on every path: a refused body is never read further.
    reader.cancel().catch(() => undefined);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

/** Rule 3: the bytes as JSON, or undefined when they are not UTF-8 JSON. */
function jsonOf(bytes: Uint8Array): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    return undefined;
  }
}

/** A part's body that failed its schema, in the service's words where they fit, never the visitor's. */
function partRefusal(error: z.ZodError): ApiError {
  const [issue] = error.issues;
  if (issue?.path[0] === "records") {
    return issue.path.length === 1 && (issue.code === "too_small" || issue.code === "too_big")
      ? refusalError({ kind: "refused", reason: "part-size", message: PLAYGROUND_WORDS.partSize })
      : issue.path.length > 1
        ? refusalError({ kind: "refused", reason: "records", message: PLAYGROUND_WORDS.records })
        : invalidBody();
  }
  return invalidBody();
}

/** A limit met: 429 in the service's own words, and alone among the refusals, `retry-after`. */
function limitError(limit: PlaygroundLimit): ApiError {
  return new ApiError(
    429,
    limit.limit === "runs" ? "runs_used" : "day_spent",
    limit.message,
    AFTER_MIDNIGHT,
    { "retry-after": String(limit.retryAfterSeconds) },
  );
}

/** Every other refusal of the service, in its own words; none of them waits for a time. */
function refusalError(refusal: PlaygroundRefusal): ApiError {
  const { message } = refusal;
  switch (refusal.reason) {
    case "address":
      return new ApiError(400, "no_address", message, "Use the playground at its public address.");
    case "part-size":
      return new ApiError(400, "part_size", message, "Split the records into parts of 1 to 10.");
    case "records":
      return new ApiError(
        400,
        "invalid_records",
        message,
        "Send each record as a line of text, or as a row of named text fields.",
      );
    case "question":
      return new ApiError(
        400,
        "invalid_question",
        message,
        "Correct the question and send the part again.",
      );
    case "run-full":
      return new ApiError(409, "run_full", message, "Send fewer records, or open a new run.");
    case "second-question":
      return new ApiError(
        409,
        "second_question",
        message,
        "Send this run's parts with its first question, or open a new run.",
      );
    case "run-expired":
      return new ApiError(410, "run_expired", message, NEW_RUN);
    case "run-unknown":
      return new ApiError(404, "run_unknown", message, NEW_RUN);
  }
}

function partError(result: Exclude<PlaygroundPartResult, { kind: "answered" }>): ApiError {
  switch (result.kind) {
    case "limit":
      return limitError(result);
    case "refused":
      return refusalError(result);
    case "failed":
      // A failed model call, or an answer that named another model: an error, never an answer.
      return new ApiError(502, "model_failed", result.message, "Send the part again in a moment.");
  }
}

function errorResponse(c: Context, error: ApiError): Response {
  return c.json(error.toBody(), error.status, { ...error.headers });
}

/** An error's class name when it is a plain identifier; its message never reaches the log. */
function nameOf(error: unknown): string {
  return error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error.name)
    ? error.name
    : "an unnamed error";
}

/** The two routes, and a JSON 404 for every other method and path under them. */
export function playgroundRouter(deps: PlaygroundRouterDeps): Hono {
  const { service, addressOf, log } = deps;
  const router = new Hono();

  router.post("/runs", async (c) => {
    const request = c.req.raw;
    const refused = ownPageOnly(request);
    if (refused !== undefined) {
      return errorResponse(c, refused);
    }
    // The run takes no field: its body is read only to hold it to the cap, then dropped unparsed.
    const body = await bodyOf(request);
    if (body instanceof ApiError) {
      return errorResponse(c, body);
    }
    const result = await service.openRun(addressOf(request) ?? "");
    switch (result.kind) {
      case "opened":
        return c.json({ id: result.runId, room: result.room }, 201);
      case "limit":
        return errorResponse(c, limitError(result));
      case "refused":
        return errorResponse(c, refusalError(result));
    }
  });

  router.post("/runs/:id/parts", async (c) => {
    const request = c.req.raw;
    const refused = ownPageOnly(request);
    if (refused !== undefined) {
      return errorResponse(c, refused);
    }
    const body = await bodyOf(request);
    if (body instanceof ApiError) {
      return errorResponse(c, body);
    }
    const json = jsonOf(body);
    if (json === undefined) {
      return errorResponse(c, invalidBody());
    }
    const part = partBody.safeParse(json.value);
    if (!part.success) {
      return errorResponse(c, partRefusal(part.error));
    }
    const result = await service.answerPart({
      address: addressOf(request) ?? "",
      runId: c.req.param("id"),
      question: part.data.question,
      records: part.data.records,
    });
    if (result.kind === "answered") {
      return c.json({ rows: result.rows });
    }
    return errorResponse(c, partError(result));
  });

  // Mounted with `app.route`, a router's own `notFound` is not used, so every other method and path
  // under the mount is answered here, in the one shape.
  router.all("*", (c) =>
    errorResponse(
      c,
      new ApiError(
        404,
        "not_found",
        "The playground has no such endpoint.",
        "Open a run with POST /runs, then send its parts to POST /runs/<id>/parts.",
      ),
    ),
  );

  router.onError((error, c) => {
    // Never the error's message: a store's or a provider's text can carry what the visitor sent.
    log(`playground: a request failed (${nameOf(error)})`);
    return errorResponse(
      c,
      new ApiError(
        500,
        "internal_error",
        "Something went wrong on our side.",
        "Try again in a moment.",
      ),
    );
  });

  return router;
}
