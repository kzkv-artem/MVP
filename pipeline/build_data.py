"""
Пайплайн MVP: сырые данные -> статические JSON для фронтенда.

Что делает:
  1. Нормализует реестр мер господдержки (CSV -> programs.json).
  2. Собирает транзакции клиента, ищет повторяющиеся платежи (account.json).
  3. Обучает модель риска кассового разрыва и выгружает её коэффициенты
     (model.json), чтобы фронтенд считал вероятность прямо в браузере.

Запуск:  python pipeline/build_data.py
"""

from __future__ import annotations

import csv
import json
import re
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import roc_auc_score
from sklearn.model_selection import train_test_split

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
OUT = ROOT / "web" / "data"
OUT.mkdir(parents=True, exist_ok=True)

FORECAST_HORIZON_DAYS = 21
INCOME_LOOKBACK_DAYS = 12

# Клиент демо-профиля (в проде — из CRM банка).
CLIENT = {
    "client_id": "client_1",
    "account_id": "account_1",
    "full_name": "Дарья Соколова",
    "birth_date": "2002-04-12",
    "industry": "HoReCa",
    "entity_type": "ИП",
    "registration_date": "2026-03-15",
    "opening_date": "2026-03-15",
    "current_balance": 18000,
    "is_student": True,
    "region_code": "77",
}


# ----------------------------------------------------------------------
# 1. Реестр мер поддержки
# ----------------------------------------------------------------------

LEVEL_MAP = {
    "федеральный": "federal",
    "региональный": "regional",
    "федерально-региональный": "mixed",
}
TYPE_MAP = {
    "грант": "grant",
    "субсидия": "subsidy",
    "льготный кредит": "credit",
    "льготный заём": "credit",
    "гарантия": "guarantee",
    "лизинг": "leasing",
    "нефинансовая": "nonfinancial",
}
AGE_RANGE_RE = re.compile(r"(\d{1,2})\s*[–\-]\s*(\d{1,2})\s*лет")
AGE_FROM_RE = re.compile(r"с\s*(\d{1,2})\s*(?:лет|год)")
OPEN_MARKERS = ("приём открыт", "прием открыт", "действует", "постоянн")
CLOSED_MARKERS = ("закрыт", "завершен", "завершён")


def to_int(value):
    value = (value or "").strip()
    if not value:
        return None
    try:
        return int(float(value))
    except ValueError:
        return None


def parse_age(text: str | None):
    if not text:
        return None, None, "unparsed"
    t = text.strip().lower()
    if t.startswith("без ограничения"):
        return None, None, "parsed"
    if m := AGE_RANGE_RE.search(t):
        return int(m.group(1)), int(m.group(2)), "parsed"
    if m := AGE_FROM_RE.search(t):
        return int(m.group(1)), None, "parsed"
    return None, None, "manual_review"


def parse_status(text: str | None):
    """Возвращает (is_open, needs_check)."""
    t = (text or "").strip().lower()
    if not t:
        return False, True
    if any(m in t for m in CLOSED_MARKERS):
        return False, False
    if any(m in t for m in OPEN_MARKERS):
        return True, False
    return False, True


def split_list(text: str | None) -> list[str]:
    if not text:
        return []
    parts = re.split(r"[;\n]| и (?=[а-яa-z])", text)
    return [p.strip(" .") for p in parts if p.strip(" .")]


def build_programs() -> list[dict]:
    src = DATA / "mery-podderzhki-msp-2026.csv"
    programs = []
    with open(src, encoding="utf-8-sig", newline="") as f:
        for row in csv.DictReader(f, delimiter=";"):
            age_min, age_max, age_conf = parse_age(row.get("Возраст"))
            is_open, needs_check = parse_status(row.get("Статус_на_19.07.2026"))
            audience = (row.get("Аудитория") or "").lower()
            cofin = (row.get("Софинансирование") or "").strip().lower()
            programs.append(
                {
                    "id": row["id"],
                    "name": row["Мера"],
                    "organizer": row.get("Организатор") or "",
                    "level": LEVEL_MAP.get((row.get("Уровень") or "").strip(), "mixed"),
                    "type": TYPE_MAP.get((row.get("Тип") or "").strip(), "nonfinancial"),
                    "audience_text": row.get("Аудитория") or "",
                    "amount_min": to_int(row.get("Сумма_мин_руб")),
                    "amount_max": to_int(row.get("Сумма_макс_руб")),
                    "cofinancing_required": cofin not in ("", "нет", "не требуется"),
                    "cofinancing_text": row.get("Софинансирование") or "",
                    "age_min": age_min,
                    "age_max": age_max,
                    "age_text": row.get("Возраст") or "",
                    "age_parse_confidence": age_conf,
                    "students_only": "студент" in audience,
                    "is_open": is_open,
                    "needs_status_check": needs_check,
                    "status_text": row.get("Статус_на_19.07.2026") or "",
                    "window_text": row.get("Окно_2026") or "",
                    "permanent_intake": (row.get("Постоянный_прием") or "").strip().lower()
                    in ("да", "yes"),
                    "channel": row.get("Канал_подачи") or "",
                    "conditions": split_list(row.get("Ключевые_условия")),
                    "stop_factors": split_list(row.get("Стоп-факторы")),
                    "source_url": row.get("Источник") or "",
                    "verified": row.get("Верифицировано") or "",
                    "note": row.get("Примечание") or "",
                }
            )
    return programs


# ----------------------------------------------------------------------
# 2. Транзакции и повторяющиеся платежи
# ----------------------------------------------------------------------


