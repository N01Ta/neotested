// Executable tests for POST /api/triage.
// Run with: node --test
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { AI_TIMEOUT_MS, createTriageServer } from "../server.mjs";

const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);

let server;
let baseUrl;

before(async () => {
  server = createTriageServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  if (!server) return;
  await new Promise((resolve) => {
    server.close(resolve);
    // fetch keeps connections alive; force them shut so close() resolves promptly
    server.closeAllConnections?.();
  });
});

async function readJson(response) {
  const raw = await response.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`Expected a JSON response, got: ${raw.slice(0, 200)}`);
  }
}

async function postRaw(path, rawBody, contentType = "application/json") {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: rawBody,
  });
  return { response, body: await readJson(response) };
}

async function postJson(path, value) {
  return postRaw(path, JSON.stringify(value));
}

function assertReady(body, expectedTopic) {
  assert.equal(body.status, "ready");
  assert.equal(body.topic, expectedTopic);
  assert.ok(ALLOWED_TOPICS.has(body.topic), `unexpected topic: ${body.topic}`);
  assert.equal(typeof body.draft, "string");
  assert.ok(body.draft.trim().length > 0, "draft must be a non-empty string");
}

function assertManualReview(body) {
  assert.equal(body.status, "manual_review");
  assert.equal(body.topic, null);
  assert.equal(body.draft, null);
}

test("текст про доставку -> 200, ready, topic delivery, непустой draft", async () => {
  const { response, body } = await postJson("/api/triage", {
    text: "Когда будет доставка заказа №42?",
  });

  assert.equal(response.status, 200);
  assertReady(body, "delivery");
});

test("текст про цены -> 200, ready, topic pricing", async () => {
  const { response, body } = await postJson("/api/triage", {
    text: "Какие цены на услуги в этом месяце?",
  });

  assert.equal(response.status, 200);
  assertReady(body, "pricing");
});

test("нейтральный текст -> 200, ready, topic other", async () => {
  const { response, body } = await postJson("/api/triage", {
    text: "Добрый день, нужна консультация по заявке.",
  });

  assert.equal(response.status, 200);
  assertReady(body, "other");
});

test("пустая строка -> 400 invalid_input", async () => {
  const { response, body } = await postJson("/api/triage", { text: "" });

  assert.equal(response.status, 400);
  assert.equal(body.status, "invalid_input");
});

test("строка только из пробелов -> 400 invalid_input", async () => {
  const { response, body } = await postJson("/api/triage", { text: "   \n\t  " });

  assert.equal(response.status, 400);
  assert.equal(body.status, "invalid_input");
});

test("отсутствующее поле text -> 400 invalid_input", async () => {
  const { response, body } = await postJson("/api/triage", {});

  assert.equal(response.status, 400);
  assert.equal(body.status, "invalid_input");
});

test("нестроковое поле text (123) -> 400 invalid_input", async () => {
  const { response, body } = await postJson("/api/triage", { text: 123 });

  assert.equal(response.status, 400);
  assert.equal(body.status, "invalid_input");
});

test("битый JSON -> 400 invalid_input", async () => {
  const { response, body } = await postRaw(
    "/api/triage",
    '{"text": "незакрытая строка',
    "application/json",
  );

  assert.equal(response.status, 400);
  assert.equal(body.status, "invalid_input");
});

test("[timeout] -> 200 manual_review, срабатывает лимит 300 мс", async () => {
  assert.equal(AI_TIMEOUT_MS, 300, "лимит ожидания модели должен быть 300 мс");

  const started = performance.now();
  const { response, body } = await postJson("/api/triage", {
    text: "[timeout] Клиент ждёт ответа",
  });
  const elapsed = performance.now() - started;

  assert.equal(response.status, 200);
  assertManualReview(body);
  assert.ok(
    elapsed >= 200 && elapsed < 700,
    `ожидали срабатывание лимита около 300 мс, получили ${Math.round(elapsed)} мс`,
  );
});

test("[error] -> 200 manual_review", async () => {
  const { response, body } = await postJson("/api/triage", {
    text: "[error] Проверка сбоя провайдера",
  });

  assert.equal(response.status, 200);
  assertManualReview(body);
});

test("[bad-json] -> 200 manual_review", async () => {
  const { response, body } = await postJson("/api/triage", {
    text: "[bad-json] Проверка не-JSON ответа модели",
  });

  assert.equal(response.status, 200);
  assertManualReview(body);
});

test("[bad-topic] -> 200 manual_review", async () => {
  const { response, body } = await postJson("/api/triage", {
    text: "[bad-topic] Проверка недопустимой темы",
  });

  assert.equal(response.status, 200);
  assertManualReview(body);
});

test("[empty-draft] -> 200 manual_review", async () => {
  const { response, body } = await postJson("/api/triage", {
    text: "[empty-draft] Проверка пустого черновика",
  });

  assert.equal(response.status, 200);
  assertManualReview(body);
});

test("неизвестный маршрут -> 404 not_found", async () => {
  const response = await fetch(`${baseUrl}/does-not-exist`);
  const body = await readJson(response);

  assert.equal(response.status, 404);
  assert.equal(body.status, "not_found");
});

test("GET / -> 200 HTML страницы", async () => {
  const response = await fetch(`${baseUrl}/`);
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  assert.match(html, /Входящие заявки/);
});

test("тело больше 1 МиБ -> 400 invalid_input", async () => {
  const { response, body } = await postJson("/api/triage", {
    text: "x".repeat(1024 * 1024 + 1),
  });

  assert.equal(response.status, 400);
  assert.equal(body.status, "invalid_input");
});
