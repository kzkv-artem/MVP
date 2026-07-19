/* Второй пилот для малого бизнеса — MVP.
   Весь расчёт идёт в браузере: данные и коэффициенты модели лежат в data/*.json. */

const HORIZON = 21;
const ALERT_MIN_CONFIDENCE = 0.4;
const ALERT_MIN_AMOUNT = 1000;
const HIGH_SEVERITY = 10000;

const $ = (id) => document.getElementById(id);
const rub = (n) =>
  new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Math.round(n)) + " ₽";
const dateRu = (iso) =>
  new Date(iso + "T00:00:00").toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
const addDays = (iso, n) => {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
};
const daysBetween = (a, b) =>
  Math.round((new Date(b + "T00:00:00") - new Date(a + "T00:00:00")) / 86400000);

let ACCOUNT, PROGRAMS, MODEL, OVERRIDES = {};

// ---------------------------------------------------------------- прогноз

function incomeStats() {
  const { as_of, income_lookback_days, transactions } = ACCOUNT;
  // Берём последние N дней, в которые был приход. Календарное окно не годится:
  // у сезонного бизнеса в конце периода бывают недели без поступлений.
  const perDay = (days) => {
    const byDate = {};
    transactions
      .filter((t) => t.direction === "inbound" && t.date <= as_of)
      .forEach((t) => (byDate[t.date] = (byDate[t.date] || 0) + t.amount));
    const vals = Object.keys(byDate).sort().slice(-days).map((d) => byDate[d]);
    if (!vals.length) return { avg: 0, std: 0 };
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    const std = Math.sqrt(vals.reduce((a, b) => a + (b - avg) ** 2, 0) / Math.max(1, vals.length - 1));
    return { avg, std };
  };
  const s30 = perDay(30);
  const s10 = perDay(income_lookback_days);
  return {
    avg30: s30.avg,
    avg10: s10.avg,
    volatility: s10.avg ? s10.std / s10.avg : 0,
    trend: s30.avg ? s10.avg / s30.avg : 1,
  };
}

/** Раскатывает баланс по дням горизонта и находит первый день в минусе. */
function forecast() {
  const inc = incomeStats();
  const dailyIncome = OVERRIDES.income ?? inc.avg10;
  const balance = OVERRIDES.balance ?? ACCOUNT.client.current_balance;
  const patterns = ACCOUNT.recurring_patterns;

  const extra = OVERRIDES.extra
    ? [{ date: addDays(ACCOUNT.as_of, 7), amount: OVERRIDES.extra, counterparty: "Разовый платёж" }]
    : [];

  const days = [];
  let running = balance;
  let gap = null;
  for (let i = 1; i <= HORIZON; i++) {
    const day = addDays(ACCOUNT.as_of, i);
    running += dailyIncome;
    const payments = [];
    patterns.forEach((p) => {
      let d = p.next_expected_date;
      while (d <= day) {
        if (d === day) payments.push({ counterparty: p.counterparty, amount: p.expected_amount });
        d = addDays(d, p.frequency_days);
      }
    });
    extra.forEach((e) => {
      if (e.date === day) payments.push({ counterparty: e.counterparty, amount: e.amount });
    });
    running -= payments.reduce((a, p) => a + p.amount, 0);
    if (running < 0 && !gap) gap = { date: day, amount: Math.round(running * 100) / 100 };
    days.push({ date: day, balance: running, payments });
  }

  const fixed = patterns.reduce((a, p) => a + p.expected_amount, 0) + (OVERRIDES.extra || 0);
  const features = {
    avg_daily_income_30d: OVERRIDES.income ?? inc.avg30,
    avg_daily_income_10d: dailyIncome,
    income_volatility: inc.volatility,
    income_trend: inc.trend,
    current_balance: balance,
    upcoming_fixed_expenses_30d: fixed,
    n_recurring_patterns: patterns.length + (OVERRIDES.extra ? 1 : 0),
    avg_pattern_confidence: patterns.length
      ? patterns.reduce((a, p) => a + p.confidence_score, 0) / patterns.length
      : 0,
    business_age_months: monthsBetween(ACCOUNT.client.registration_date, ACCOUNT.as_of),
    account_age_days: daysBetween(ACCOUNT.client.opening_date, ACCOUNT.as_of),
    industry: ACCOUNT.client.industry,
  };

  return { days, gap, fixed, dailyIncome, balance, probability: score(features), features };
}

