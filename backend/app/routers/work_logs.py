import csv
import io
import uuid as uuid_mod
from datetime import date
from decimal import Decimal
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile, status
from fastapi.responses import Response as FastResponse
from sqlalchemy.orm import Session, joinedload

from app.database import get_db
from app.deps import CurrentUser, require_admin, require_admin_or_auditor, get_current_user
from app.models import UserRole, VA, WorkLog, WorkLogAttachment, WorkLogRejection, WorkLogStatus
from app.schemas import WorkLogAttachmentResponse, WorkLogRejectRequest, WorkLogResponse, WorkLogUpdate
from app.services.log_rejection import clean_note, clean_reasons, needs_fixing_text, rejection_response
from app.services import storage
from app.services.log_display import log_task_name
from app.services.calculations import calculate_pay
from app.services.va_rates import approved_rate_amounts, pay_from_approved_rate
from app.services.work_log_entry import apply_work_log_timing
from app.services.images import ALLOWED_CONTENT_TYPES, optimize_image
from app.services.notifications import push, va_user_id
from app.services.pay_access import hide_team_money

router = APIRouter(prefix="/work-logs", tags=["work-logs"])

# Work-log proof attachments: any file type, capped so uploads don't hang/fail silently.
MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024


def _va_full_name(va: VA | None) -> str | None:
    if not va:
        return None
    display = (va.user.display_name.strip() if getattr(va, "user", None) and va.user.display_name else "")
    return display or va.name


def _serialize_log(log: WorkLog, redact_money: bool = False, amounts=None) -> WorkLogResponse:
    if redact_money or amounts is None:
        rate, pay = log.va_rate, log.va_pay
    else:
        rate, pay = pay_from_approved_rate(log, amounts)
    return WorkLogResponse(
        id=log.id,
        work_date=log.work_date,
        va_id=log.va_id,
        va_name=_va_full_name(log.va),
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
        va_rate=None if redact_money else rate,
        va_pay=None if redact_money else pay,
        notes=log.notes,
        review_reason=getattr(log, "review_reason", None),
        status=log.status,
        **rejection_response(log),
        invoice_id=log.invoice_id,
        project_id=log.project_id, project_name=log.project.name if getattr(log, "project", None) else None,
        task_id=log.task_id, task_title=log.task.title if getattr(log, "task", None) else None,
        task_name=log_task_name(log),
        clock_in_at=log.clock_in_at, clock_out_at=log.clock_out_at, source=log.source or "manual",
        payable_on=getattr(log, "payable_on", None),
        rolled_to_next_payroll=bool(getattr(log, "payable_on", None)),
        created_at=log.created_at,
        attachment_count=len(log.attachments) if getattr(log, "attachments", None) is not None else 0,
    )


@router.get("", response_model=list[WorkLogResponse], response_model_exclude_none=True)
def list_work_logs(
    current: Annotated[CurrentUser, Depends(require_admin_or_auditor)],
    db: Annotated[Session, Depends(get_db)],
    client_id: UUID | None = None,
    va_id: UUID | None = None,
    status_filter: WorkLogStatus | None = Query(None, alias="status"),
    date_from: date | None = None,
    date_to: date | None = None,
):
    redact = hide_team_money(current.role)
    logs = _query_logs(db, client_id, va_id, status_filter, date_from, date_to)
    amounts = None if redact else approved_rate_amounts(db, {log.va_id for log in logs})
    return [_serialize_log(log, redact, amounts) for log in logs]


def _query_logs(
    db: Session,
    client_id: UUID | None = None,
    va_id: UUID | None = None,
    status_filter: WorkLogStatus | None = None,
    date_from: date | None = None,
    date_to: date | None = None,
) -> list[WorkLog]:
    q = (
        db.query(WorkLog)
        .options(
            joinedload(WorkLog.va).joinedload(VA.user), joinedload(WorkLog.client), joinedload(WorkLog.sub_client),
            joinedload(WorkLog.project), joinedload(WorkLog.task), joinedload(WorkLog.attachments), joinedload(WorkLog.rejections),
        )
        .order_by(WorkLog.work_date.desc(), WorkLog.created_at.desc())
    )
    if client_id:
        q = q.filter(WorkLog.client_id == client_id)
    if va_id:
        q = q.filter(WorkLog.va_id == va_id)
    if status_filter:
        q = q.filter(WorkLog.status == status_filter)
    if date_from:
        q = q.filter(WorkLog.work_date >= date_from)
    if date_to:
        q = q.filter(WorkLog.work_date <= date_to)
    return q.all()


