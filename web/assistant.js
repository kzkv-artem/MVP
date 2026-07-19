/* Ассистент. Работает через локальный сервер serve.py — он держит ключ у себя.
   Если сервера нет (например, на GitHub Pages), модуль отключает себя,
   а интерфейс остаётся рабочим с шаблонными текстами. */

const AI = {
  available: false,
  model: null,

  async probe() {
    try {
      const r = await fetch("/api/status");
      if (!r.ok) return false;
      const s = await r.json();
      this.available = !!s.assistant;
      this.model = s.model;
      return this.available;
    } catch {
      return false;
    }
  },

  /** Один запрос к модели. Бросает Error с текстом для показа пользователю. */
  async ask(messages, system, maxTokens = 700) {
    const r = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages, system, max_tokens: maxTokens }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || "Ассистент не ответил");
    return data.text;
  },
};

const SYSTEM_PROMPT = `Ты — финансовый ассистент банка для молодых предпринимателей.
Отвечай по-русски, коротко и по делу, без канцелярита и без markdown-разметки.
Все числа берёшь только из переданных данных и не выдумываешь новых.
Если данных для ответа нет — так и говоришь и предлагаешь, что уточнить.
Ты не даёшь юридических и инвестиционных гарантий: статус мер поддержки
клиент должен подтвердить у организатора.`;

/** Собирает текущее состояние расчёта в компактный контекст для модели. */
function aiContext() {
  const r = forecast();
  const profile = currentProfile();
  const matched = PROGRAMS.map((p) => ({ p, v: checkEligibility(p, profile).verdict }))
    .filter((x) => x.v !== "no")
    .slice(0, 12)
    .map((x) => `- ${x.p.name} (${x.p.organizer}, ${TYPE_RU[x.p.type]}, до ${x.p.amount_max || "—"} ₽, ${
      x.v === "yes" ? "подходит" : "требует проверки статуса"})`);

  return `Клиент: ${ACCOUNT.client.full_name}, ${profile.age} лет, ${profile.entity}, отрасль ${profile.industry}${
    profile.student ? ", учащийся" : ""
  }.
Дата расчёта: ${ACCOUNT.as_of}. Горизонт прогноза: 21 день.
Остаток на счёте: ${Math.round(r.balance)} ₽.
Средний приход в день: ${Math.round(r.dailyIncome)} ₽.
Обязательные платежи в горизонте: ${Math.round(r.fixed)} ₽.
Регулярные платежи: ${ACCOUNT.recurring_patterns
    .map((p) => `${p.counterparty} ${Math.round(p.expected_amount)} ₽ каждые ${p.frequency_days} дн., ближайший ${p.next_expected_date}`)
    .join("; ")}.
Прогноз: ${
    r.gap
      ? `кассовый разрыв ${r.gap.date}, не хватит ${Math.abs(Math.round(r.gap.amount))} ₽`
      : "разрыв в горизонте не найден"
  }.
Вероятность разрыва по модели: ${Math.round(r.probability * 100)}%.
Доступные меры поддержки:
${matched.join("\n") || "- подходящих мер не найдено"}`;
}

function currentProfile() {
  return {
    age: Number($("p-age").value) || 0,
    entity: $("p-entity").value,
    industry: $("p-industry").value,
    student: $("p-student").checked,
    cofinancing: $("p-cofin").checked,
  };
}

// ---------------------------------------------------------------- чат

const chatLog = [];

function chatBubble(role, text, pending = false) {
  const cls = role === "user" ? "msg user" : "msg bot" + (pending ? " pending" : "");
  return `<div class="${cls}">${escapeHtml(text).replace(/\n/g, "<br>")}</div>`;
}

const escapeHtml = (s) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

function renderChat(pendingText) {
  $("chat-log").innerHTML =
    chatLog.map((m) => chatBubble(m.role, m.content)).join("") +
    (pendingText ? chatBubble("assistant", pendingText, true) : "");
  $("chat-log").scrollTop = $("chat-log").scrollHeight;
}

async function sendChat(text) {
  if (!text.trim()) return;
  chatLog.push({ role: "user", content: text.trim() });
  renderChat("думает…");
  $("chat-send").disabled = true;

  // Контекст пересобирается на каждый запрос: пользователь мог подвигать слайдеры.
  const messages = chatLog.map((m, i) =>
    i === chatLog.length - 1
      ? { role: m.role, content: `Данные по клиенту на сейчас:\n${aiContext()}\n\nВопрос: ${m.content}` }
      : m
  );

  try {
    const answer = await AI.ask(messages, SYSTEM_PROMPT);
    chatLog.push({ role: "assistant", content: answer });
  } catch (e) {
    chatLog.push({ role: "assistant", content: "Не получилось: " + e.message });
  }
  $("chat-send").disabled = false;
  renderChat();
}

const SUGGESTIONS = [
  "Что мне сделать в ближайшие две недели, чтобы не уйти в минус?",
  "Какая мера поддержки мне выгоднее всего и почему?",
  "Объясни, из чего складывается мой прогноз",
];

// ---------------------------------------------------------------- точечные действия

