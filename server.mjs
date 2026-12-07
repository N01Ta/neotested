import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { classify } from "./mock-ai.mjs";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 3000;
const MAX_BODY_BYTES = 1024 * 1024;
export const AI_TIMEOUT_MS = 300;
const TOPICS = new Set(["delivery", "pricing", "other"]);
const INDEX_URL = new URL("./index.html", import.meta.url);

const INVALID_INPUT = { status: "invalid_input" };
const NOT_FOUND = { status: "not_found" };
const SERVER_ERROR = { status: "server_error" };
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

class InvalidInputError extends Error {}
class ClientAbortError extends Error {}

function sendJson(response, status, body) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

let indexHtml;
async function loadIndex() {
  indexHtml ??= await readFile(INDEX_URL, "utf8");
  return indexHtml;
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    const finish = (callback) => {
      if (settled) return;
      settled = true;
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("close", onClose);
      callback();
    };

    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        finish(() => reject(new InvalidInputError()));
        request.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(() => resolve(Buffer.concat(chunks).toString("utf8")));
    const onError = (error) => finish(() => reject(error));
    const onClose = () => {
      if (!request.complete) finish(() => reject(new ClientAbortError()));
    };

    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("close", onClose);
  });
}

async function classifyWithTimeout(text) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("AI provider timed out"));
    }, AI_TIMEOUT_MS);
  });

  const pending = (async () => classify(text, { signal: controller.signal }))();
  pending.catch(() => {});

  try {
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function parseModelOutput(raw) {
  if (typeof raw !== "string") return null;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const topic = parsed?.topic;
  const draft = parsed?.draft;
  if (!TOPICS.has(topic) || typeof draft !== "string" || draft.trim() === "") return null;

  return { topic, draft: draft.trim() };
}

async function handleTriage(request, response) {
  let body;
  try {
    body = await readBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof InvalidInputError) {
      sendJson(response, 400, INVALID_INPUT);
      return;
    }
    if (error instanceof ClientAbortError || request.aborted || response.destroyed) return;
    throw error;
  }

  let text;
  try {
    text = JSON.parse(body)?.text;
  } catch {
    sendJson(response, 400, INVALID_INPUT);
    return;
  }

  if (typeof text !== "string" || text.trim() === "") {
    sendJson(response, 400, INVALID_INPUT);
    return;
  }

  let raw;
  try {
    raw = await classifyWithTimeout(text);
  } catch {
    sendJson(response, 200, MANUAL_REVIEW);
    return;
  }

  const result = parseModelOutput(raw);
  if (!result) {
    sendJson(response, 200, MANUAL_REVIEW);
    return;
  }

  sendJson(response, 200, { status: "ready", topic: result.topic, draft: result.draft });
}

async function handleRequest(request, response) {
  const { pathname } = new URL(request.url, "http://localhost");

  if (request.method === "GET" && pathname === "/") {
    const html = await loadIndex();
    if (response.writableEnded || response.destroyed) return;
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
    return;
  }

  if (request.method === "POST" && pathname === "/api/triage") {
    await handleTriage(request, response);
    return;
  }

  sendJson(response, 404, NOT_FOUND);
}

export function createTriageServer() {
  return createServer((request, response) => {
    request.on("error", () => {});
    response.on("error", () => {});

    handleRequest(request, response).catch((error) => {
      console.error("Unhandled request error:", error);
      sendJson(response, 500, SERVER_ERROR);
    });
  });
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  const port = Number(process.env.PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid PORT: ${process.env.PORT}`);
    process.exit(1);
  }

  const server = createTriageServer();
  server.on("error", (error) => {
    console.error(`Failed to start server: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    const { port: actualPort } = server.address();
    console.log(`Listening on http://${HOST}:${actualPort}`);
  });
}
