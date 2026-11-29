from calendar import monthrange
from datetime import date, time
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import and_, or_
from sqlalchemy.orm import Session, joinedload

from app.database import get_db
from app.deps import CurrentUser, get_current_user, require_va
from app.models import (
    Client,
    ClientApprovalStatus,
    PayrollRun,
    SubClient,
    TimesheetStatus,
    TimesheetSubmission,
    UserRole,
    VA,
    WorkLog,
    WorkLogStatus,
)
from app.schemas import ClientResponse, SubClientResponse, TimesheetSubmissionResponse, TimesheetSubmitRequest, VAWorkLogUpdate
from app.schemas import WorkLogCreate, WorkLogResponse
from app.services.billing import get_week_period
from app.services.payroll_calendar import period_lookup_keys, snap_payroll_period
from app.services.notifications import push
from app.services.package_overrides import effective_package_amount, load_overrides
from app.services.va_rates import (
    approved_rate_amounts,
    combine_period_pay,
    RATE_NOT_APPROVED_MESSAGE,
    get_approved_rate,
    own_month_pay,
    package_flats_for_period,
    package_period_amounts,
    pay_from_approved_rate,
    rate_currency,
    resolve_log_pay,
)
from app.services.work_log_entry import apply_work_log_timing, resolve_timing
from app.services.va_scope import ensure_va_scope, is_va, load_va_scope
from app.services.log_rejection import rejection_response
from app.services.work_log_overlap import assert_no_time_overlap

router = APIRouter(prefix="/va", tags=["va"])

BILLABLE = [WorkLogStatus.approved, WorkLogStatus.invoiced]


def _serialize_log(log: WorkLog, amounts=None) -> WorkLogResponse:
    rate, pay = (log.va_rate, log.va_pay) if amounts is None else pay_from_approved_rate(log, amounts)
    return WorkLogResponse(
        id=log.id,
        work_date=log.work_date,
        va_id=log.va_id,
        va_name=log.va.name if log.va else None,
        client_id=log.client_id,
        client_name=log.client.name if log.client else None,
        sub_client_id=log.sub_client_id,
        sub_client_name=log.sub_client.name if log.sub_client else None,
        description_lexical=log.description_lexical,
        description_plain=log.description_plain,
        entry_mode=getattr(log, "entry_mode", None) or "range",
        start_time=log.start_time,
        end_time=log.end_time,
        hours=log.hours,
        va_rate=rate,
        va_pay=pay,
        notes=log.notes,
        review_reason=getattr(log, "review_reason", None),
        status=log.status,
        **rejection_response(log),
        invoice_id=log.invoice_id,
        project_id=log.project_id, project_name=log.project.name if getattr(log, "project", None) else None,
        task_id=log.task_id, task_title=log.task.title if getattr(log, "task", None) else None,
        task_name=(log.task_name or "").strip() or (log.task.title if getattr(log, "task", None) else None),
        clock_in_at=log.clock_in_at, clock_out_at=log.clock_out_at, source=log.source or "manual",
        payable_on=getattr(log, "payable_on", None),
        rolled_to_next_payroll=bool(getattr(log, "payable_on", None)),
        created_at=log.created_at,
        attachment_count=len(log.attachments) if getattr(log, "attachments", None) is not None else 0,
    )


@router.get("/clients", response_model=list[ClientResponse])
def list_clients_for_va(
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
):
    q = db.query(Client).filter(Client.is_active == True, Client.approval_status == ClientApprovalStatus.approved)
    if is_va(current):
        scope = load_va_scope(db, current.va_id)
        if not scope.client_ids:
            return []
        q = q.filter(Client.id.in_(scope.client_ids))
    return q.order_by(Client.name).all()