/** Объяснение по конкретной мере — аналог explain_eligibility из ноутбука. */
async function explainProgram(programId, box) {
  const p = PROGRAMS.find((x) => x.id === programId);
  const r = checkEligibility(p, currentProfile());
  box.innerHTML = '<p class="ai-out pending">Готовлю объяснение…</p>';

  const verdict =
    r.verdict === "yes" ? "подходит" : r.verdict === "check" ? "возможно подходит, но статус приёма нужно проверить" : "не подходит";
  const detail = [...r.blockers, ...r.warnings].join("; ") || "ограничений не найдено";

  try {
    const text = await AI.ask(
      [
        {
          role: "user",
          content: `${aiContext()}

Мера: ${p.name}, организатор ${p.organizer}, ${TYPE_RU[p.type]}, сумма до ${p.amount_max || "не указана"} ₽.
Условия: ${p.conditions.join("; ") || "не детализированы"}.
Стоп-факторы: ${p.stop_factors.join("; ") || "нет"}.
Наш вывод: ${verdict}. Основание: ${detail}.

Объясни предпринимателю в 3-4 предложениях, подходит ли ему эта мера и что делать дальше. Числа не меняй.`,
        },
      ],
      SYSTEM_PROMPT,
      400
    );
    box.innerHTML = `<p class="ai-out">${escapeHtml(text).replace(/\n/g, "<br>")}</p>`;
  } catch (e) {
    box.innerHTML = `<p class="ai-out err">${escapeHtml(e.message)}</p>`;
  }
}

/** Черновик заявки — аналог draft_application из ноутбука. */
async function draftApplication(programId, box) {
  const p = PROGRAMS.find((x) => x.id === programId);
  box.innerHTML = '<p class="ai-out pending">Пишу черновик…</p>';
  try {
    const text = await AI.ask(
      [
        {
          role: "user",
          content: `${aiContext()}

Мера: ${p.name} (${p.organizer}). Условия: ${p.conditions.join("; ") || "не детализированы"}.
Канал подачи: ${p.channel || "не указан"}.

Напиши черновик заявки от лица клиента: суть проекта на основе отрасли и данных счёта,
запрашиваемая сумма, на что пойдут деньги, почему клиент проходит по условиям.
До 200 слов, обычным текстом. Помечай квадратными скобками места,
которые клиент обязан заполнить сам, например [название проекта].`,
        },
      ],
      SYSTEM_PROMPT,
      700
    );
    box.innerHTML = `<p class="ai-out">${escapeHtml(text).replace(/\n/g, "<br>")}</p>
      <button class="ghost tiny" data-copy="${encodeURIComponent(text)}">Скопировать</button>`;
  } catch (e) {
    box.innerHTML = `<p class="ai-out err">${escapeHtml(e.message)}</p>`;
  }
}

/** Переписывает текст пуша — аналог generate_alert_message. */
async function rewriteAlert(btn) {
  const r = forecast();
  if (!r.gap) return;
  btn.disabled = true;
  btn.textContent = "Пишу…";
  try {
    const text = await AI.ask(
      [
        {
          role: "user",
          content: `${aiContext()}

Напиши короткое уведомление в мобильном приложении банка для клиента по имени ${
            ACCOUNT.client.full_name.split(" ")[0]
          }: предупреди о возможной нехватке денег, назови дату и сумму, предложи один конкретный следующий шаг.
Два-три предложения, без markdown, дружелюбно и без паники.`,
        },
      ],
      SYSTEM_PROMPT,
      300
    );
    document.querySelector("#alert-body .push").innerHTML = escapeHtml(text).replace(/\n/g, "<br>");
    btn.remove();
  } catch (e) {
    btn.disabled = false;
    btn.textContent = "Не вышло: " + e.message;
  }
}

// ---------------------------------------------------------------- подключение к интерфейсу

async function initAssistant() {
  const ok = await AI.probe();
  document.body.classList.toggle("ai-on", ok);

  $("ai-state").innerHTML = ok
    ? `Ассистент подключён, модель <code>${AI.model}</code>. Он видит текущий расчёт и список подходящих мер.`
    : `Ассистент выключен: сайт открыт без локального сервера или не задан ключ.
       Запустите <code>python serve.py</code>, положив ключ в файл <code>.env</code> — тексты станут живыми.
       Всё остальное работает и без него.`;

  if (!ok) return;

  $("chat-suggestions").innerHTML = SUGGESTIONS.map(
    (s) => `<button class="ghost tiny" data-ask="${encodeURIComponent(s)}">${s}</button>`
  ).join("");

  $("chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("chat-input");
    sendChat(input.value);
    input.value = "";
  });

  document.addEventListener("click", (e) => {
    const ask = e.target.closest("[data-ask]");
    if (ask) return sendChat(decodeURIComponent(ask.dataset.ask));

    const copy = e.target.closest("[data-copy]");
    if (copy) {
      navigator.clipboard.writeText(decodeURIComponent(copy.dataset.copy));
      copy.textContent = "Скопировано";
      return;
    }

    const explain = e.target.closest("[data-explain]");
    if (explain) {
      return explainProgram(explain.dataset.explain, explain.closest(".prog").querySelector(".ai-box"));
    }

    const draft = e.target.closest("[data-draft]");
    if (draft) {
      return draftApplication(draft.dataset.draft, draft.closest(".prog").querySelector(".ai-box"));
    }

    const rewrite = e.target.closest("#rewrite-alert");
    if (rewrite) return rewriteAlert(rewrite);
  });
}
