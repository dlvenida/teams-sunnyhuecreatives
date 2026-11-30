"""This Month follows Asia/Manila, including at the December boundary."""
import unittest
from datetime import date
from unittest.mock import patch

from app.routers.payroll import _period
from app.schemas import PayrollRequest


class PayrollMonthTimezoneTests(unittest.TestCase):
    def test_december_1_manila_is_december_even_while_utc_is_still_november(self):
        # 12:34 AM on Dec 1 in Manila is 4:34 PM on Nov 30 in UTC.
        with patch("app.routers.payroll.manila_today", return_value=date(2026, 12, 1)):
            start, end = _period(PayrollRequest(period="this_month"))
            previous_start, previous_end = _period(PayrollRequest(period="last_month"))
        self.assertEqual((start, end), (date(2026, 12, 1), date(2026, 12, 31)))
        self.assertEqual((previous_start, previous_end), (date(2026, 11, 1), date(2026, 11, 30)))