@router.get("/my-clients")
def my_assigned_clients(
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
):
    """Clients ASSIGNED to this VA (from their tasks and time logs) — the VA Clients tab."""
    from decimal import Decimal
    from app.models import ClientVARole, Project, Task, TaskStatus, WorkLogStatus

    tasks = db.query(Task).filter(Task.assignee_va_id == current.va_id).all()
    logs = db.query(WorkLog).filter(WorkLog.va_id == current.va_id).all()
    billable = [l for l in logs if l.status in (WorkLogStatus.approved, WorkLogStatus.invoiced)]
    role_rows = db.query(ClientVARole).filter(ClientVARole.va_id == current.va_id).all()
    role_by_client = {str(r.client_id): r.role for r in role_rows}
    client_ids: list = []
    for src in ([t.client_id for t in tasks] + [l.client_id for l in logs] + [r.client_id for r in role_rows]):
        if src and src not in client_ids:
            client_ids.append(src)
    rows = []
    for cid in client_ids:
        c_tasks = [t for t in tasks if t.client_id == cid]
        c_logs = [l for l in logs if l.client_id == cid]
        b_logs = [l for l in billable if l.client_id == cid]
        client_obj = (c_tasks[0].client if c_tasks else None) or (c_logs[0].client if c_logs else None)
        if not client_obj:
            from app.models import Client
            client_obj = db.query(Client).filter(Client.id == cid).first()
        if not client_obj:
            continue
        project_ids = {t.project_id for t in c_tasks if t.project_id} | {l.project_id for l in c_logs if l.project_id}
        projects = []
        for pid in project_ids:
            p = db.query(Project).filter(Project.id == pid).first()
            if p:
                p_tasks = [t for t in c_tasks if t.project_id == pid]
                projects.append({"id": str(p.id), "name": p.name, "color": p.color, "status": p.status.value if hasattr(p.status, "value") else str(p.status), "task_total": len(p_tasks), "task_done": len([t for t in p_tasks if t.status == TaskStatus.done])})
        sub_names = sorted({l.sub_client.name for l in c_logs if l.sub_client})
        role = role_by_client.get(str(cid))
        rows.append({
            "client_id": str(cid), "name": client_obj.name,
            "billing_type": client_obj.billing_type.value if hasattr(client_obj.billing_type, "value") else str(client_obj.billing_type),
            "is_active": bool(client_obj.is_active),
            "role": role,
            "has_explicit_role": role is not None,
            "total_tasks": len(c_tasks),
            "open_tasks": len([t for t in c_tasks if t.status != TaskStatus.done]),
            "done_tasks": len([t for t in c_tasks if t.status == TaskStatus.done]),
            "overdue_tasks": len([t for t in c_tasks if t.status != TaskStatus.done and t.due_date and str(t.due_date) < str(__import__("datetime").date.today())]),
            "hours": str(sum((l.hours for l in b_logs), Decimal("0"))),
            "pending_hours": str(sum((l.hours for l in c_logs if l.status == WorkLogStatus.submitted), Decimal("0"))),
            "logs": len(c_logs),
            "last_log_date": str(max((l.work_date for l in c_logs), default=None)) if c_logs else None,
            "next_due": str(min((t.due_date for t in c_tasks if t.status != TaskStatus.done and t.due_date), default=None)) if any(t.due_date for t in c_tasks if t.status != TaskStatus.done) else None,
            "sub_clients": sub_names,
            "projects": projects,
            "tasks": [{"id": str(t.id), "title": t.title, "status": t.status.value if hasattr(t.status, "value") else str(t.status), "priority": t.priority.value if hasattr(t.priority, "value") else str(t.priority), "due_date": str(t.due_date) if t.due_date else None, "project_name": t.project.name if t.project else None} for t in sorted(c_tasks, key=lambda x: (x.due_date or __import__("datetime").date.max))[:10]],
        })
    rows.sort(key=lambda r: r["name"].lower())
    return rows


@router.put("/my-clients/{client_id}/role")
def set_my_client_role(
    client_id: UUID,
    body: dict,
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
):
    """VA sets or updates their own role for a specific client."""
    from app.models import Client, ClientVARole

    if not db.query(Client).filter(Client.id == client_id).first():
        raise HTTPException(status_code=404, detail="Client not found")
    role = str(body.get("role") or "").strip() or "General VA"
    if len(role) > 255:
        raise HTTPException(status_code=400, detail="Role is too long")
    row = (
        db.query(ClientVARole)
        .filter(ClientVARole.client_id == client_id, ClientVARole.va_id == current.va_id)
        .first()
    )
    if row:
        row.role = role
    else:
        row = ClientVARole(client_id=client_id, va_id=current.va_id, role=role)
        db.add(row)
    db.commit()
    db.refresh(row)
    return {"client_id": str(client_id), "role": row.role, "has_explicit_role": True}


@router.get("/sub-clients", response_model=list[SubClientResponse])
def list_sub_clients_for_va(
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
    client_id: str | None = None,
):
    q = db.query(SubClient).filter(SubClient.is_active == True)
    if is_va(current):
        scope = load_va_scope(db, current.va_id)
        if not scope.client_ids:
            return []
        q = q.filter(SubClient.client_id.in_(scope.client_ids))
    if client_id:
        q = q.filter(SubClient.client_id == client_id)
    return q.order_by(SubClient.name).all()


