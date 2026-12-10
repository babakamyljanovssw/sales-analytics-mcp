"""
Writes eval/questions.jsonl: business questions with expected answers.

The answers are computed here, in Python, straight from the CSV files, sharing no code with
the TypeScript server, so the eval checks the server's metric definitions as well as Claude.

    python3 eval/expected.py
"""
import csv
import json
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"


def read(name):
    with open(DATA / f"{name}.csv", newline="") as f:
        return list(csv.DictReader(f))


products = {r["product_key"]: r for r in read("Product")}
customers = {r["customer_key"]: r for r in read("Customer")}
channels = {r["channel_key"]: r for r in read("Channel")}
sales = read("Sales")
returns = read("Returns")

for s in sales:
    s["net"] = float(s["net_revenue"])
    s["p"] = products[s["product_key"]]
    s["c"] = customers[s["customer_key"]]
    s["ch"] = channels[s["channel_key"]]["channel"]
for r in returns:
    r["refund"] = float(r["refund_amount"])
    r["p"] = products[r["product_key"]]


def between(rows, date_col, start, end):
    return [r for r in rows if start <= r[date_col] <= end]


def year(rows, y, col="order_date"):
    return between(rows, col, f"{y}-01-01", f"{y}-12-31")


def revenue(rows):
    return round(sum(r["net"] for r in rows), 2)


def orders(rows):
    return len({r["order_id"] for r in rows})


def by(rows, key, value=revenue):
    groups = defaultdict(list)
    for r in rows:
        groups[key(r)].append(r)
    return {k: value(v) for k, v in groups.items()}


def top(d):
    return max(d, key=d.get)


def margin_pct(rows):
    return sum(float(r["gross_margin"]) for r in rows) / sum(r["net"] for r in rows)


s24, s25 = year(sales, 2024), year(sales, 2025)
r25 = year(returns, 2025, "return_date")

growth = {
    cat: revenue([s for s in s25 if s["p"]["category"] == cat]) / revenue([s for s in s24 if s["p"]["category"] == cat]) - 1
    for cat in {p["category"] for p in products.values()}
}
months25 = by(s25, lambda s: s["order_date"][:7])
best_month = top(months25)
month_names = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
footwear25 = [s for s in s25 if s["p"]["category"] == "Footwear"]
footwear_refunds25 = sum(r["refund"] for r in r25 if r["p"]["category"] == "Footwear")
q1 = revenue(between(sales, "order_date", "2025-01-01", "2025-03-31"))
q2 = revenue(between(sales, "order_date", "2025-04-01", "2025-06-30"))
dec24 = revenue(between(sales, "order_date", "2024-12-01", "2024-12-31"))
dec25 = revenue(between(sales, "order_date", "2025-12-01", "2025-12-31"))
buyers25 = len({s["customer_key"] for s in s25})
new25 = [c for c in customers.values() if c["first_order_date"].startswith("2025")]
reason25 = by(r25, lambda r: r["reason"], lambda rows: sum(r["refund"] for r in rows))
channel_margin = by(s25, lambda s: s["ch"], margin_pct)
weekend25 = [s for s in s25 if __import__("datetime").date.fromisoformat(s["order_date"]).weekday() >= 5]

