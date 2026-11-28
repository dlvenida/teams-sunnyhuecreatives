"""A missing My Rates approval cannot be saved or paid as a company default.

Old logs that still hold $75 stay in the database. Admins see a warning.
Project Managers do not see the amounts.
"""
import importlib.util
import unittest
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.orm.attributes import flag_modified

from app.auth import create_access_token, create_token_payload, hash_password
from app.database import SessionLocal
from app.main import app
from app.models import (
    BillingType,
    Client,
    ClientApprovalStatus,
    ClientVARole,
    ClockStatus,
    Currency,
    PayType,
    RateStatus,
    SystemSetting,
    TimesheetStatus,
    TimesheetSubmission,
    User,
    UserRole,
    VA,
    VARate,
    WorkLog,
    WorkLogStatus,
)
from app.services.va_rates import RATE_NOT_APPROVED_MESSAGE, stored_rate_warning


def _auth(user, va_id=None):
    token = create_access_token(create_token_payload(user.id, user.role.value, va_id))
    return {"Authorization": f"Bearer {token}"}


def _migration_sql() -> str:
    path = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "041_default_va_rate_three.py"
    spec = importlib.util.spec_from_file_location("mig041", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.SET_COMPANY_DEFAULT_FROM_75


class WarningTextTests(unittest.TestCase):
    def test_messages_cover_75_and_a_mismatch_without_dashes(self):
        self.assertIsNone(stored_rate_warning(Decimal("4.50"), ("hourly", Decimal("4.50"))))
        legacy = stored_rate_warning(Decimal("75.00"), ("hourly", Decimal("4.50")))
        self.assertIn("$75.00", legacy)
        self.assertIn("$4.50", legacy)
        self.assertNotIn("\u2014", legacy)
        self.assertNotIn("\u2013", legacy)
        bare = stored_rate_warning(Decimal("75"), None)
        self.assertIn("no approved rate", bare)
        other = stored_rate_warning(Decimal("10.00"), ("hourly", Decimal("4.50")))
        self.assertIn("$10.00", other)
        self.assertIsNone(stored_rate_warning(Decimal("10.00"), None))


class CompanyDefaultMigrationTests(unittest.TestCase):
    def test_only_an_exact_75_company_default_becomes_3(self):
        db = SessionLocal()
        row = db.query(SystemSetting).filter(SystemSetting.key == "company").first()
        created = row is None
        original = None if created else dict(row.value or {})
        try:
            if created:
                row = SystemSetting(key="company", value={"default_va_hourly_rate": "75.00"})
                db.add(row)
            else:
                row.value = {**original, "default_va_hourly_rate": "75.00"}
                flag_modified(row, "value")
            db.commit()
            db.execute(text(_migration_sql()))
            db.commit()
            db.refresh(row)
            self.assertEqual(row.value["default_va_hourly_rate"], "3.00")

            for kept in ("4.50", "750", "75.01", "3.00"):
                row.value = {**row.value, "default_va_hourly_rate": kept}
                flag_modified(row, "value")
                db.commit()
                db.execute(text(_migration_sql()))
                db.commit()
                db.refresh(row)
                self.assertEqual(row.value["default_va_hourly_rate"], kept)

            row.value = {**row.value, "default_va_hourly_rate": "75"}
            flag_modified(row, "value")
            db.commit()
            db.execute(text(_migration_sql()))
            db.commit()
            db.refresh(row)
            self.assertEqual(row.value["default_va_hourly_rate"], "3.00")
        finally:
            if created:
                db.query(SystemSetting).filter(SystemSetting.key == "company").delete()
            elif original is not None:
                row.value = original
                flag_modified(row, "value")
            db.commit()
            db.close()


class UnapprovedRateTests(unittest.TestCase):
    def setUp(self):
        self.db = SessionLocal()
        self.client = TestClient(app)
        self.user_ids = []
        self.client_ids = []
        self.log_ids = []
        self.sheet_ids = []
        stamp = uuid4().hex[:8]
        self.admin = self._staff(f"Jane {stamp}", UserRole.admin)
        self.pm = self._staff(f"Leah {stamp}", UserRole.auditor)
        self.va_user, self.va = self._va(f"Ivory {stamp}")
        self.customer = self._customer(f"Morgan {stamp}")
        self.db.add(ClientVARole(client_id=self.customer.id, va_id=self.va.id, role="General VA"))
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        if self.sheet_ids:
            self.db.query(TimesheetSubmission).filter(TimesheetSubmission.id.in_(self.sheet_ids)).delete(synchronize_session=False)
        if self.log_ids:
            self.db.query(WorkLog).filter(WorkLog.id.in_(self.log_ids)).delete(synchronize_session=False)
        if self.client_ids or self.user_ids:
            from app.models import TimeClockEntry
            self.db.query(TimeClockEntry).filter(TimeClockEntry.va_id == self.va.id).delete(synchronize_session=False)
        if self.client_ids:
            self.db.query(VARate).filter(VARate.client_id.in_(self.client_ids)).delete(synchronize_session=False)
            self.db.query(ClientVARole).filter(ClientVARole.client_id.in_(self.client_ids)).delete(synchronize_session=False)
            self.db.query(Client).filter(Client.id.in_(self.client_ids)).delete(synchronize_session=False)
        if self.user_ids:
            self.db.query(VA).filter(VA.user_id.in_(self.user_ids)).delete(synchronize_session=False)
            self.db.query(User).filter(User.id.in_(self.user_ids)).delete(synchronize_session=False)
        self.db.commit()
        self.db.close()

    def _staff(self, name, role):
        user = User(email=f"{uuid4().hex[:8]}@example.com", password_hash=hash_password("test1234"), role=role, display_name=name, is_active=True)
        self.db.add(user)
        self.db.flush()
        self.user_ids.append(user.id)
        return user

    def _va(self, name):
        user = self._staff(name, UserRole.va)
        va = VA(user_id=user.id, name=name, currency=Currency.USD, is_active=True)
        self.db.add(va)
        self.db.flush()
        return user, va

    def _customer(self, name):
        row = Client(
            name=name,
            billing_type=BillingType.hourly,
            default_rate=Decimal("75.00"),
            is_active=True,
            approval_status=ClientApprovalStatus.approved,
        )
        self.db.add(row)
        self.db.flush()
        self.client_ids.append(row.id)
        return row

    def _approve(self, amount="4.50"):
        rate = VARate(
            va_id=self.va.id,
            client_id=self.customer.id,
            pay_type=PayType.hourly,
            currency=Currency.USD,
            amount=Decimal(amount),
            status=RateStatus.approved,
            reviewed_at=datetime(2026, 11, 1, tzinfo=timezone.utc),
        )
        self.db.add(rate)
        self.db.commit()
        return rate

    def _log_body(self, **extra):
        body = {
            "work_date": "2026-11-04",
            "client_id": str(self.customer.id),
            "task_name": "Inbox triage",
            "description_plain": "Sorted the inbox",
            "entry_mode": "duration",
            "duration_hours": 1,
            "duration_minutes": 0,
        }
        body.update(extra)
        return body

    def test_manual_log_without_a_rate_is_refused_and_a_posted_75_is_ignored(self):
        blocked = self.client.post("/va/work-logs", headers=_auth(self.va_user, self.va.id), json=self._log_body(va_rate="75.00"))
        self.assertEqual(blocked.status_code, 400, blocked.text)
        self.assertEqual(blocked.json()["detail"], RATE_NOT_APPROVED_MESSAGE)
        self.assertEqual(self.db.query(WorkLog).filter(WorkLog.va_id == self.va.id).count(), 0)

        self._approve("4.50")
        saved = self.client.post("/va/work-logs", headers=_auth(self.va_user, self.va.id), json=self._log_body(va_rate="75.00", hourly_rate="75"))
        self.assertEqual(saved.status_code, 201, saved.text)
        body = saved.json()
        self.log_ids.append(body["id"])
        self.assertEqual(body["va_rate"], "4.50")
        self.assertEqual(body["va_pay"], "4.50")
        row = self.db.query(WorkLog).filter(WorkLog.id == body["id"]).one()
        self.assertEqual(row.va_rate, Decimal("4.50"))

    def test_clock_out_without_a_rate_keeps_the_open_session(self):
        headers = _auth(self.va_user, self.va.id)
        started = self.client.post("/time-clock/clock-in", headers=headers, json={"client_id": str(self.customer.id)})
        self.assertEqual(started.status_code, 201, started.text)
        entry_id = started.json()["id"]
        blocked = self.client.post("/time-clock/clock-out", headers=headers, json={
            "create_work_log": True,
            "client_id": str(self.customer.id),
            "task_name": "Inbox triage",
            "description": "Sorted the inbox",
        })
        self.assertEqual(blocked.status_code, 400, blocked.text)
        self.assertEqual(blocked.json()["detail"], RATE_NOT_APPROVED_MESSAGE)
        self.db.expire_all()
        from app.models import TimeClockEntry
        entry = self.db.query(TimeClockEntry).filter(TimeClockEntry.id == entry_id).one()
        status = entry.status.value if hasattr(entry.status, "value") else str(entry.status)
        self.assertEqual(status, ClockStatus.running.value)
        self.assertIsNone(entry.clock_out)
        self.assertIsNone(entry.work_log_id)
        self.assertEqual(self.db.query(WorkLog).filter(WorkLog.va_id == self.va.id).count(), 0)

        self._approve("3.30")
        entry.clock_in = datetime.now(timezone.utc) - timedelta(minutes=30)
        self.db.commit()
        done = self.client.post("/time-clock/clock-out", headers=headers, json={
            "create_work_log": True,
            "client_id": str(self.customer.id),
            "task_name": "Inbox triage",
            "description": "Sorted the inbox",
        })
        self.assertEqual(done.status_code, 200, done.text)
        self.db.expire_all()
        log = self.db.query(WorkLog).filter(WorkLog.va_id == self.va.id).one()
        self.log_ids.append(log.id)
        self.assertEqual(log.va_rate, Decimal("3.30"))
        self.assertNotEqual(log.va_rate, Decimal("75.00"))
        self.assertEqual(log.source, "clock")

    def test_va_cannot_approve_or_edit_her_own_rate(self):
        headers = _auth(self.va_user, self.va.id)
        submitted = self.client.post("/va-rates/mine", headers=headers, json={
            "client_id": str(self.customer.id),
            "pay_type": "hourly",
            "currency": "USD",
            "amount": "4.50",
            "status": "approved",
        })
        self.assertEqual(submitted.status_code, 201, submitted.text)
        self.assertEqual(submitted.json()["status"], "pending")
        rate_id = submitted.json()["id"]
        approved = self.client.post(f"/va-rates/{rate_id}/approve", headers=headers)
        self.assertEqual(approved.status_code, 403, approved.text)
        self.db.expire_all()
        self.assertEqual(self.db.query(VARate).filter(VARate.id == rate_id).one().status, RateStatus.pending)

        self._approve("4.50")
        created = self.client.post("/va/work-logs", headers=headers, json=self._log_body())
        self.assertEqual(created.status_code, 201, created.text)
        log_id = created.json()["id"]
        self.log_ids.append(log_id)
        edited = self.client.patch(f"/va/work-logs/{log_id}", headers=headers, json={
            "description_plain": "Updated note",
            "va_rate": "75.00",
            "hourly_rate": "75.00",
            "va_pay": "75.00",
        })
        self.assertEqual(edited.status_code, 200, edited.text)
        self.assertEqual(edited.json()["description_plain"], "Updated note")
        self.assertEqual(edited.json()["va_rate"], "4.50")
        self.db.expire_all()
        row = self.db.query(WorkLog).filter(WorkLog.id == log_id).one()
        self.assertEqual(row.va_rate, Decimal("4.50"))
        self.assertEqual(row.description_plain, "Updated note")

        staff_edit = self.client.patch(f"/work-logs/{log_id}", headers=headers, json={"va_rate": "75.00", "description_plain": "Stolen"})
        self.assertEqual(staff_edit.status_code, 403, staff_edit.text)
        self.db.expire_all()
        self.assertEqual(self.db.query(WorkLog).filter(WorkLog.id == log_id).one().va_rate, Decimal("4.50"))

    def test_admin_sees_an_old_75_warning_and_a_pm_sees_no_money(self):
        self._approve("4.50")
        old = WorkLog(
            work_date=date(2026, 11, 4),
            va_id=self.va.id,
            client_id=self.customer.id,
            description_plain="Saved before the rate was read again",
            hours=Decimal("2.00"),
            va_rate=Decimal("75.00"),
            va_pay=Decimal("150.00"),
            status=WorkLogStatus.approved,
            source="manual",
            entry_mode="duration",
            task_name="Inbox triage",
        )
        self.db.add(old)
        self.db.flush()
        self.log_ids.append(old.id)
        sheet = TimesheetSubmission(
            va_id=self.va.id,
            period_start=date(2026, 11, 1),
            period_end=date(2026, 11, 15),
            status=TimesheetStatus.submitted,
        )
        self.db.add(sheet)
        self.db.commit()
        self.sheet_ids.append(sheet.id)
        stored_rate = old.va_rate

        admin_sheet = self.client.get(f"/payroll/timesheets/{sheet.id}/entries", headers=_auth(self.admin))
        self.assertEqual(admin_sheet.status_code, 200, admin_sheet.text)
        warning = admin_sheet.json()["entries"][0]["rate_warning"]
        self.assertIn("$75.00", warning)
        self.assertIn("$4.50", warning)

        pm_sheet = self.client.get(f"/payroll/timesheets/{sheet.id}/entries", headers=_auth(self.pm))
        self.assertEqual(pm_sheet.status_code, 200, pm_sheet.text)
        pm_entry = pm_sheet.json()["entries"][0]
        self.assertNotIn("rate_warning", pm_entry)
        self.assertNotIn("va_rate", pm_entry)
        self.assertNotIn("va_pay", pm_entry)
        self.assertNotIn("75.00", pm_sheet.text)

        window = {"va_id": str(self.va.id), "period": "custom", "date_from": "2026-11-01", "date_to": "2026-11-15"}
        admin_pay = self.client.post("/payroll/calculate", headers=_auth(self.admin), json=window)
        self.assertEqual(admin_pay.status_code, 200, admin_pay.text)
        pay_entry = admin_pay.json()["vas"][0]["entries"][0]
        self.assertIn("$75.00", pay_entry["rate_warning"])
        self.assertEqual(pay_entry["rate"], "4.50")

        pm_pay = self.client.post("/payroll/calculate", headers=_auth(self.pm), json=window)
        self.assertEqual(pm_pay.status_code, 200, pm_pay.text)
        hidden = pm_pay.json()
        self.assertIsNone(hidden.get("total_usd"))
        pm_row = hidden["vas"][0]["entries"][0]
        self.assertNotIn("rate", pm_row)
        self.assertNotIn("pay", pm_row)
        self.assertNotIn("rate_warning", pm_row)
        self.assertNotIn("75.00", pm_pay.text)
        self.assertNotIn("4.50", pm_pay.text)

        self.db.expire_all()
        self.assertEqual(self.db.query(WorkLog).filter(WorkLog.id == old.id).one().va_rate, stored_rate)