@router.get("/me")
def get_va_profile(
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
):
    va = db.query(VA).filter(VA.id == current.va_id).first()
    if not va:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="VA not found")
    return {"id": va.id, "name": va.name, "currency": va.currency, "email": current.user.email}


@router.get("/work-logs", response_model=list[WorkLogResponse])
def list_my_work_logs(
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
):
    logs = (
        db.query(WorkLog)
        .options(joinedload(WorkLog.client), joinedload(WorkLog.sub_client), joinedload(WorkLog.va), joinedload(WorkLog.project), joinedload(WorkLog.task), joinedload(WorkLog.attachments), joinedload(WorkLog.rejections))
        .filter(WorkLog.va_id == current.va_id)
        .order_by(WorkLog.work_date.desc(), WorkLog.created_at.desc())
        .all()
    )
    amounts = approved_rate_amounts(db, [current.va_id])
    return [_serialize_log(log, amounts) for log in logs]


def _my_log_or_404(db: Session, log_id: UUID, va_id):
    log = (
        db.query(WorkLog)
        .options(joinedload(WorkLog.client), joinedload(WorkLog.sub_client), joinedload(WorkLog.va), joinedload(WorkLog.project), joinedload(WorkLog.task), joinedload(WorkLog.rejections))
        .filter(WorkLog.id == log_id, WorkLog.va_id == va_id)
        .first()
    )
    if not log:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Work log not found")
    return log


@router.patch("/work-logs/{log_id}", response_model=WorkLogResponse)
def update_my_work_log(log_id: UUID, body: VAWorkLogUpdate, current: Annotated[CurrentUser, Depends(require_va)], db: Annotated[Session, Depends(get_db)]):
    """VA can edit their own log while it is still submitted/rejected (not approved/invoiced)."""
    from app.services.payroll_calendar import resolve_payable_on, va_cannot_edit_log

    log = _my_log_or_404(db, log_id, current.va_id)
    if log.status in (WorkLogStatus.approved, WorkLogStatus.invoiced):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Approved/invoiced logs can only be edited by an admin")
    if va_cannot_edit_log(db, current.va_id, log.work_date, getattr(log, "payable_on", None)):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="This entry is in an approved timesheet and is locked. Add a new late entry instead — it will roll to the next payroll.",
        )
    data = body.model_dump(exclude_unset=True)
    for key in ("entry_mode", "duration_hours", "duration_minutes", "start_time", "end_time", "va_rate", "va_pay", "hourly_rate", "status"):
        data.pop(key, None)
    timing_fields = body.model_fields_set & {"entry_mode", "start_time", "end_time", "duration_hours", "duration_minutes", "work_date"}
    if timing_fields and get_approved_rate(db, current.va_id, data.get("client_id", log.client_id)) is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=RATE_NOT_APPROVED_MESSAGE)
    if is_va(current) and ("client_id" in data or "project_id" in data):
        ensure_va_scope(
            db,
            current.va_id,
            data.get("client_id", log.client_id),
            data.get("project_id", log.project_id),
        )
    for k, v in data.items():
        setattr(log, k, v)
    was_rejected = log.status == WorkLogStatus.rejected
    if apply_work_log_timing(db, log, body):
        rate, pay, _ = resolve_log_pay(db, current.va_id, log.client_id, log.hours)
        log.va_rate = rate
        log.va_pay = pay
        log.payable_on = resolve_payable_on(db, current.va_id, log.work_date)
    if was_rejected:
        log.status = WorkLogStatus.submitted
    db.commit()
    db.refresh(log)
    amounts = approved_rate_amounts(db, [current.va_id])
    return _serialize_log(_my_log_or_404(db, log.id, current.va_id), amounts)


@router.delete("/work-logs/{log_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_my_work_log(log_id: UUID, current: Annotated[CurrentUser, Depends(require_va)], db: Annotated[Session, Depends(get_db)]):
    from app.services.payroll_calendar import va_cannot_edit_log

    log = _my_log_or_404(db, log_id, current.va_id)
    if log.status in (WorkLogStatus.approved, WorkLogStatus.invoiced):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Approved/invoiced logs cannot be deleted")
    if va_cannot_edit_log(db, current.va_id, log.work_date, getattr(log, "payable_on", None)):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="This entry is in an approved timesheet and cannot be deleted")
    db.delete(log)
    db.commit()


