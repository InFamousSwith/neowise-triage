import { test } from "node:test";
import assert from "node:assert/strict";
import { createTriageServer } from "../server.mjs";
import { classify as mockClassify } from "../mock-ai.mjs";
import {
  describeResult,
  describeLoading,
  describeEmptyInput,
  MESSAGES,
} from "../triage-view.mjs";

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

async function withServer(options, run) {
  const server = createTriageServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function triage(base, payload) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  const reply = await fetch(`${base}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { status: reply.status, body: await reply.json() };
}

test("корректная заявка возвращает ready с темой и черновиком", async () => {
  await withServer({}, async (base) => {
    const cases = [
      ["Когда будет доставка?", "delivery"],
      ["Какая стоимость заказа?", "pricing"],
      ["Здравствуйте", "other"],
    ];
    for (const [text, topic] of cases) {
      const { status, body } = await triage(base, { text });
      assert.equal(status, 200);
      assert.deepEqual(body, {
        status: "ready",
        topic,
        draft: "Спасибо за обращение. Уточним детали заявки.",
      });
    }
  });
});

test("некорректный ввод даёт 400 и не вызывает модель", async () => {
  let calls = 0;
  const classify = async () => {
    calls += 1;
    return mockClassify("x");
  };
  await withServer({ classify }, async (base) => {
    const payloads = [
      { text: "" },
      { text: "   \n\t" },
      {},
      { text: 42 },
      { text: null },
      { text: ["доставка"] },
      [],
      null,
      "строка",
      "{broken json",
      "",
    ];
    for (const payload of payloads) {
      const { status, body } = await triage(base, payload);
      assert.equal(status, 400, JSON.stringify(payload));
      assert.deepEqual(body, { status: "invalid_input" });
    }
  });
  assert.equal(calls, 0);
});

test("слишком большое тело отклоняется как invalid_input", async () => {
  await withServer({}, async (base) => {
    const { status, body } = await triage(base, { text: "а".repeat(200_000) });
    assert.equal(status, 400);
    assert.deepEqual(body, { status: "invalid_input" });
  });
});

test("сбои имитатора дают manual_review без темы и черновика", async () => {
  await withServer({}, async (base) => {
    for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
      const { status, body } = await triage(base, { text: `Заявка про доставку ${marker}` });
      assert.equal(status, 200, marker);
      assert.deepEqual(body, MANUAL_REVIEW, marker);
    }
  });
});

test("таймаут имитатора обрывается за 300 мс, а не за 1200", async () => {
  await withServer({}, async (base) => {
    const started = performance.now();
    const { status, body } = await triage(base, { text: "Нужна доставка [timeout]" });
    const elapsed = performance.now() - started;
    assert.equal(status, 200);
    assert.deepEqual(body, MANUAL_REVIEW);
    assert.ok(elapsed >= 250, `ответ пришёл слишком рано: ${elapsed} мс`);
    assert.ok(elapsed < 900, `ответ пришёл слишком поздно: ${elapsed} мс`);
  });
});

test("модель, игнорирующая signal, всё равно ограничена таймаутом", async () => {
  let receivedSignal;
  const classify = (_text, { signal }) => {
    receivedSignal = signal;
    return new Promise(() => {});
  };
  await withServer({ classify, timeoutMs: 40 }, async (base) => {
    const { status, body } = await triage(base, { text: "Здравствуйте" });
    assert.equal(status, 200);
    assert.deepEqual(body, MANUAL_REVIEW);
  });
  assert.equal(receivedSignal.aborted, true);
});

test("неподходящие ответы модели дают manual_review", async () => {
  const outputs = [
    undefined,
    null,
    42,
    "",
    "null",
    "[]",
    "[1,2]",
    "{}",
    JSON.stringify({ topic: "delivery" }),
    JSON.stringify({ draft: "Текст" }),
    JSON.stringify({ topic: "delivery", draft: 5 }),
    JSON.stringify({ topic: "delivery", draft: null }),
    JSON.stringify({ topic: "delivery", draft: "   " }),
    JSON.stringify({ topic: "Delivery", draft: "Текст" }),
    JSON.stringify({ topic: ["delivery"], draft: "Текст" }),
    { topic: "delivery", draft: "Текст" },
  ];
  for (const output of outputs) {
    await withServer({ classify: async () => output }, async (base) => {
      const { status, body } = await triage(base, { text: "Здравствуйте" });
      assert.equal(status, 200, String(output));
      assert.deepEqual(body, MANUAL_REVIEW, String(output));
    });
  }
});

test("синхронное исключение модели тоже даёт manual_review", async () => {
  const classify = () => {
    throw new Error("sync failure");
  };
  await withServer({ classify }, async (base) => {
    const { status, body } = await triage(base, { text: "Здравствуйте" });
    assert.equal(status, 200);
    assert.deepEqual(body, MANUAL_REVIEW);
  });
});

test("после сбоя следующая корректная заявка снова обрабатывается", async () => {
  await withServer({}, async (base) => {
    const failed = await triage(base, { text: "доставка [error]" });
    assert.deepEqual(failed.body, MANUAL_REVIEW);
    const next = await triage(base, { text: "доставка" });
    assert.equal(next.body.status, "ready");
    assert.equal(next.body.topic, "delivery");
  });
});

test("маршруты: страница, модуль отображения и 404", async () => {
  await withServer({}, async (base) => {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);

    const script = await fetch(`${base}/triage-view.mjs`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type"), /javascript/);

    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { status: "not_found" });

    const wrongMethod = await fetch(`${base}/api/triage`);
    assert.equal(wrongMethod.status, 404);
  });
});

test("страница: успех показывает тему и черновик", () => {
  const view = describeResult(200, {
    status: "ready",
    topic: "delivery",
    draft: "Спасибо за обращение.",
  });
  assert.equal(view.state, "ready");
  assert.equal(view.topic, "Доставка");
  assert.equal(view.draft, "Спасибо за обращение.");
});

test("страница: manual_review очищает тему и черновик и показывает сообщение", () => {
  const view = describeResult(200, MANUAL_REVIEW);
  assert.equal(view.state, "manual");
  assert.equal(view.message, MESSAGES.manual);
  assert.equal(view.topic, null);
  assert.equal(view.draft, null);
});

test("страница: недоступный сервис и мусорный ответ ведут к ручному разбору", () => {
  const broken = [
    [0, null],
    [500, { status: "server_error" }],
    [200, null],
    [200, "ready"],
    [200, { status: "ready", topic: "refund", draft: "Текст" }],
    [200, { status: "ready", topic: "delivery", draft: "  " }],
    [200, { status: "ready", topic: "delivery" }],
    [200, { status: "ready", topic: "__proto__", draft: "Текст" }],
    [502, { status: "ready", topic: "delivery", draft: "Текст" }],
  ];
  for (const [httpStatus, body] of broken) {
    const view = describeResult(httpStatus, body);
    assert.equal(view.state, "manual", JSON.stringify([httpStatus, body]));
    assert.equal(view.message, MESSAGES.unavailable);
    assert.equal(view.topic, null);
    assert.equal(view.draft, null);
  }
});

test("страница: пустой ввод и загрузка не оставляют старого результата", () => {
  const invalid = describeResult(400, { status: "invalid_input" });
  assert.equal(invalid.state, "invalid");
  assert.equal(invalid.draft, null);

  for (const view of [describeEmptyInput(), describeLoading()]) {
    assert.equal(view.topic, null);
    assert.equal(view.draft, null);
    assert.ok(view.message.length > 0);
  }
});