function monthsBetween(a, b) {
  const [ay, am] = a.split("-").map(Number);
  const [by, bm] = b.split("-").map(Number);
  return (by - ay) * 12 + (bm - am);
}

/** Логистическая регрессия: коэффициенты обучены в pipeline/build_data.py. */
function score(f) {
  let z = MODEL.intercept;
  MODEL.features.forEach((name) => {
    const raw = name.startsWith("industry=")
      ? f.industry === name.slice(9) ? 1 : 0
      : f[name] ?? 0;
    z += MODEL.weights[name] * ((raw - MODEL.mean[name]) / MODEL.std[name]);
  });
  return 1 / (1 + Math.exp(-z));
}

// ---------------------------------------------------------------- отрисовка прогноза

function renderRunway() {
  const r = forecast();
  const scale = Math.max(...r.days.map((d) => Math.abs(d.balance)), 1);

  $("strip").innerHTML = r.days
    .map((d) => {
      const h = (Math.abs(d.balance) / scale) * 92;
      const cls = [
        "day",
        d.balance < 0 ? "neg" : "",
        d.payments.length ? "pay" : "",
        r.gap && d.date === r.gap.date ? "gap" : "",
      ].join(" ");
      const pay = d.payments.length
        ? " · " + d.payments.map((p) => `${p.counterparty} −${rub(p.amount)}`).join(", ")
        : "";
      return `<div class="${cls}" tabindex="0">
        <span class="tip">${dateRu(d.date)}: ${rub(d.balance)}${pay}</span>
        <span class="bar" style="height:${h}%"></span></div>`;
    })
    .join("");

  $("axis-from").textContent = dateRu(addDays(ACCOUNT.as_of, 1));
  $("axis-to").textContent = dateRu(addDays(ACCOUNT.as_of, HORIZON));

  $("s-balance").textContent = rub(r.balance);
  $("s-balance").classList.toggle("bad", r.balance < 0);
  $("s-income").textContent = rub(r.dailyIncome);
  $("s-fixed").textContent = rub(r.fixed);

  const pct = Math.round(r.probability * 100);
  $("runway-eyebrow").textContent = `Счёт ${ACCOUNT.client.account_id} · расчёт на ${dateRu(ACCOUNT.as_of)}`;

  if (r.gap) {
    const daysTo = daysBetween(ACCOUNT.as_of, r.gap.date);
    $("runway-headline").innerHTML =
      `Денег хватит на <span style="color:var(--red)">${daysTo} ${plural(daysTo, "день", "дня", "дней")}</span>`;
    $("runway-sub").textContent =
      `${dateRu(r.gap.date)} на счёте не хватит ${rub(Math.abs(r.gap.amount))} на обязательные платежи. ` +
      `Модель оценивает риск разрыва в ближайшие 21 день в ${pct}%.`;
  } else {
    $("runway-headline").textContent = "Разрыва в ближайшие 21 день не видно";
    $("runway-sub").textContent =
      `Прихода хватает на все запланированные списания. Оценка риска модели — ${pct}%.`;
  }

  renderAlert(r, pct);

  $("patterns").innerHTML = ACCOUNT.recurring_patterns
    .map(
      (p) => `<li><span>${p.counterparty}<br>
        <span class="meta">каждые ${p.frequency_days} дн. · надёжность ${Math.round(p.confidence_score * 100)}%</span></span>
        <span class="meta">${dateRu(p.next_expected_date)}<br>−${rub(p.expected_amount)}</span></li>`
    )
    .join("");
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** Правила из ноутбука: когда клиента вообще стоит беспокоить. */
function renderAlert(r, pct) {
  const box = $("alert-body");
  const reasons = [];
  if (!r.gap) reasons.push("разрыв в горизонте не найден");
  else {
    if (r.probability < ALERT_MIN_CONFIDENCE) reasons.push("модель оценивает риск ниже порога 40%");
    if (Math.abs(r.gap.amount) < ALERT_MIN_AMOUNT) reasons.push("сумма меньше порога 1 000 ₽");
  }

  if (reasons.length) {
    box.innerHTML = `<span class="pill none">Уведомление не отправляем</span>
      <p>Причина: ${reasons.join("; ")}. Лишние пуши обесценивают предупреждение, поэтому молчим.</p>`;
    return;
  }

  const severity = Math.abs(r.gap.amount) >= HIGH_SEVERITY ? "high" : "medium";
  const name = ACCOUNT.client.full_name.split(" ")[0];
  box.innerHTML = `
    <span class="pill ${severity}">${severity === "high" ? "Высокий риск" : "Средний риск"} · уверенность ${pct}%</span>
    <p class="push">${name}, около ${dateRu(r.gap.date)} на счёте может не хватить
      ${rub(Math.abs(r.gap.amount))} на обязательные платежи — аренду и зарплату.</p>
    ${severity === "high"
      ? `<p class="reco">Что предложить: <b>овердрафт под прогноз выручки</b> на ${rub(Math.ceil(Math.abs(r.gap.amount) / 5000) * 5000)}
         до ${dateRu(addDays(r.gap.date, 30))}. Плюс — гранты во вкладке «Господдержка».</p>`
      : `<p class="reco">Что предложить: перенести необязательные траты за ${dateRu(r.gap.date)}
         или подключить овердрафт заранее.</p>`}`;
}

function renderModel() {
  const m = MODEL.metrics;
  $("metrics").innerHTML = `
    <div>${m.roc_auc}<span>ROC-AUC</span></div>
    <div>${Math.round(m.accuracy * 100)}%<span>точность</span></div>
    <div>${m.train_rows}<span>строк в обучении</span></div>
    <div>${Math.round(m.positive_rate * 100)}%<span>доля разрывов в данных</span></div>`;

  const max = Math.max(...MODEL.importance.map((i) => Math.abs(i.weight)));
  $("importance").innerHTML = MODEL.importance
    .map(
      (i) => `<li><span>${featureRu(i.feature)}</span>
        <span class="track"><span class="fill" style="width:${(Math.abs(i.weight) / max) * 100}%"></span></span></li>`
    )
    .join("");
}

const FEATURE_RU = {
  avg_daily_income_30d: "Средний приход за 30 дней",
  avg_daily_income_10d: "Средний приход за 12 дней",
  income_volatility: "Нестабильность прихода",
  income_trend: "Тренд прихода",
  current_balance: "Остаток на счёте",
  upcoming_fixed_expenses_30d: "Обязательные платежи",
  n_recurring_patterns: "Число регулярных платежей",
  avg_pattern_confidence: "Надёжность платёжных шаблонов",
  business_age_months: "Возраст бизнеса",
  account_age_days: "Возраст счёта",
};
const featureRu = (f) =>
  f.startsWith("industry=") ? "Отрасль: " + f.slice(9) : FEATURE_RU[f] || f;

// ---------------------------------------------------------------- господдержка

const TYPE_RU = {
  grant: "грант", credit: "льготный кредит", guarantee: "гарантия",
  leasing: "лизинг", subsidy: "субсидия", nonfinancial: "нефинансовая",
};
const LEVEL_RU = { federal: "федеральная", regional: "региональная", mixed: "фед. + рег." };

/** Возвращает {verdict: 'yes'|'no'|'check', reasons: []} */
function checkEligibility(p, profile) {
  const blockers = [], warnings = [];

  if (!p.is_open) {
    if (p.needs_status_check) warnings.push("статус приёма нужно уточнить у организатора");
    else blockers.push(`приём закрыт: ${p.status_text}`);
  }
  if (p.age_min !== null && profile.age < p.age_min)
    blockers.push(`нужен возраст от ${p.age_min} лет`);
  if (p.age_max !== null && profile.age > p.age_max)
    blockers.push(`возраст до ${p.age_max} лет включительно`);
  if (p.students_only && !profile.student)
    blockers.push("нужен статус обучающегося");
  if (p.cofinancing_required && !profile.cofinancing)
    blockers.push(`требуется софинансирование: ${p.cofinancing_text}`);
  if (p.age_parse_confidence === "manual_review")
    warnings.push("требование по возрасту сформулировано нестандартно — проверьте вручную");

  if (blockers.length) return { verdict: "no", blockers, warnings };
  if (warnings.length) return { verdict: "check", blockers, warnings };
  return { verdict: "yes", blockers, warnings };
}

function renderPrograms() {
  const profile = {
    age: Number($("p-age").value) || 0,
    entity: $("p-entity").value,
    industry: $("p-industry").value,
    student: $("p-student").checked,
    cofinancing: $("p-cofin").checked,
  };
  const showAll = $("p-closed").checked;

  const rows = PROGRAMS.map((p) => ({ p, r: checkEligibility(p, profile) }));
  const rank = { yes: 0, check: 1, no: 2 };
  rows.sort((a, b) => rank[a.r.verdict] - rank[b.r.verdict] || (b.p.amount_max || 0) - (a.p.amount_max || 0));

  const visible = showAll ? rows : rows.filter((x) => x.r.verdict !== "no");
  const nYes = rows.filter((x) => x.r.verdict === "yes").length;
  const nCheck = rows.filter((x) => x.r.verdict === "check").length;
  const money = rows
    .filter((x) => x.r.verdict === "yes")
    .reduce((a, x) => a + (x.p.amount_max || 0), 0);

  $("support-eyebrow").textContent =
    `${profile.entity}, ${profile.age} ${plural(profile.age, "год", "года", "лет")}, ${profile.industry}`;
  $("tally").innerHTML =
    `Подходит сразу: <b>${nYes}</b> · требует проверки: <b>${nCheck}</b> · не подходит: <b>${rows.length - nYes - nCheck}</b>` +
    (money ? ` · максимальная сумма по подходящим мерам: <b>${rub(money)}</b>` : "");

  $("programs").innerHTML = visible.map(({ p, r }) => card(p, r)).join("") ||
    `<li class="card"><p>Под текущий профиль ничего не подошло. Включите показ закрытых мер,
      чтобы увидеть, что появится позже.</p></li>`;
}

function card(p, r) {
  const amount =
    p.amount_max && p.amount_min && p.amount_min !== p.amount_max
      ? `${rub(p.amount_min)} — ${rub(p.amount_max)}`
      : p.amount_max ? `до ${rub(p.amount_max)}`
      : p.amount_min ? `от ${rub(p.amount_min)}` : "сумма не указана";

  const cls = r.verdict === "yes" ? "" : r.verdict === "check" ? "check" : "no";
  const why =
    r.verdict === "yes"
      ? `<p class="why yes">Проходите по всем проверяемым условиям: приём открыт, возраст и статус подходят.</p>`
      : r.verdict === "check"
      ? `<p class="why warn">Нужно проверить: ${r.warnings.join("; ")}.</p>`
      : `<p class="why no">Не подходит: ${r.blockers.join("; ")}.</p>`;

  return `<li class="prog ${cls}">
    <div class="prog-head">
      <div><h4>${p.name}</h4><p class="org">${p.organizer}</p></div>
      <span class="amount">${amount}</span>
    </div>
    ${why}
    <div class="chips">
      <span class="chip">${TYPE_RU[p.type]}</span>
      <span class="chip">${LEVEL_RU[p.level]}</span>
      ${p.permanent_intake ? '<span class="chip">приём постоянный</span>' : ""}
      ${p.cofinancing_required ? '<span class="chip">софинансирование</span>' : ""}
      ${p.window_text ? `<span class="chip">${p.window_text}</span>` : ""}
    </div>
    <details>
      <summary>Условия, стоп-факторы и куда подавать</summary>
      ${p.conditions.length ? `<ul>${p.conditions.map((c) => `<li>${c}</li>`).join("")}</ul>` : ""}
      ${p.stop_factors.length
        ? `<p class="foot">Стоп-факторы: ${p.stop_factors.join("; ")}.</p>` : ""}
      <p class="foot">Канал подачи: ${p.channel || "уточняется"}.
        ${p.source_url ? `<a href="${p.source_url}" target="_blank" rel="noopener">Источник</a>` : ""}</p>
    </details>
    <div class="ai-actions ai-only">
      <button class="ghost tiny" data-explain="${p.id}">Объяснить простыми словами</button>
      ${r.verdict !== "no" ? `<button class="ghost tiny" data-draft="${p.id}">Черновик заявки</button>` : ""}
    </div>
    <div class="ai-box"></div>
  </li>`;
}

// ---------------------------------------------------------------- запуск

function bindControls() {
  const b = $("in-balance"), i = $("in-income"), e = $("in-extra");
  const sync = () => {
    OVERRIDES = { balance: +b.value, income: +i.value, extra: +e.value };
    $("out-balance").textContent = rub(+b.value);
    $("out-income").textContent = rub(+i.value);
    $("out-extra").textContent = +e.value ? rub(+e.value) : "нет";
    renderRunway();
  };
  const reset = () => {
    b.value = ACCOUNT.client.current_balance;
    i.value = Math.round(incomeStats().avg10);
    e.value = 0;
    sync();
  };
  const presets = {
    slump: () => { b.value = 12000; i.value = 1800; e.value = 0; },
    tax: () => { b.value = ACCOUNT.client.current_balance; i.value = Math.round(incomeStats().avg10); e.value = 120000; },
  };
  [b, i, e].forEach((el) => el.addEventListener("input", sync));
  $("reset").addEventListener("click", reset);
  document.querySelectorAll("[data-preset]").forEach((btn) =>
    btn.addEventListener("click", () => { presets[btn.dataset.preset](); sync(); })
  );
  reset();
}

/** Предпросмотр телефона. Вёрстка перестраивается по ширине контейнера,
    поэтому в рамке она выглядит так же, как на настоящем телефоне. */
function bindDeviceSwitch() {
  const saved = sessionStorage.getItem("device");
  const apply = (mode) => {
    document.body.classList.toggle("device-phone", mode === "phone");
    document.querySelectorAll(".dev").forEach((b) =>
      b.classList.toggle("is-active", b.dataset.device === mode)
    );
    sessionStorage.setItem("device", mode);
  };
  document.querySelectorAll(".dev").forEach((b) =>
    b.addEventListener("click", () => apply(b.dataset.device))
  );
  if (saved) apply(saved);
}

function bindTabs() {
  document.querySelectorAll(".tab").forEach((tab) =>
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("is-active"));
      tab.classList.add("is-active");
      $("view-runway").classList.toggle("is-hidden", tab.dataset.view !== "runway");
      $("view-support").classList.toggle("is-hidden", tab.dataset.view !== "support");
    })
  );
}

