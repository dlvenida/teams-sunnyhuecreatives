"""The worker row behind a person's own hours, timesheet, and payslip.

Virtual Assistants are created with one. Project Managers and Admins get one
so they can log time too. View-as has to use the person being viewed, never
the admin who opened the view.
"""
from uuid import UUID

from sqlalchemy.orm import Session

from app.models import Currency, User, UserRole, VA


def worker_profile_for(db: Session, user: User, token_va_id: UUID | None = None, *, create: bool = False) -> VA | None:
    """Return this person's worker row.

    A token va id is used only when it belongs to this user. Project Managers
    and Admins get a row on demand when create is set, the same way sign-in does.
    """
    if token_va_id is not None:
        owned = db.query(VA).filter(VA.id == token_va_id, VA.user_id == user.id).first()
        if owned:
            return owned
    existing = db.query(VA).filter(VA.user_id == user.id).first()
    if existing or not create:
        return existing
    if user.role not in (UserRole.admin, UserRole.auditor):
        return None
    name = (user.display_name or user.email.split("@")[0]).strip() or "Team member"
    created = VA(user_id=user.id, name=name, currency=Currency.PHP, is_active=True)
    db.add(created)
    db.commit()
    db.refresh(created)
    return created
