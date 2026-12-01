"""A Project Manager's timesheet uses her worker row, including when an admin views as her."""
import unittest
from datetime import date
from decimal import Decimal
from uuid import uuid4

from fastapi.testclient import TestClient

from app.auth import create_access_token, create_token_payload, hash_password
from app.database import SessionLocal
from app.deps import CurrentUser
from app.main import app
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
from app.routers.payroll import calculate_payroll
from app.schemas import PayrollRequest


def _auth(user, va_id=None, impersonated_by=None):
    token = create_access_token(create_token_payload(user.id, user.role.value, va_id, impersonated_by=impersonated_by))
    return {"Authorization": f"Bearer {token}"}


class ProjectManagerTimesheetTests(unittest.TestCase):
    def setUp(self):
        self.db = SessionLocal()
        self.http = TestClient(app)
        self.user_ids = []
        self.extra_va_ids = []
        self.client_ids = []
        self.log_ids = []
        self.sheet_ids = []
        stamp = uuid4().hex[:8]
        self.admin = self._user(f"Jane {stamp}", UserRole.admin)
        self.admin_va = VA(user_id=self.admin.id, name="Jane", currency=Currency.PHP, is_active=True)
        self.db.add(self.admin_va)
        self.db.flush()
        self.lea = self._user(f"Lea Babe {stamp}", UserRole.auditor)
        self.lea.email = f"leyah-{stamp}@example.com"
        self.client = self._client(f"Lea Client {stamp}")
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        if self.sheet_ids:
            self.db.query(TimesheetSubmission).filter(TimesheetSubmission.id.in_(self.sheet_ids)).delete(synchronize_session=False)
        if self.log_ids:
            self.db.query(WorkLog).filter(WorkLog.id.in_(self.log_ids)).delete(synchronize_session=False)
        if self.client_ids:
            self.db.query(Client).filter(Client.id.in_(self.client_ids)).delete(synchronize_session=False)
        if self.user_ids:
            self.db.query(TimesheetSubmission).filter(
                TimesheetSubmission.va_id.in_(self.db.query(VA.id).filter(VA.user_id.in_(self.user_ids)))
            ).delete(synchronize_session=False)
            self.db.query(VA).filter(VA.user_id.in_(self.user_ids)).delete(synchronize_session=False)
            self.db.query(User).filter(User.id.in_(self.user_ids)).delete(synchronize_session=False)
        self.db.commit()
        self.db.close()

    def _user(self, name, role):
        user = User(
            email=f"{uuid4().hex[:8]}@example.com",
            password_hash=hash_password("test1234"),
            role=role,
            display_name=name,
            is_active=True,
        )
        self.db.add(user)
        self.db.flush()
        self.user_ids.append(user.id)
        return user

    def _client(self, name):
        row = Client(name=name, billing_type=BillingType.hourly, is_active=True)
        self.db.add(row)
        self.db.flush()
        self.client_ids.append(row.id)
        return row

    def _log(self, va):
        row = WorkLog(
            work_date=date(2026, 11, 18),
            va_id=va.id,
            client_id=self.client.id,
            description_plain="Lea client recap",
            task_name="Lea client recap",
            hours=Decimal("4.00"),
            va_rate=Decimal("3.50"),
            va_pay=Decimal("14.00"),
            status=WorkLogStatus.approved,
            source="manual",
            entry_mode="duration",
        )
        self.db.add(row)
        self.db.flush()
        self.log_ids.append(row.id)
        return row

    def test_view_as_uses_the_project_manager_profile_not_the_admin(self):
        existing = VA(user_id=self.lea.id, name="Lea Babe", currency=Currency.PHP, is_active=True)
        self.db.add(existing)
        self.db.commit()

        viewed = self.http.post(f"/auth/impersonate/{self.lea.id}", headers=_auth(self.admin, self.admin_va.id))
        self.assertEqual(viewed.status_code, 200, viewed.text)
        self.assertEqual(viewed.json()["va_id"], str(existing.id))
        self.assertNotEqual(viewed.json()["va_id"], str(self.admin_va.id))
        self.db.expire_all()
        self.assertEqual(self.db.query(VA).filter(VA.user_id == self.lea.id).count(), 1)

        submitted = self.http.post(
            "/va/timesheets/submit",
            headers={"Authorization": f"Bearer {viewed.json()['access_token']}"},
            json={"date_from": "2026-11-16", "date_to": "2026-11-30"},
        )
        self.assertEqual(submitted.status_code, 201, submitted.text)
        self.sheet_ids.append(submitted.json()["id"])
        self.assertEqual(submitted.json()["va_id"], str(existing.id))
        self.assertNotIn("Worker profile not found", submitted.text)

    def test_view_as_token_without_a_profile_id_still_submits_as_her(self):
        existing = VA(user_id=self.lea.id, name="Lea Babe", currency=Currency.PHP, is_active=True)
        self.db.add(existing)
        self.db.commit()
        # An older view-as token carried the person, but no worker id.
        headers = _auth(self.lea, None, impersonated_by=self.admin.id)
        submitted = self.http.post(
            "/va/timesheets/submit",
            headers=headers,
            json={"date_from": "2026-11-16", "date_to": "2026-11-30"},
        )
        self.assertEqual(submitted.status_code, 201, submitted.text)
        self.sheet_ids.append(submitted.json()["id"])
        self.assertEqual(submitted.json()["va_id"], str(existing.id))

    def test_her_november_half_shows_on_the_payroll_card(self):
        existing = VA(user_id=self.lea.id, name="Lea Babe", currency=Currency.PHP, is_active=True)
        self.db.add(existing)
        self.db.flush()
        self._log(existing)
        early = TimesheetSubmission(
            va_id=existing.id,
            period_start=date(2026, 11, 15),
            period_end=date(2026, 11, 29),
            status=TimesheetStatus.submitted,
        )
        self.db.add(early)
        self.db.commit()
        self.sheet_ids.append(early.id)

        payroll = calculate_payroll(
            PayrollRequest(period="custom", date_from=date(2026, 11, 16), date_to=date(2026, 11, 30)),
            CurrentUser(self.admin),
            self.db,
        )
        card = next(item for item in payroll.vas if item.va_id == existing.id)
        self.assertEqual(card.va_name, self.lea.display_name)
        self.assertEqual(card.role_label, "Project Manager")
        self.assertTrue(card.timesheet_submitted)
        self.assertEqual(card.timesheet_status, "submitted")
        self.assertEqual(card.timesheet_id, early.id)
