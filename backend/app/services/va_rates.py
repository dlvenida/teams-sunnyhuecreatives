"""Resolve approved VA rates for logging and payroll."""
from calendar import monthrange
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, ROUND_HALF_UP
from uuid import UUID

from fastapi import HTTPException, status
from sqlalchemy.orm import Session, joinedload

from app.models import PayType, RateStatus, VARate
from app.services.calculations import calculate_pay

# Shown when a VA tries to save hours before Jane or a PM approves My Rates.
RATE_NOT_APPROVED_MESSAGE = (
    "Your rate for this client isn't approved yet. Please ask Jane or your PM to approve it in My Rates, then log your hours."
)

# Old company fill-in. Saved logs may still hold it. New logs are not written at this amount.
LEGACY_DEFAULT_HOURLY = Decimal("75.00")


def get_approved_rate(db: Session, va_id: UUID, client_id: UUID) -> VARate | None:
    """Most recent approved rate for this VA+client (prior approved stays while pending exists)."""
    return (
        db.query(VARate)
        .filter(VARate.va_id == va_id, VARate.client_id == client_id, VARate.status == RateStatus.approved)
        .order_by(VARate.reviewed_at.desc().nullslast(), VARate.created_at.desc())
        .first()
    )


def resolve_log_pay(db: Session, va_id: UUID, client_id: UUID, hours: Decimal) -> tuple[Decimal, Decimal, PayType | None]:
    """Return (va_rate, va_pay, pay_type) from this VA's approved My Rates row.

    There is no company fill-in. A log is refused until that rate is approved.
    Package logs store the package amount and va_pay=0 (the flat amount is applied in payroll).
    """
    rate = get_approved_rate(db, va_id, client_id)
    if not rate:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=RATE_NOT_APPROVED_MESSAGE)
    if rate.pay_type == PayType.package:
        return rate.amount, Decimal("0.00"), PayType.package
    return rate.amount, calculate_pay(hours, rate.amount), PayType.hourly


def _money(amount: Decimal) -> str:
    return f"${Decimal(amount).quantize(Decimal('0.01'))}"


def stored_rate_warning(stored_rate, approved: tuple[str, Decimal] | None) -> str | None:
    """Admin note when a saved log does not match the approved rate, or still holds $75.

    Read only. This does not change the log, the timesheet, or a paid run.
    """
    stored = Decimal(stored_rate or 0).quantize(Decimal("0.01"))
    holds_legacy = stored == LEGACY_DEFAULT_HOURLY
    if approved is None:
        if holds_legacy:
            return "This log still has $75.00 saved on it, and there is no approved rate for this client yet."
        return None
    amount = approved[1]
    approved_amount = Decimal(amount).quantize(Decimal("0.01"))
    if stored == approved_amount and not holds_legacy:
        return None
    if holds_legacy and stored != approved_amount:
        return f"This log still has $75.00 saved on it. The approved rate is {_money(approved_amount)}."
    if holds_legacy:
        return "This log still has $75.00 saved on it. Please confirm this before you pay."
    return f"This log was saved at {_money(stored)}. The approved rate is {_money(approved_amount)}."


def approved_rate_amounts(db: Session, va_ids) -> dict[tuple[UUID, UUID], tuple[str, Decimal, str]]:
    """Latest approved rate for each of these VAs and their clients.

    The key is (va_id, client_id). The value is (pay type, amount, currency).
    Another VA's rate is never stored under this VA. Currency is the rate's own
    currency, not the person's profile.
    """
    ids = [va_id for va_id in va_ids if va_id is not None]
    if not ids:
        return {}
    rows = (
        db.query(VARate)
        .filter(VARate.va_id.in_(ids), VARate.status == RateStatus.approved)
        .order_by(VARate.reviewed_at.desc().nullslast(), VARate.created_at.desc())
        .all()
    )
    chosen: dict[tuple[UUID, UUID], tuple[str, Decimal, str]] = {}
    for rate in rows:
        kind = rate.pay_type.value if hasattr(rate.pay_type, "value") else str(rate.pay_type)
        chosen.setdefault(
            (rate.va_id, rate.client_id),
            (kind, Decimal(rate.amount).quantize(Decimal("0.01")), currency_code(rate.currency)),
        )
    return chosen


def rate_currency(found) -> str | None:
    """Currency stored on an approved-rate tuple. Missing means the caller keeps its own."""
    if not found or len(found) < 3 or not found[2]:
        return None
    return currency_code(found[2])