def _positive_rate(raw) -> Decimal | None:
    if raw is None or raw == "":
        return None
    try:
        rate = Decimal(str(raw))
    except Exception:
        return None
    return rate if rate > 0 else None


@router.get("/usd-php-rate")
def my_usd_php_rate(current: Annotated[CurrentUser, Depends(require_va)], db: Annotated[Session, Depends(get_db)]):
    """The admin's USD to PHP rate, and nothing else. The VA's estimate stays in the browser."""
    from app.routers.settings import _get_settings

    rate = _positive_rate(_get_settings(db).get("usd_php_rate"))
    if rate is None:
        latest = (
            db.query(PayrollRun.usd_php_rate)
            .filter(PayrollRun.usd_php_rate.isnot(None), PayrollRun.usd_php_rate > 0)
            .order_by(PayrollRun.paid_at.desc())
            .first()
        )
        rate = _positive_rate(latest[0] if latest else None)
    return {"usd_php_rate": str(rate) if rate is not None else None}


@router.get("/month-pay")
def my_month_pay(
    current: Annotated[CurrentUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
    va_id: UUID | None = None,
):
    """This month and the current pay period.

    A VA always receives her own totals. An admin may ask for one VA. A project
    manager never receives pay.
    """
    if current.role == UserRole.auditor:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Pay is not available for Project Managers.")
    if current.role == UserRole.va:
        if not current.va_id:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Pay is only available on your own dashboard.")
        return own_month_pay(db, current.va_id)
    if current.role != UserRole.admin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Pay is only available on your own dashboard.")
    if va_id is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Choose a VA.")
    va = db.query(VA).filter(VA.id == va_id, VA.is_active.is_(True)).first()
    if va is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="VA not found")
    return own_month_pay(db, va.id)