@router.get("/export/csv")
@router.get("/export")
def export_csv(
    _: Annotated[CurrentUser, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
    client_id: UUID | None = None,
    va_id: UUID | None = None,
    status_filter: WorkLogStatus | None = Query(None, alias="status"),
    date_from: date | None = None,
    date_to: date | None = None,
):
    rows = _query_logs(db, client_id, va_id, status_filter, date_from, date_to)
    amounts = approved_rate_amounts(db, {log.va_id for log in rows})
    logs = [_serialize_log(log, False, amounts) for log in rows]
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(["Date", "VA", "Client", "Sub-client", "Description", "Hours", "VA Rate", "VA Pay", "Status"])
    for log in logs:
        writer.writerow([
            log.work_date, log.va_name, log.client_name, log.sub_client_name or "",
            log.description_plain, log.hours, log.va_rate, log.va_pay, log.status.value,
        ])
    return Response(
        content=output.getvalue(),
        media_type="text/csv",
        headers={"Content-Disposition": "attachment; filename=work-logs.csv"},
    )


def _get_log(db: Session, log_id: UUID) -> WorkLog:
    log = (
        db.query(WorkLog)
        .options(
            joinedload(WorkLog.va).joinedload(VA.user), joinedload(WorkLog.client), joinedload(WorkLog.sub_client),
            joinedload(WorkLog.project), joinedload(WorkLog.task), joinedload(WorkLog.attachments), joinedload(WorkLog.rejections),
        )
        .filter(WorkLog.id == log_id)
        .first()
    )
    if not log:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Work log not found")
    return log


@router.patch("/{log_id}", response_model=WorkLogResponse, response_model_exclude_none=True)
def update_work_log(
    log_id: UUID,
    body: WorkLogUpdate,
    current: Annotated[CurrentUser, Depends(require_admin_or_auditor)],
    db: Annotated[Session, Depends(get_db)],
):
    if current.role == UserRole.va:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Admin access required")
    log = _get_log(db, log_id)
    data = body.model_dump(exclude_unset=True)
    # Auditors cannot touch money fields. A posted rate from anyone but an admin is dropped.
    data.pop("hourly_rate", None)
    if current.role != UserRole.admin:
        data.pop("va_rate", None)
    if hide_team_money(current.role):
        data.pop("va_rate", None)
        if "status" in data and data["status"] not in (WorkLogStatus.approved, WorkLogStatus.rejected, WorkLogStatus.submitted):
            raise HTTPException(403, "Auditor cannot set that status")

    for key in ("entry_mode", "duration_hours", "duration_minutes", "start_time", "end_time"):
        data.pop(key, None)
    for k, v in data.items():
        setattr(log, k, v)
    if log.status in (WorkLogStatus.approved, WorkLogStatus.rejected):
        log.review_reason = None

    timing_changed = apply_work_log_timing(db, log, body)
    rate_changed = body.va_rate is not None and current.role == UserRole.admin
    if timing_changed or rate_changed:
        rate = body.va_rate if rate_changed else log.va_rate
        if rate_changed:
            log.va_rate = rate
        log.va_pay = calculate_pay(log.hours, rate)

    if log.status == WorkLogStatus.approved:
        from app.services.work_log_review import hold_open_matches
        hold_open_matches(db, log)

    db.commit()
    log = _get_log(db, log.id)
    redact = hide_team_money(current.role)
    amounts = None if redact else approved_rate_amounts(db, [log.va_id])
    return _serialize_log(log, redact_money=redact, amounts=amounts)


@router.post("/{log_id}/approve", response_model=WorkLogResponse, response_model_exclude_none=True)
def approve_log(
    log_id: UUID,
    current: Annotated[CurrentUser, Depends(require_admin_or_auditor)],
    db: Annotated[Session, Depends(get_db)],
):
    result = update_work_log(log_id, WorkLogUpdate(status=WorkLogStatus.approved), current, db)
    push(db, [va_user_id(db, result.va_id)], "log", "✅ Your time log was approved",
         f"{result.client_name} · {result.work_date} · {result.hours} hrs is now approved.", "/va/time-log")
    return result


@router.post("/{log_id}/reject", response_model=WorkLogResponse, response_model_exclude_none=True)
def reject_log(
    log_id: UUID,
    body: WorkLogRejectRequest,
    current: Annotated[CurrentUser, Depends(require_admin_or_auditor)],
    db: Annotated[Session, Depends(get_db)],
):
    try:
        reasons = clean_reasons(body.reasons)
        note = clean_note(body.note)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    result = update_work_log(log_id, WorkLogUpdate(status=WorkLogStatus.rejected), current, db)
    name = " ".join(str(getattr(current.user, "display_name", None) or getattr(current.user, "email", None) or "Reviewer").split())
    db.add(WorkLogRejection(
        work_log_id=log_id,
        reasons=reasons,
        note=note,
        rejected_by=current.user.id,
        rejected_by_name=name,
    ))
    db.commit()
    label = needs_fixing_text(reasons, note)
    push(
        db,
        [va_user_id(db, result.va_id)],
        "log",
        "Your time log needs changes",
        f"{result.client_name}, {result.work_date}. {label}",
        "/va/time-log",
    )
    log = _get_log(db, log_id)
    redact = hide_team_money(current.role)
    amounts = None if redact else approved_rate_amounts(db, [log.va_id])
    return _serialize_log(log, redact_money=redact, amounts=amounts)


@router.delete("/{log_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_log(
    log_id: UUID,
    _: Annotated[CurrentUser, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
):
    log = db.query(WorkLog).filter(WorkLog.id == log_id).first()
    if not log:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Work log not found")
    if log.status == WorkLogStatus.invoiced:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Cannot delete invoiced entry")
    db.delete(log)
    db.commit()


@router.get("/{log_id}/attachments", response_model=list[WorkLogAttachmentResponse])
def list_attachments(
    log_id: UUID,
    current: Annotated[CurrentUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
):
    log = db.query(WorkLog).filter(WorkLog.id == log_id).first()
    if not log:
        raise HTTPException(404, "Work log not found")
    if current.role == UserRole.va and log.va_id != current.va_id:
        raise HTTPException(403, "Not your log")
    rows = db.query(WorkLogAttachment).filter(WorkLogAttachment.work_log_id == log_id).order_by(WorkLogAttachment.created_at).all()
    return rows


@router.post("/{log_id}/attachments", response_model=WorkLogAttachmentResponse, status_code=status.HTTP_201_CREATED)
async def upload_attachment(
    log_id: UUID,
    current: Annotated[CurrentUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
    file: UploadFile = File(...),
):
    log = db.query(WorkLog).filter(WorkLog.id == log_id).first()
    if not log:
        raise HTTPException(404, "Work log not found")
    if current.role == UserRole.va:
        if log.va_id != current.va_id:
            raise HTTPException(403, "Not your log")
        if log.status in (WorkLogStatus.approved, WorkLogStatus.invoiced):
            raise HTTPException(400, "Cannot attach to approved/invoiced logs")
    elif current.role not in (UserRole.admin, UserRole.auditor):
        raise HTTPException(403, "Forbidden")

    raw = await file.read()
    if not raw:
        raise HTTPException(400, "Empty file")
    if len(raw) > MAX_ATTACHMENT_BYTES:
        raise HTTPException(400, f"File is too large — keep attachments under {MAX_ATTACHMENT_BYTES // (1024 * 1024)} MB")

    filename = (file.filename or "attachment")[:255]
    ctype = (file.content_type or "application/octet-stream").lower()
    att_id = uuid_mod.uuid4()
    width = height = None
    data = raw
    stored_ctype = ctype

    # Optimize known images; store every other file as-is (PDF, docs, screenshots, etc.)
    is_image = ctype in ALLOWED_CONTENT_TYPES or ctype.startswith("image/")
    if is_image:
        try:
            opt = optimize_image(raw)
            data = opt["data"]
            stored_ctype = opt["content_type"]
            width = opt["width"]
            height = opt["height"]
            ext = opt["format"]
        except ValueError:
            # Unreadable "image/*" — keep original bytes so the upload still succeeds
            ext = (filename.rsplit(".", 1)[-1] if "." in filename else "bin")[:12]
    else:
        ext = (filename.rsplit(".", 1)[-1] if "." in filename else "bin")[:12]

    key = f"work-logs/{log_id}/{att_id}.{ext}"
    storage.save_bytes(key, data, stored_ctype)
    att = WorkLogAttachment(
        id=att_id,
        work_log_id=log_id,
        storage_key=key,
        filename=filename,
        content_type=stored_ctype,
        size_bytes=len(data),
        width=width,
        height=height,
        uploaded_by=current.user.id,
    )
    db.add(att)
    db.commit()
    db.refresh(att)
    return att


@router.get("/attachments/{attachment_id}/content")
def attachment_content(
    attachment_id: UUID,
    current: Annotated[CurrentUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
):
    att = db.query(WorkLogAttachment).options(joinedload(WorkLogAttachment.work_log)).filter(WorkLogAttachment.id == attachment_id).first()
    if not att:
        raise HTTPException(404, "Attachment not found")
    if current.role == UserRole.va and att.work_log.va_id != current.va_id:
        raise HTTPException(403, "Forbidden")
    data = storage.read_bytes(att.storage_key)
    if data is None:
        raise HTTPException(404, "File missing")
    return FastResponse(content=data, media_type=att.content_type)


@router.delete("/attachments/{attachment_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_attachment(
    attachment_id: UUID,
    current: Annotated[CurrentUser, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
):
    att = db.query(WorkLogAttachment).options(joinedload(WorkLogAttachment.work_log)).filter(WorkLogAttachment.id == attachment_id).first()
    if not att:
        raise HTTPException(404, "Attachment not found")
    if current.role == UserRole.va:
        if att.work_log.va_id != current.va_id or att.uploaded_by != current.user.id:
            raise HTTPException(403, "Forbidden")
        if att.work_log.status in (WorkLogStatus.approved, WorkLogStatus.invoiced):
            raise HTTPException(400, "Cannot delete from approved logs")
    elif current.role != UserRole.admin:
        raise HTTPException(403, "Forbidden")
    storage.delete(att.storage_key)
    db.delete(att)
    db.commit()
