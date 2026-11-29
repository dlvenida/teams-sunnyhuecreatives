"""Hourly pay is labeled with the approved rate currency, not the person's profile.

A PHP profile must not turn a $3.50 rate into pesos. A PHP rate stays pesos.
Changing currency does not change the amount or any paid run.
"""
import unittest
from datetime import date, datetime, timezone
from decimal import Decimal
from uuid import uuid4

from fastapi.testclient import TestClient

from app.auth import create_access_token, create_token_payload, hash_password
from app.database import SessionLocal
from app.main import app
from app.models import (
    BillingType,
    Client,
    ClientApprovalStatus,
    Currency,
    PayType,
    RateStatus,
    User,
    UserRole,
    VA,
    VARate,
    WorkLog,
    WorkLogStatus,
)


def _auth(user, va_id=None):
    token = create_access_token(create_token_payload(user.id, user.role.value, va_id))
    return {"Authorization": f"Bearer {token}"}


class RateCurrencyTests(unittest.TestCase):
    def setUp(self):
        self.db = SessionLocal()
        self.http = TestClient(app)
        self.user_ids = []
        self.client_ids = []
        self.log_ids = []
        stamp = uuid4().hex[:8]
        self.admin = self._user(f"Jane {stamp}", UserRole.admin)
        self.pm = self._user(f"Leah {stamp}", UserRole.auditor)
        self.francis_user, self.francis = self._va(f"Francis {stamp}", Currency.PHP)
        self.php_user, self.php_va = self._va(f"Mara {stamp}", Currency.PHP)
        self.lindsey = self._client(f"Lindsey {stamp}")
        self.php_client = self._client(f"Local {stamp}")
        self._rate(self.francis, self.lindsey, Currency.USD, Decimal("3.50"))
        self._rate(self.php_va, self.php_client, Currency.PHP, Decimal("120.00"))
        self._hours(self.francis, self.lindsey, Decimal("1.25"), Decimal("4.38"))
        self._hours(self.php_va, self.php_client, Decimal("2.00"), Decimal("240.00"))
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        if self.log_ids:
            self.db.query(WorkLog).filter(WorkLog.id.in_(self.log_ids)).delete(synchronize_session=False)
        if self.client_ids:
            self.db.query(VARate).filter(VARate.client_id.in_(self.client_ids)).delete(synchronize_session=False)
            self.db.query(Client).filter(Client.id.in_(self.client_ids)).delete(synchronize_session=False)
        if self.user_ids:
            self.db.query(VA).filter(VA.user_id.in_(self.user_ids)).delete(synchronize_session=False)
            self.db.query(User).filter(User.id.in_(self.user_ids)).delete(synchronize_session=False)
        self.db.commit()
        self.db.close()

    def _user(self, name, role):
        user = User(email=f"{uuid4().hex[:8]}@example.com", password_hash=hash_password("test1234"), role=role, display_name=name, is_active=True)
        self.db.add(user)
        self.db.flush()
        self.user_ids.append(user.id)
        return user

    def _va(self, name, currency):
        user = self._user(name, UserRole.va)
        va = VA(user_id=user.id, name=name, currency=currency, is_active=True)
        self.db.add(va)
        self.db.flush()
        return user, va

    def _client(self, name):
        row = Client(name=name, billing_type=BillingType.hourly, is_active=True, approval_status=ClientApprovalStatus.approved)
        self.db.add(row)
        self.db.flush()
        self.client_ids.append(row.id)
        return row

    def _rate(self, va, client, currency, amount):
        self.db.add(VARate(
            va_id=va.id,
            client_id=client.id,
            pay_type=PayType.hourly,
            currency=currency,
            amount=amount,
            status=RateStatus.approved,
            reviewed_at=datetime(2026, 11, 1, tzinfo=timezone.utc),
        ))

    def _hours(self, va, client, hours, pay):
        row = WorkLog(
            work_date=date(2026, 11, 11),
            va_id=va.id,
            client_id=client.id,
            description_plain="Client work",
            task_name="Inbox",
            hours=hours,
            va_rate=Decimal("3.50") if va.id == self.francis.id else Decimal("120.00"),
            va_pay=pay,
            status=WorkLogStatus.approved,
            source="manual",
            entry_mode="duration",
        )
        self.db.add(row)
        self.db.flush()
        self.log_ids.append(row.id)

    def _payroll(self, user, va):
        return self.http.post(
            "/payroll/calculate",
            headers=_auth(user),
            json={"va_id": str(va.id), "period": "custom", "date_from": "2026-11-09", "date_to": "2026-11-29"},
        )

    def test_php_profile_with_a_usd_rate_is_shown_in_dollars(self):
        self.assertEqual(self.francis.currency, Currency.PHP)
        response = self._payroll(self.admin, self.francis)
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        person = body["vas"][0]
        self.assertEqual(person["currency"], "USD")
        entry = person["entries"][0]
        self.assertEqual(entry["currency"], "USD")
        self.assertEqual(entry["rate"], "3.50")
        self.assertEqual(entry["pay"], "4.38")
        client = person["by_client"][0]
        self.assertEqual(client["currency"], "USD")
        self.assertEqual(body["total_usd"], "4.38")
        self.assertEqual(Decimal(body["total_php"]), Decimal("0"))
        self.db.expire_all()
        self.assertEqual(self.db.query(VA).filter(VA.id == self.francis.id).one().currency, Currency.PHP)

    def test_a_php_rate_stays_in_pesos_and_a_pm_sees_no_money(self):
        response = self._payroll(self.admin, self.php_va)
        self.assertEqual(response.status_code, 200, response.text)
        person = response.json()["vas"][0]
        self.assertEqual(person["currency"], "PHP")
        self.assertEqual(person["entries"][0]["currency"], "PHP")
        self.assertEqual(person["entries"][0]["rate"], "120.00")
        self.assertEqual(response.json()["total_php"], "240.00")

        hidden = self._payroll(self.pm, self.php_va)
        self.assertEqual(hidden.status_code, 200, hidden.text)
        row = hidden.json()["vas"][0]["entries"][0]
        self.assertNotIn("currency", row)
        self.assertNotIn("rate", row)
        self.assertNotIn("pay", row)
        self.assertNotIn("120.00", hidden.text)
        self.assertNotIn("3.50", hidden.text)

    def test_admin_can_switch_a_rate_to_usd_without_changing_the_amount(self):
        rate = self.db.query(VARate).filter(VARate.va_id == self.francis.id, VARate.client_id == self.lindsey.id).one()
        rate.currency = Currency.PHP
        self.db.commit()
        switched = self.http.patch(
            f"/va-rates/{rate.id}",
            headers=_auth(self.admin),
            json={"currency": "USD"},
        )
        self.assertEqual(switched.status_code, 200, switched.text)
        self.assertEqual(switched.json()["currency"], "USD")
        self.assertEqual(switched.json()["amount"], "3.50")
        denied = self.http.patch(
            f"/va-rates/{rate.id}",
            headers=_auth(self.francis_user, self.francis.id),
            json={"currency": "PHP"},
        )
        self.assertEqual(denied.status_code, 403, denied.text)
        self.db.expire_all()
        saved = self.db.query(VARate).filter(VARate.id == rate.id).one()
        self.assertEqual(saved.currency, Currency.USD)
        self.assertEqual(saved.amount, Decimal("3.50"))

    def test_earnings_use_the_rate_currency(self):
        response = self.http.get(
            "/va/earnings",
            headers=_auth(self.francis_user, self.francis.id),
            params={"date_from": "2026-11-09", "date_to": "2026-11-29"},
        )
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["currency"], "USD")
        self.assertEqual(body["by_client"][0]["currency"], "USD")
        self.assertEqual(body["entries"][0]["currency"], "USD")
        self.assertEqual(body["entries"][0]["rate"], "3.50")