@router.get("/earnings")
def my_earnings(
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
    date_from: date | None = None,
    date_to: date | None = None,
):
    """VA earnings: This Week / Month / All Time + optional custom range. Approved (+invoiced) only."""
    today = date.today()
    week_start, week_end = get_week_period("this_week")
    month_start = date(today.year, today.month, 1)
    month_end = date(today.year, today.month, monthrange(today.year, today.month)[1])

    logs = (
        db.query(WorkLog)
        .options(
            joinedload(WorkLog.client),
            joinedload(WorkLog.va),
            joinedload(WorkLog.project),
            joinedload(WorkLog.task),
        )
        .filter(WorkLog.va_id == current.va_id, WorkLog.status.in_(BILLABLE))
        .order_by(WorkLog.work_date.desc())
        .all()
    )
    va = (
        db.query(VA)
        .options(joinedload(VA.user))
        .filter(VA.id == current.va_id)
        .first()
    )
    currency = va.currency.value if va else "USD"
    full_name = (
        (va.user.display_name.strip() if va and va.user and va.user.display_name else "")
        or (va.name if va else None)
    )
    # This VA only. A stored $75 is the company default from before the rate was approved.
    rate_amounts = approved_rate_amounts(db, [current.va_id])

    def _line_pay(log):
        return pay_from_approved_rate(log, rate_amounts)

    def _client_currency(client_id) -> str:
        return rate_currency(rate_amounts.get((current.va_id, client_id))) or currency

    def _agreed_currency(codes: set[str]) -> str:
        cleaned = {code for code in codes if code}
        if len(cleaned) == 1:
            return cleaned.pop()
        return currency

    def _package_dues(start: date, end: date) -> dict:
        saved = load_overrides(db, {current.va_id}, start, end)
        dues: dict = {}
        for cid, _name, calculated, _rate_currency in package_period_amounts(db, current.va_id, start, end):
            row = saved.get((current.va_id, cid))
            effective, _skipped, _adjusted = effective_package_amount(
                calculated,
                skipped=bool(row.skipped) if row else False,
                amount=row.amount if row else None,
                deduction=row.deduction if row else None,
            )
            dues[cid] = effective
        return dues

    def period_stats(start: date | None, end: date | None):
        subset = [l for l in logs if (start is None or l.work_date >= start) and (end is None or l.work_date <= end)]
        hours = sum((l.hours for l in subset), Decimal("0"))
        log_pay: dict = {}
        for log in subset:
            _rate, pay = _line_pay(log)
            log_pay[log.client_id] = log_pay.get(log.client_id, Decimal("0")) + pay
        if start is None or end is None:
            dates_by_client: dict = {}
            for log in subset:
                dates_by_client.setdefault(log.client_id, []).append(log.work_date)
            flats = package_flats_for_period(db, current.va_id, set(log_pay), dates_by_client=dates_by_client)
            earned = combine_period_pay(flats, log_pay)
        else:
            dues = _package_dues(start, end)
            earned = combine_period_pay(dues, log_pay)
        codes = {_client_currency(log.client_id) for log in subset}
        return {
            "hours": str(hours),
            "earned": str(earned),
            "entries": len(subset),
            "currency": _agreed_currency(codes),
        }

    # A Manila midnight saved via UTC is one day early (Nov 1 becomes Oct 31).
    if date_from and date_to:
        date_from, date_to = snap_payroll_period(date_from, date_to)
    range_start, range_end = date_from, date_to
    range_logs = [l for l in logs if (range_start is None or l.work_date >= range_start) and (range_end is None or l.work_date <= range_end)]
    by_client_map: dict = {}
    for l in range_logs:
        key = str(l.client_id)
        row = by_client_map.setdefault(
            key,
            {"client_id": key, "client_name": l.client.name if l.client else "Client", "hours": Decimal("0"), "earned": Decimal("0"), "pay_type": "hourly", "currency": _client_currency(l.client_id), "status": "Approved"},
        )
        _rate, pay = _line_pay(l)
        row["hours"] += l.hours
        row["earned"] += pay
    if range_start is None or range_end is None:
        range_dates: dict = {}
        for log in range_logs:
            range_dates.setdefault(log.client_id, []).append(log.work_date)
        range_flats = package_flats_for_period(db, current.va_id, {UUID(k) for k in by_client_map}, dates_by_client=range_dates)
        for cid, flat in range_flats.items():
            key = str(cid)
            if key in by_client_map:
                by_client_map[key]["earned"] = flat
                by_client_map[key]["pay_type"] = "package"
                rate = get_approved_rate(db, current.va_id, cid)
                if rate:
                    by_client_map[key]["currency"] = rate.currency.value
    else:
        saved = load_overrides(db, {current.va_id}, range_start, range_end)
        for cid, name, flat, package_currency in package_period_amounts(db, current.va_id, range_start, range_end):
            override = saved.get((current.va_id, cid))
            effective, _skipped, _adjusted = effective_package_amount(
                flat,
                skipped=bool(override.skipped) if override else False,
                amount=override.amount if override else None,
                deduction=override.deduction if override else None,
            )
            key = str(cid)
            row = by_client_map.setdefault(
                key,
                {"client_id": key, "client_name": name, "hours": Decimal("0"), "earned": Decimal("0"), "pay_type": "package", "currency": currency, "status": "Approved"},
            )
            row["client_name"] = name
            row["earned"] = effective
            row["pay_type"] = "package"
            row["currency"] = package_currency

    by_client = [
        {**r, "hours": str(r["hours"]), "earned": str(r["earned"])}
        for r in sorted(by_client_map.values(), key=lambda x: x["client_name"].lower())
    ]

    entries = []
    for l in sorted(range_logs, key=lambda x: (x.work_date, x.start_time or time.min)):
        rate, pay = _line_pay(l)
        entries.append(
        {
            "id": str(l.id),
            "work_date": str(l.work_date),
            "client_name": l.client.name if l.client else "Client",
            "description": l.description_plain or "",
            "hours": str(l.hours),
            "rate": str(rate),
            "pay": str(pay),
            "currency": _client_currency(l.client_id),
            "project_name": l.project.name if getattr(l, "project", None) else None,
            "task_title": l.task.title if getattr(l, "task", None) else None,
            "task_name": (l.task_name or "").strip() or (l.task.title if getattr(l, "task", None) else None),
            "source": l.source or "manual",
        }
        )

    from app.routers.settings import _get_settings
    company_name = _get_settings(db).get("company_name") or "Sunny Hue Creatives"

    agreed = _agreed_currency({row["currency"] for row in by_client})
    return {
        "currency": agreed,
        "va_name": full_name,
        "company_name": company_name,
        "this_week": period_stats(week_start, week_end),
        "this_month": period_stats(month_start, month_end),
        "all_time": period_stats(None, None),
        "range": period_stats(range_start, range_end) if (date_from or date_to) else None,
        "by_client": by_client,
        "entries": entries,
        "date_from": str(date_from) if date_from else None,
        "date_to": str(date_to) if date_to else None,
    }