def pay_from_approved_rate(log, amounts) -> tuple[Decimal, Decimal]:
    """Rate and pay for one log, from that VA's approved rate for that client.

    Hourly: hours times the approved amount, not the number frozen on the log and not
    the client's billable rate. Package: the log line does not add hourly pay. The
    period package is applied separately. No approved rate: keep the stored snapshot.
    """
    stored_rate = Decimal(log.va_rate or 0)
    stored_pay = Decimal(log.va_pay or 0)
    found = amounts.get((log.va_id, log.client_id))
    if found is None:
        return stored_rate, stored_pay
    kind, amount = found[0], found[1]
    if kind == PayType.package.value:
        return amount, Decimal("0.00")
    return amount, calculate_pay(Decimal(log.hours or 0), amount)


def frequency_for_save(pay_type: PayType, raw: str | None) -> str | None:
    """Hourly rates do not use a frequency.

    Creating a package rate with the frequency left blank saves Bi-weekly.
    This is only the create path. It does not rewrite rates that are already stored.
    """
    if pay_type != PayType.package:
        return None
    value = _frequency_token(raw)
    if not value:
        value = "biweekly"
    if value not in ("monthly", "biweekly"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment frequency must be Monthly or Bi-weekly.")
    return value


def _frequency_token(raw: str | None) -> str:
    return (raw or "").strip().lower().replace("-", "").replace(" ", "")


def frequency_for_update(raw: str | None) -> str:
    """An edit must say Monthly or Bi-weekly. A blank value is not turned into either one."""
    value = _frequency_token(raw)
    if value not in ("monthly", "biweekly"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Payment frequency must be Monthly or Bi-weekly.")
    return value


def resolved_frequency(rate: VARate | None) -> str:
    """Null on an existing package rate means Monthly, so those payslips stay whole.

    Rates saved before payment frequency existed, and any row still missing it,
    keep the full monthly amount. New saves go through frequency_for_save and
    store biweekly when the client omits the field. Do not backfill nulls.
    """
    if rate is None or rate.pay_type != PayType.package:
        return "monthly"
    return rate.payment_frequency or "monthly"


def currency_code(value) -> str:
    """PHP or USD. Anything else is shown as USD."""
    if value is None:
        return "USD"
    raw = value.value if hasattr(value, "value") else value
    return "PHP" if str(raw).upper() == "PHP" else "USD"


def split_biweekly(monthly: Decimal) -> tuple[Decimal, Decimal]:
    """Split a monthly package into the 1st-15th and 16th-end amounts.

    The two halves always add back to the monthly total. An odd centavo goes on the second half.
    """
    cents = int((Decimal(monthly) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    first = cents // 2
    second = cents - first
    return (Decimal(first) / Decimal(100)).quantize(Decimal("0.01")), (Decimal(second) / Decimal(100)).quantize(Decimal("0.01"))


def calendar_half_kind(period_start: date, period_end: date) -> str | None:
    """'first' for the 1st-15th, 'second' for the 16th through the last day, otherwise None.

    A full month, a week, or a custom range is not a half, even if it overlaps one.
    """
    if period_start.year != period_end.year or period_start.month != period_end.month:
        return None
    last = monthrange(period_end.year, period_end.month)[1]
    if period_start.day == 1 and period_end.day == 15:
        return "first"
    if period_start.day == 16 and period_end.day == last:
        return "second"
    return None


def uses_second_share(period_start: date, period_end: date) -> bool:
    """The 16th-end remainder applies when the window sits entirely in that half."""
    if calendar_half_kind(period_start, period_end) == "second":
        return True
    if period_start.year != period_end.year or period_start.month != period_end.month:
        return False
    return period_start.day >= 16 and period_end.day >= 16


def half_share_for_period(monthly: Decimal, period_start: date, period_end: date) -> Decimal:
    """One half of the monthly package for this window.

    The 1st-15th, a full month, and any range that is not entirely after the 15th
    use the lower half. The 16th-end gets the remainder, so the two halves add up
    to the monthly total. This is half of the monthly rate, never half of a half.
    """
    first, second = split_biweekly(monthly)
    return second if uses_second_share(period_start, period_end) else first


def _overlaps(a0: date, a1: date, b0: date, b1: date) -> bool:
    return a0 <= b1 and b0 <= a1


def package_amount_for_window(monthly: Decimal, frequency: str | None, period_start: date, period_end: date) -> Decimal:
    """Amount due inside this payroll window.

    Bi-weekly: half on each standard period the window touches (1st–15th and 16th–end).
    Monthly, including a blank frequency: the full amount once, on the 1st–15th only.
    """
    freq = frequency or "monthly"
    amount = Decimal(monthly).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    first_share, second_share = split_biweekly(amount) if freq == "biweekly" else (amount, Decimal("0.00"))
    total = Decimal("0.00")
    year, month = period_start.year, period_start.month
    while date(year, month, 1) <= period_end:
        last = monthrange(year, month)[1]
        if _overlaps(period_start, period_end, date(year, month, 1), date(year, month, 15)):
            total += first_share
        if freq == "biweekly" and _overlaps(period_start, period_end, date(year, month, 16), date(year, month, last)):
            total += second_share
        if month == 12:
            year, month = year + 1, 1
        else:
            month += 1
    return total.quantize(Decimal("0.01"))


def package_amount_for_dates(monthly: Decimal, frequency: str | None, dates: list[date]) -> Decimal:
    """Same rules, counted from the months and halves that actually have logs."""
    freq = frequency or "monthly"
    amount = Decimal(monthly).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    touched: dict[tuple[int, int], set[str]] = {}
    for day in dates:
        half = "first" if day.day <= 15 else "second"
        touched.setdefault((day.year, day.month), set()).add(half)
    total = Decimal("0.00")
    first_share, second_share = split_biweekly(amount) if freq == "biweekly" else (amount, Decimal("0.00"))
    for halves in touched.values():
        if freq == "monthly":
            if "first" in halves:
                total += amount
        else:
            if "first" in halves:
                total += first_share
            if "second" in halves:
                total += second_share
    return total.quantize(Decimal("0.01"))


def approved_package_rates(db: Session, va_id: UUID) -> list[VARate]:
    """One approved package rate per client: the latest reviewed rate."""
    rows = (
        db.query(VARate)
        .options(joinedload(VARate.client))
        .filter(VARate.va_id == va_id, VARate.status == RateStatus.approved, VARate.pay_type == PayType.package)
        .order_by(VARate.reviewed_at.desc().nullslast(), VARate.created_at.desc())
        .all()
    )
    chosen: dict[UUID, VARate] = {}
    for rate in rows:
        chosen.setdefault(rate.client_id, rate)
    return list(chosen.values())


@dataclass(frozen=True)
class PackagePayrollRow:
    """One Fixed Package on the admin pay card.

    `due` is the schedule amount for the window (a bi-weekly half, or the full
    month when the window covers both halves). `monthly_amount` is the saved
    rate. `half_amount` is one half of that rate for this window.
    """

    client_id: UUID
    name: str
    due: Decimal
    currency: str
    monthly_amount: Decimal
    frequency: str
    half_amount: Decimal


def package_payroll_rows(
    db: Session,
    va_id: UUID,
    period_start: date,
    period_end: date,
) -> list[PackagePayrollRow]:
    """Packages to show on the pay card.

    A calendar half still lists a monthly package whose schedule amount is 0
    on the 16th-end, so that half can be paid without typing.
    """
    half = calendar_half_kind(period_start, period_end)
    out: list[PackagePayrollRow] = []
    for rate in approved_package_rates(db, va_id):
        freq = resolved_frequency(rate)
        due = package_amount_for_window(rate.amount, freq, period_start, period_end)
        if due <= 0 and half is None:
            continue
        monthly = Decimal(rate.amount).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        name = rate.client.name if rate.client else "Client"
        out.append(
            PackagePayrollRow(
                client_id=rate.client_id,
                name=name,
                due=due,
                currency=currency_code(rate.currency),
                monthly_amount=monthly,
                frequency=freq,
                half_amount=half_share_for_period(monthly, period_start, period_end),
            )
        )
    return out


def package_period_amounts(
    db: Session,
    va_id: UUID,
    period_start: date,
    period_end: date,
) -> list[tuple[UUID, str, Decimal, str]]:
    """Period package pay for every approved client. Logged hours are not an input.

    The fourth value is the rate currency (PHP or USD), not a display default.
    """
    out: list[tuple[UUID, str, Decimal, str]] = []
    for rate in approved_package_rates(db, va_id):
        due = package_amount_for_window(rate.amount, resolved_frequency(rate), period_start, period_end)
        if due <= 0:
            continue
        name = rate.client.name if rate.client else "Client"
        out.append((rate.client_id, name, due, currency_code(rate.currency)))
    return out


def earned_for_window(db: Session, va_id: UUID, start: date, end: date) -> tuple[Decimal, Decimal]:
    """Approved pay for a date window. Same rules as the VA earnings page.

    Package clients use the period amount, including bi-weekly halves and any
    saved period override. Hourly clients use this VA's approved rate for each client.
    """
    from app.models import WorkLog, WorkLogStatus
    from app.services.package_overrides import effective_package_amount, load_overrides

    logs = (
        db.query(WorkLog)
        .filter(
            WorkLog.va_id == va_id,
            WorkLog.status.in_([WorkLogStatus.approved, WorkLogStatus.invoiced]),
            WorkLog.work_date >= start,
            WorkLog.work_date <= end,
        )
        .all()
    )
    hours = sum((log.hours for log in logs), Decimal("0"))
    amounts = approved_rate_amounts(db, [va_id])
    log_pay: dict[UUID, Decimal] = {}
    for log in logs:
        _rate, pay = pay_from_approved_rate(log, amounts)
        log_pay[log.client_id] = log_pay.get(log.client_id, Decimal("0")) + pay
    saved = load_overrides(db, {va_id}, start, end)
    dues: dict[UUID, Decimal] = {}
    for client_id, _name, calculated, _currency in package_period_amounts(db, va_id, start, end):
        row = saved.get((va_id, client_id))
        effective, _skipped, _adjusted = effective_package_amount(
            calculated,
            skipped=bool(row.skipped) if row else False,
            amount=row.amount if row else None,
            deduction=row.deduction if row else None,
        )
        dues[client_id] = effective
    return combine_period_pay(dues, log_pay), hours


def own_month_pay(db: Session, va_id: UUID, today: date | None = None) -> dict:
    """This calendar month and the current payroll half, for the signed-in VA only."""
    from app.models import VA
    from app.services.payroll_calendar import payroll_period_for

    today = today or date.today()
    month_start = date(today.year, today.month, 1)
    month_end = date(today.year, today.month, monthrange(today.year, today.month)[1])
    period_start, period_end = payroll_period_for(today)
    month_pay, month_hours = earned_for_window(db, va_id, month_start, month_end)
    period_pay, period_hours = earned_for_window(db, va_id, period_start, period_end)
    va = db.query(VA).filter(VA.id == va_id).first()
    currency = currency_code(va.currency if va else None)
    return {
        "month_label": today.strftime("%B %Y"),
        "month_start": month_start.isoformat(),
        "month_end": month_end.isoformat(),
        "month_pay": str(month_pay),
        "month_hours": str(month_hours),
        "period_label": f"{period_start.strftime('%b')} {period_start.day} to {period_end.strftime('%b')} {period_end.day}",
        "period_start": period_start.isoformat(),
        "period_end": period_end.isoformat(),
        "period_pay": str(period_pay),
        "period_hours": str(period_hours),
        "currency": currency,
    }


def combine_period_pay(package_dues: dict[UUID, Decimal], log_pay_by_client: dict[UUID, Decimal]) -> Decimal:
    """Package clients are paid the period amount. Hourly clients keep the sum of their logs."""
    hourly = sum(
        (pay for cid, pay in log_pay_by_client.items() if cid not in package_dues),
        Decimal("0"),
    )
    return (hourly + sum(package_dues.values(), Decimal("0"))).quantize(Decimal("0.01"))


def package_flats_for_period(
    db: Session,
    va_id: UUID,
    client_ids: set[UUID],
    *,
    period_start: date | None = None,
    period_end: date | None = None,
    dates_by_client: dict[UUID, list[date]] | None = None,
) -> dict[UUID, Decimal]:
    """Package amount due in this window, by client. Time logs do not change the amount."""
    out: dict[UUID, Decimal] = {}
    for cid in client_ids:
        rate = get_approved_rate(db, va_id, cid)
        if not rate or rate.pay_type != PayType.package:
            continue
        freq = resolved_frequency(rate)
        if dates_by_client is not None and (period_start is None or period_end is None):
            due = package_amount_for_dates(rate.amount, freq, dates_by_client.get(cid, []))
        elif period_start is not None and period_end is not None:
            due = package_amount_for_window(rate.amount, freq, period_start, period_end)
        else:
            due = rate.amount if freq == "monthly" else split_biweekly(rate.amount)[0] + split_biweekly(rate.amount)[1]
        out[cid] = due
    return out