async function init() {
  try {
    [ACCOUNT, PROGRAMS, MODEL] = await Promise.all(
      ["data/account.json", "data/programs.json", "data/model.json"].map((u) =>
        fetch(u).then((r) => {
          if (!r.ok) throw new Error(u);
          return r.json();
        })
      )
    );
  } catch (err) {
    document.querySelector("main").innerHTML =
      `<div class="card"><h3>Данные не загрузились</h3>
       <p class="foot">Не найден ${err.message}. Запустите <code>python pipeline/build_data.py</code>
       и откройте сайт через локальный сервер: <code>python -m http.server -d web</code>.</p></div>`;
    return;
  }

  const age =
    new Date(ACCOUNT.as_of).getFullYear() - new Date(ACCOUNT.client.birth_date).getFullYear();
  $("p-age").value = age;
  $("p-industry").value = ACCOUNT.client.industry;
  $("p-entity").value = ACCOUNT.client.entity_type;
  $("p-student").checked = ACCOUNT.client.is_student;

  bindTabs();
  bindDeviceSwitch();
  bindControls();
  renderModel();
  renderPrograms();
  initAssistant();
  document.querySelectorAll(".profile input, .profile select").forEach((el) =>
    el.addEventListener("input", renderPrograms)
  );
}

init();