@router.get("/payroll-history")
def my_payroll_history(
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
    year: int | None = None,
):
    """Full-year payroll history for the logged-in VA, grouped by month for the UI.

    Paid rows come from payroll runs. Unpaid rows are timesheets that have been
    submitted/reviewed but not yet marked paid for that period.
    """
    y = year or date.today().year
    year_start = date(y, 1, 1)
    year_end = date(y, 12, 31)

    runs = (
        db.query(PayrollRun)
        .filter(
            PayrollRun.va_id == current.va_id,
            PayrollRun.period_end >= year_start,
            PayrollRun.period_start <= year_end,
        )
        .order_by(PayrollRun.period_end.desc(), PayrollRun.paid_at.desc())
        .all()
    )
    paid_keys = {snap_payroll_period(r.period_start, r.period_end) for r in runs}

    sheets = (
        db.query(TimesheetSubmission)
        .filter(
            TimesheetSubmission.va_id == current.va_id,
            TimesheetSubmission.period_end >= year_start,
            TimesheetSubmission.period_start <= year_end,
        )
        .order_by(TimesheetSubmission.period_end.desc())
        .all()
    )

    entries: list[dict] = []
    for r in runs:
        pay = Decimal(str(r.total_pay))
        currency = (r.currency or "USD").upper()
        rate = Decimal(str(r.usd_php_rate)) if r.usd_php_rate and r.usd_php_rate > 0 else None
        if currency == "PHP":
            php_amount = pay
            usd_amount = None
        elif rate:
            php_amount = (pay * rate).quantize(Decimal("0.01"))
            usd_amount = pay
        else:
            php_amount = None
            usd_amount = pay if currency == "USD" else None
        shown_start, shown_end = snap_payroll_period(r.period_start, r.period_end)
        entries.append({
            "id": str(r.id),
            "kind": "paid",
            "status": "paid",
            "period_start": str(shown_start),
            "period_end": str(shown_end),
            "paid_at": r.paid_at.isoformat() if r.paid_at else None,
            "total_hours": str(r.total_hours),
            "total_pay": str(r.total_pay),
            "currency": currency,
            "usd_php_rate": str(rate) if rate else None,
            "php_amount": str(php_amount) if php_amount is not None else None,
            "usd_amount": str(usd_amount) if usd_amount is not None else None,
            "method": r.method,
            "month_key": f"{shown_end.year}-{shown_end.month:02d}",
            "month_label": shown_end.strftime("%B %Y"),
        })

    for s in sheets:
        shown_start, shown_end = snap_payroll_period(s.period_start, s.period_end)
        if (shown_start, shown_end) in paid_keys:
            continue
        status_val = s.status.value if hasattr(s.status, "value") else str(s.status)
        sheet_hours = (
            db.query(WorkLog)
            .filter(
                WorkLog.va_id == current.va_id,
                WorkLog.work_date >= shown_start,
                WorkLog.work_date <= shown_end,
                WorkLog.status.in_(BILLABLE + [WorkLogStatus.submitted]),
            )
            .all()
        )
        hours_sum = sum((l.hours for l in sheet_hours), Decimal("0"))
        entries.append({
            "id": str(s.id),
            "kind": "timesheet",
            "status": "unpaid",
            "timesheet_status": status_val,
            "period_start": str(shown_start),
            "period_end": str(shown_end),
            "paid_at": None,
            "total_hours": str(hours_sum),
            "total_pay": None,
            "currency": None,
            "usd_php_rate": None,
            "php_amount": None,
            "usd_amount": None,
            "method": None,
            "month_key": f"{shown_end.year}-{shown_end.month:02d}",
            "month_label": shown_end.strftime("%B %Y"),
        })

    # Sort newest period first
    entries.sort(key=lambda e: (e["period_end"], e["period_start"]), reverse=True)

    months: dict[str, dict] = {}
    for e in entries:
        bucket = months.setdefault(
            e["month_key"],
            {"month_key": e["month_key"], "month_label": e["month_label"], "entries": []},
        )
        bucket["entries"].append(e)

    month_list = sorted(months.values(), key=lambda m: m["month_key"], reverse=True)

    return {
        "year": y,
        "months": month_list,
        "total_paid_php": str(
            sum(
                (Decimal(e["php_amount"]) for e in entries if e["status"] == "paid" and e.get("php_amount")),
                Decimal("0"),
            )
        ),
        "paid_count": len([e for e in entries if e["status"] == "paid"]),
        "unpaid_count": len([e for e in entries if e["status"] == "unpaid"]),
    }


