export const TOPIC_LABELS = {
  delivery: "Доставка",
  pricing: "Цена",
  other: "Другое",
};

export const MESSAGES = {
  loading: "Разбираем заявку…",
  empty: "Введите текст заявки.",
  ready: "Проверьте тему и черновик перед отправкой клиенту.",
  manual: "Автоматически разобрать заявку не удалось. Тема и черновик не определены, разберите заявку вручную.",
  unavailable: "Не получили ответ от сервиса. Тема и черновик не определены, разберите заявку вручную или повторите попытку.",
};

function isReady(httpStatus, body) {
  if (httpStatus !== 200 || body?.status !== "ready") return false;
  if (typeof body.topic !== "string" || !Object.hasOwn(TOPIC_LABELS, body.topic)) return false;
  return typeof body.draft === "string" && body.draft.trim() !== "";
}

export function describeResult(httpStatus, body) {
  if (isReady(httpStatus, body)) {
    return {
      state: "ready",
      message: MESSAGES.ready,
      topic: TOPIC_LABELS[body.topic],
      draft: body.draft,
    };
  }
  if (httpStatus === 400 && body?.status === "invalid_input") {
    return { state: "invalid", message: MESSAGES.empty, topic: null, draft: null };
  }
  if (httpStatus === 200 && body?.status === "manual_review") {
    return { state: "manual", message: MESSAGES.manual, topic: null, draft: null };
  }
  return { state: "manual", message: MESSAGES.unavailable, topic: null, draft: null };
}

export function describeLoading() {
  return { state: "loading", message: MESSAGES.loading, topic: null, draft: null };
}

export function describeEmptyInput() {
  return { state: "invalid", message: MESSAGES.empty, topic: null, draft: null };
}