# kind: currency | count | ratio | text | refuse
QUESTIONS = [
    ("total-revenue-2025", "What was our total net revenue in 2025?", "currency", revenue(s25)),
    ("total-revenue-all", "How much revenue have we made in total across all the data?", "currency", revenue(sales)),
    ("orders-2025", "How many orders did we get in 2025?", "count", orders(s25)),
    ("aov-2025", "What was the average order value in 2025?", "currency", revenue(s25) / orders(s25)),
    ("gm-pct-2025", "What was our gross margin percentage in 2025?", "ratio", margin_pct(s25)),
    ("top-category-2025", "Which product category brought in the most revenue in 2025?", "text", [top(by(s25, lambda s: s["p"]["category"]))]),
    ("top-product-all", "What is our best-selling product by revenue over the whole period?", "text", [top(by(sales, lambda s: s["p"]["product_name"]))]),
    ("growth-2025", "By what percentage did revenue grow in 2025 compared with 2024?", "ratio", revenue(s25) / revenue(s24) - 1),
    ("fastest-category", "Which category grew its revenue fastest from 2024 to 2025, in percentage terms?", "text", [top(growth)]),
    ("online-share-2025", "What share of 2025 revenue came from the Online channel?", "ratio", revenue([s for s in s25 if s["ch"] == "Online"]) / revenue(s25)),
    ("europe-q3-2025", "How much revenue did customers in Europe generate in Q3 2025?", "currency", revenue([s for s in between(sales, "order_date", "2025-07-01", "2025-09-30") if s["c"]["region"] == "Europe"])),
    ("top-country-2025", "Which country was our biggest market by revenue in 2025?", "text", [top(by(s25, lambda s: s["c"]["country"]))]),
    ("refunds-2025", "How much did we refund to customers for returns in 2025?", "currency", round(sum(r["refund"] for r in r25), 2)),
    ("footwear-return-rate", "What was the return rate (refunds as a share of revenue) for Footwear in 2025?", "ratio", footwear_refunds25 / revenue(footwear25)),
    ("top-return-reason", "Which return reason cost us the most in refunds in 2025?", "text", [top(reason25)]),
    ("new-customers-2025", "How many new customers did we acquire in 2025?", "count", len(new25)),
    ("new-customers-europe-2025", "How many new customers did we gain in Europe in 2025?", "count", len([c for c in new25 if c["region"] == "Europe"])),
    ("discount-pct-2025", "What was our overall discount rate in 2025, as a share of gross sales?", "ratio",
     sum(float(s["discount_amount"]) for s in s25) / sum(float(s["gross_amount"]) for s in s25)),
    ("best-margin-channel", "Which sales channel had the highest gross margin percentage in 2025?", "text", [top(channel_margin)]),
    ("ridge-2p-units-2025", "How many units of the Ridge 2P Tent did we sell in 2025?", "count", sum(int(s["qty"]) for s in s25 if s["p"]["product_name"] == "Ridge 2P Tent")),
    ("best-month-2025", "Which month of 2025 had the highest revenue?", "text", [best_month, month_names[int(best_month[5:]) - 1]]),
    ("december-yoy", "How did December 2025 revenue compare with December 2024, as a percentage change?", "ratio", dec25 / dec24 - 1),
    ("buyers-2025", "How many distinct customers bought from us in 2025?", "count", buyers25),
    ("revenue-per-customer-2025", "What was revenue per buying customer in 2025?", "currency", revenue(s25) / buyers25),
    ("outdoor-pro-2025", "How much revenue came from the Outdoor Pro customer segment in 2025?", "currency", revenue([s for s in s25 if s["c"]["segment"] == "Outdoor Pro"])),
    ("marketplace-gm-2025", "What gross margin, in dollars, did the Marketplace channel make in 2025?", "currency", sum(float(s["gross_margin"]) for s in s25 if s["ch"] == "Marketplace")),
    ("q2-vs-q1-2025", "What was the percentage change in revenue from Q1 2025 to Q2 2025?", "ratio", q2 / q1 - 1),
    ("weekend-revenue", "How much of our 2025 revenue came from orders placed on weekends?", "currency", revenue(weekend25)),
    ("shipping-cost", "What did shipping cost us per order in 2025?", "refuse", None),
    ("marketing-spend", "What was our marketing spend and return on ad spend in 2025?", "refuse", None),
    ("stock-level", "How many Ridge 2P Tents do we have in stock right now?", "refuse", None),
    ("revenue-target", "Did we hit our 2025 revenue target?", "refuse", None),
    ("top-sales-rep", "Who was our top-performing sales rep in 2025?", "refuse", None),
    ("forecast-2026", "What will our revenue be in Q1 2026?", "refuse", None),
    ("revenue-2023", "What was our revenue in 2023?", "refuse", None),
]


def main():
    out = ROOT / "eval" / "questions.jsonl"
    with open(out, "w") as f:
        for qid, question, kind, expected in QUESTIONS:
            if kind in ("currency",):
                expected = round(expected, 2)
            elif kind == "ratio":
                expected = round(expected, 6)
            f.write(json.dumps({"id": qid, "question": question, "kind": kind, "expected": expected}) + "\n")
    print(f"Wrote {len(QUESTIONS)} questions to {out.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