@router.post("/work-logs", response_model=WorkLogResponse, status_code=status.HTTP_201_CREATED)
def submit_work_log(
    body: WorkLogCreate,
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
):
    from app.services.payroll_calendar import resolve_payable_on

    entry_mode, hours, start_time, end_time = resolve_timing(
        entry_mode=body.entry_mode,
        start_time=body.start_time,
        end_time=body.end_time,
        duration_hours=body.duration_hours,
        duration_minutes=body.duration_minutes,
    )
    if entry_mode == "range":
        assert_no_time_overlap(
            db,
            va_id=current.va_id,
            work_date=body.work_date,
            start_time=start_time,
            end_time=end_time,
        )
    if is_va(current):
        ensure_va_scope(db, current.va_id, body.client_id, body.project_id)
    rate, pay, _ = resolve_log_pay(db, current.va_id, body.client_id, hours)
    payable_on = resolve_payable_on(db, current.va_id, body.work_date)
    task_name = (body.task_name or "").strip() or None
    if not task_name and body.task_id:
        from app.models import Task
        linked = db.query(Task).filter(Task.id == body.task_id).first()
        if linked and linked.title:
            task_name = linked.title.strip()

    log = WorkLog(
        work_date=body.work_date,
        va_id=current.va_id,
        client_id=body.client_id,
        sub_client_id=body.sub_client_id,
        project_id=body.project_id,
        task_id=body.task_id,
        task_name=task_name,
        description_lexical=body.description_lexical,
        description_plain=body.description_plain,
        entry_mode=entry_mode,
        start_time=start_time,
        end_time=end_time,
        hours=hours,
        va_rate=rate,
        va_pay=pay,
        notes=body.notes,
        status=WorkLogStatus.submitted,
        payable_on=payable_on,
    )
    db.add(log)
    db.flush()
    from app.services.work_log_review import hold_open_matches
    hold_open_matches(db, log)
    db.commit()
    db.refresh(log)
    log = (
        db.query(WorkLog)
        .options(joinedload(WorkLog.client), joinedload(WorkLog.sub_client), joinedload(WorkLog.va), joinedload(WorkLog.project), joinedload(WorkLog.task))
        .filter(WorkLog.id == log.id)
        .first()
    )

    # Routine time logs are not sent to Admin or Project Manager.
    return _serialize_log(log, approved_rate_amounts(db, [current.va_id]))


@router.get("/timesheets", response_model=list[TimesheetSubmissionResponse])
def list_my_timesheets(
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
    date_from: date | None = None,
    date_to: date | None = None,
):
    q = db.query(TimesheetSubmission).filter(TimesheetSubmission.va_id == current.va_id)
    if date_from and date_to:
        keys = period_lookup_keys(date_from, date_to)
        q = q.filter(or_(*[
            and_(TimesheetSubmission.period_start == start, TimesheetSubmission.period_end == end)
            for start, end in keys
        ]))
    from app.services.payroll_calendar import filter_logs_in_pay_period

    rows = q.order_by(TimesheetSubmission.submitted_at.desc()).limit(50).all()
    va = db.query(VA).filter(VA.id == current.va_id).first()
    out = []
    for r in rows:
        shown_start, shown_end = snap_payroll_period(r.period_start, r.period_end)
        logs = filter_logs_in_pay_period(
            db.query(WorkLog).filter(
                WorkLog.va_id == r.va_id,
                WorkLog.status.in_(BILLABLE + [WorkLogStatus.submitted]),
            ),
            shown_start,
            shown_end,
        ).all()
        out.append(
            TimesheetSubmissionResponse(
                id=r.id,
                va_id=r.va_id,
                va_name=va.name if va else None,
                period_start=shown_start,
                period_end=shown_end,
                status=r.status.value if hasattr(r.status, "value") else str(r.status),
                notes=r.notes,
                review_note=r.review_note,
                submitted_at=r.submitted_at,
                reviewed_at=r.reviewed_at,
                entry_count=len(logs),
                total_hours=sum((l.hours for l in logs), Decimal("0")),
            )
        )
    return out