def load_transactions() -> pd.DataFrame:
    df = pd.read_csv(DATA / "alfa.csv", sep=";")
    df = df.drop_duplicates(subset="transaction_id")
    df["date"] = pd.to_datetime(df["date"], format="%d.%m.%Y")
    return df.sort_values("date")


def find_recurring(df: pd.DataFrame) -> list[dict]:
    """Ищет регулярные списания: стабильный интервал + стабильная сумма."""
    out = df[df["direction"] == "outbound"]
    patterns = []
    for (account_id, category_id, counterparty), g in out.groupby(
        ["account_id", "category_id", "counterparty"]
    ):
        g = g.sort_values("date")
        if len(g) < 3:
            continue
        intervals = g["date"].diff().dt.days.dropna()
        amounts = g["amount"]
        if intervals.mean() == 0 or amounts.mean() == 0:
            continue
        interval_cv = intervals.std() / intervals.mean()
        amount_cv = amounts.std() / amounts.mean()
        confidence = round(max(0.0, 1 - (interval_cv + amount_cv) / 2), 3)
        step = int(round(intervals.mean()))
        patterns.append(
            {
                "account_id": account_id,
                "category_id": int(category_id),
                "counterparty": counterparty,
                "expected_amount": round(float(amounts.mean()), 2),
                "frequency_days": step,
                "next_expected_date": (g["date"].max() + timedelta(days=step)).date().isoformat(),
                "confidence_score": confidence,
            }
        )
    return patterns


# ----------------------------------------------------------------------
# 3. Модель риска кассового разрыва
# ----------------------------------------------------------------------

NUMERIC_FEATURES = [
    "avg_daily_income_30d",
    "avg_daily_income_10d",
    "income_volatility",
    "income_trend",
    "current_balance",
    "upcoming_fixed_expenses_30d",
    "n_recurring_patterns",
    "avg_pattern_confidence",
    "business_age_months",
    "account_age_days",
]


def train_model() -> dict:
    df = pd.read_csv(DATA / "training_dataset.csv")
    df["income_trend"] = pd.to_numeric(df["income_trend"], errors="coerce")
    df = df.dropna()

    industries = sorted(df["industry"].unique())
    X = df[NUMERIC_FEATURES].copy()
    for ind in industries[1:]:  # первая отрасль — базовая категория
        X[f"industry={ind}"] = (df["industry"] == ind).astype(int)
    y = df["gap_within_21d"].astype(int)

    X_train, X_test, y_train, y_test = train_test_split(
        X, y, test_size=0.2, random_state=42, stratify=y
    )
    mean, std = X_train.mean(), X_train.std().replace(0, 1)
    model = LogisticRegression(max_iter=2000, C=1.0)
    model.fit((X_train - mean) / std, y_train)

    proba = model.predict_proba((X_test - mean) / std)[:, 1]
    auc = float(roc_auc_score(y_test, proba))
    accuracy = float(((proba >= 0.5).astype(int) == y_test).mean())

    weights = dict(zip(X.columns, model.coef_[0].round(6).tolist()))
    importance = sorted(
        ((k, abs(v)) for k, v in weights.items()), key=lambda kv: -kv[1]
    )[:8]

    print(f"  ROC-AUC {auc:.3f} / accuracy {accuracy:.3f} на {len(X_test)} тестовых строках")

    return {
        "type": "logistic_regression",
        "features": list(X.columns),
        "industries": industries,
        "base_industry": industries[0],
        "mean": mean.round(6).to_dict(),
        "std": std.round(6).to_dict(),
        "weights": weights,
        "intercept": float(model.intercept_[0]),
        "metrics": {
            "roc_auc": round(auc, 3),
            "accuracy": round(accuracy, 3),
            "train_rows": int(len(X_train)),
            "test_rows": int(len(X_test)),
            "positive_rate": round(float(y.mean()), 3),
        },
        "importance": [{"feature": f, "weight": round(w, 3)} for f, w in importance],
    }


# ----------------------------------------------------------------------


def main() -> None:
    print("1/3 Реестр мер поддержки…")
    programs = build_programs()
    (OUT / "programs.json").write_text(
        json.dumps(programs, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    print(f"  {len(programs)} программ, открытых сейчас: {sum(p['is_open'] for p in programs)}")

    print("2/3 Транзакции и регулярные платежи…")
    tx = load_transactions()
    patterns = find_recurring(tx)
    as_of = tx["date"].max().date()
    account = {
        "client": CLIENT,
        # Демо-данные заканчиваются в мае 2026, поэтому «сегодня» для расчёта —
        # дата последней операции, а не системная дата.
        "as_of": as_of.isoformat(),
        "forecast_horizon_days": FORECAST_HORIZON_DAYS,
        "income_lookback_days": INCOME_LOOKBACK_DAYS,
        "recurring_patterns": patterns,
        "transactions": [
            {
                "id": r.transaction_id,
                "date": r.date.date().isoformat(),
                "amount": float(r.amount),
                "direction": r.direction,
                "counterparty": r.counterparty,
                "category_id": int(r.category_id),
                "method": r.payment_method,
            }
            for r in tx.itertuples()
        ],
    }
    (OUT / "account.json").write_text(
        json.dumps(account, ensure_ascii=False, indent=1), encoding="utf-8"
    )
    print(f"  {len(account['transactions'])} операций, {len(patterns)} регулярных платежей")

    print("3/3 Модель риска разрыва…")
    (OUT / "model.json").write_text(
        json.dumps(train_model(), ensure_ascii=False, indent=1), encoding="utf-8"
    )

    print(f"Готово. JSON в {OUT}")


if __name__ == "__main__":
    main()
