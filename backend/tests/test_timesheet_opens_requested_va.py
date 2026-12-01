"""Opening a timesheet uses that timesheet's VA, even when several are submitted."""
import unittest
from datetime import date
from decimal import Decimal
from uuid import uuid4

from app.database import SessionLocal
from app.deps import CurrentUser
from app.models import (
    BillingType,
    Client,
    Currency,
    TimesheetStatus,
    TimesheetSubmission,
    User,
    UserRole,
    VA,
    WorkLog,
    WorkLogStatus,
)
from app.routers.payroll import calculate_payroll, list_timesheets, timesheet_entries
from app.schemas import PayrollRequest


class TimesheetOpensRequestedVaTests(unittest.TestCase):
    def test_each_timesheet_keeps_its_own_va_and_entries(self):
        db = SessionLocal()
        created = {"users": [], "vas": [], "logs": [], "sheets": [], "client": None}
        try:
            admin = db.query(User).filter(User.role == UserRole.admin).first()
            self.assertIsNotNone(admin)
            client = Client(name=f"Timesheet Client {uuid4().hex[:6]}", billing_type=BillingType.hourly, is_active=True)
            db.add(client)
            db.flush()
            created["client"] = client.id
            people = [
                ("Dave Cruz", "Dave roster check"),
                ("Ivory Dela Pena", "Ivory client recap"),
                ("Kyla Santos", "Kyla story edits"),
            ]
            rows = []
            for name, task in people:
                user = User(
                    email=f"{uuid4().hex[:8]}@example.com",
                    password_hash="x",
                    role=UserRole.va,
                    display_name=name,
                )
                db.add(user)
                db.flush()
                created["users"].append(user.id)
                va = VA(user_id=user.id, name=name, currency=Currency.USD, is_active=True)
                db.add(va)
                db.flush()
                created["vas"].append(va.id)
                log = WorkLog(
                    work_date=date(2026, 11, 18),
                    va_id=va.id,
                    client_id=client.id,
                    description_plain=task,
                    task_name=task,
                    hours=Decimal("4.00"),
                    va_rate=Decimal("4.50"),
                    va_pay=Decimal("18.00"),
                    status=WorkLogStatus.submitted,
                    source="manual",
                    entry_mode="duration",
                )
                db.add(log)
                db.flush()
                created["logs"].append(log.id)
                sheet = TimesheetSubmission(
                    va_id=va.id,
                    period_start=date(2026, 11, 16),
                    period_end=date(2026, 11, 30),
                    status=TimesheetStatus.submitted,
                )
                db.add(sheet)
                db.flush()
                created["sheets"].append(sheet.id)
                rows.append((name, task, va.id, sheet.id))
            db.commit()

            current = CurrentUser(admin)
            listed = list_timesheets(current, db, status_filter="submitted")
            by_id = {item.id: item for item in listed}
            for name, _task, va_id, sheet_id in rows:
                self.assertEqual(by_id[sheet_id].va_name, name)
                self.assertEqual(by_id[sheet_id].va_id, va_id)

            for name, task, va_id, sheet_id in rows:
                detail = timesheet_entries(
                    sheet_id, current, db, date(2026, 11, 16), date(2026, 11, 30),
                )
                self.assertEqual(detail["timesheet"].va_name, name)
                self.assertEqual(detail["timesheet"].va_id, va_id)
                descriptions = [entry["description"] for entry in detail["entries"]]
                self.assertEqual(descriptions, [task])
                for _other_name, other_task, _other_va, _other_sheet in rows:
                    if other_task != task:
                        self.assertNotIn(other_task, descriptions)

            payroll = calculate_payroll(
                PayrollRequest(period="custom", date_from=date(2026, 11, 16), date_to=date(2026, 11, 30)),
                current,
                db,
            )
            by_va = {item.va_id: item for item in payroll.vas}
            for name, _task, va_id, sheet_id in rows:
                self.assertEqual(by_va[va_id].va_name, name)
                self.assertEqual(by_va[va_id].timesheet_id, sheet_id)
        finally:
            db.rollback()
            if created["logs"]:
                db.query(WorkLog).filter(WorkLog.id.in_(created["logs"])).delete(synchronize_session=False)
            if created["sheets"]:
                db.query(TimesheetSubmission).filter(TimesheetSubmission.id.in_(created["sheets"])).delete(synchronize_session=False)
            if created["vas"]:
                db.query(VA).filter(VA.id.in_(created["vas"])).delete(synchronize_session=False)
            if created["users"]:
                db.query(User).filter(User.id.in_(created["users"])).delete(synchronize_session=False)
            if created["client"] is not None:
                db.query(Client).filter(Client.id == created["client"]).delete(synchronize_session=False)
            db.commit()
            db.close()


if __name__ == "__main__":
    unittest.main()