@router.post("/timesheets/submit", response_model=TimesheetSubmissionResponse, status_code=status.HTTP_201_CREATED)
def submit_timesheet(
    body: TimesheetSubmitRequest,
    current: Annotated[CurrentUser, Depends(require_va)],
    db: Annotated[Session, Depends(get_db)],
):
    from app.services.payroll_calendar import filter_logs_in_pay_period

    if body.date_to < body.date_from:
        raise HTTPException(status_code=400, detail="date_to must be on or after date_from")
    body.date_from, body.date_to = snap_payroll_period(body.date_from, body.date_to)
    keys = period_lookup_keys(body.date_from, body.date_to)

    existing = (
        db.query(TimesheetSubmission)
        .filter(
            TimesheetSubmission.va_id == current.va_id,
            or_(*[
                and_(TimesheetSubmission.period_start == start, TimesheetSubmission.period_end == end)
                for start, end in keys
            ]),
        )
        .first()
    )
    if existing and existing.status == TimesheetStatus.reviewed:
        raise HTTPException(
            status_code=400,
            detail="This timesheet was already approved and is locked. You cannot resubmit it. "
            "Late entries for dates in this period will roll over to the next payroll.",
        )
    # Also lock if payroll was already marked paid for this exact period
    from app.models import PayrollRun
    if db.query(PayrollRun).filter(
        PayrollRun.va_id == current.va_id,
        or_(*[
            and_(PayrollRun.period_start == start, PayrollRun.period_end == end)
            for start, end in keys
        ]),
    ).first():
        raise HTTPException(status_code=400, detail="Payroll for this period was already paid — timesheet is locked.")

    if existing:
        existing.period_start = body.date_from
        existing.period_end = body.date_to
        existing.notes = body.notes
        existing.status = TimesheetStatus.submitted
        existing.review_note = None
        existing.reviewed_at = None
        existing.reviewed_by = None
        db.commit()
        db.refresh(existing)
        row = existing
    else:
        row = TimesheetSubmission(
            va_id=current.va_id,
            period_start=body.date_from,
            period_end=body.date_to,
            notes=body.notes,
            status=TimesheetStatus.submitted,
        )
        db.add(row)
        db.commit()
        db.refresh(row)

    va = (
        db.query(VA)
        .options(joinedload(VA.user))
        .filter(VA.id == current.va_id)
        .first()
    )
    logs = filter_logs_in_pay_period(
        db.query(WorkLog).filter(
            WorkLog.va_id == current.va_id,
            WorkLog.status.in_(BILLABLE + [WorkLogStatus.submitted]),
        ),
        body.date_from,
        body.date_to,
    ).all()
    hours = sum((l.hours for l in logs), Decimal("0"))
    shown = ((va.name if va and va.name else "") or (va.user.display_name if va and va.user and va.user.display_name else "")).strip()
    va_first = shown.split()[0] if shown else "A VA"
    from app.config import settings as _settings
    from app.models import User as _User, UserRole as _UserRole
    from app.services.notification_mail import send_notification_email
    from app.services.notifications import first_name_of, possessive_pronoun
    pronoun = possessive_pronoun(va.user if va else None)
    staff = db.query(_User).filter(
        _User.role.in_([_UserRole.admin, _UserRole.auditor]),
        _User.is_active.is_(True),
    ).all()
    period_line = f"{body.date_from} to {body.date_to}. {hours} hrs, {len(logs)} entries."
    review_path = f"/admin/payroll?timesheet={row.id}"
    review_url = f"{_settings.app_url.rstrip('/')}{review_path}"
    for person in staff:
        if person.id == current.user.id:
            continue
        first = first_name_of(person)
        title = f"Hi {first}, {va_first} submitted {pronoun} timesheet"
        push(db, [person.id], "log", title, period_line, review_path)
        if person.email:
            try:
                send_notification_email(
                    person.email,
                    title,
                    title,
                    [period_line],
                    review_url,
                    "Review the timesheet",
                    "timesheet_submitted",
                )
            except Exception:
                pass
    return TimesheetSubmissionResponse(
        id=row.id,
        va_id=row.va_id,
        va_name=va.name if va else None,
        period_start=row.period_start,
        period_end=row.period_end,
        status=row.status.value if hasattr(row.status, "value") else str(row.status),
        notes=row.notes,
        review_note=row.review_note,
        submitted_at=row.submitted_at,
        reviewed_at=row.reviewed_at,
        entry_count=len(logs),
        total_hours=hours,
    )
