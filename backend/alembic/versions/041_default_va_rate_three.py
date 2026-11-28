"""Move a leftover company default of 75 to 3

Revision ID: 041
Revises: 040

Updates system_settings only when default_va_hourly_rate is still exactly 75.
Work logs, timesheets, and paid runs are left as they are.
"""
from typing import Sequence, Union

from alembic import op

revision: str = "041"
down_revision: Union[str, None] = "040"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Numeric compare so 75, 75.0, and 75.00 all match, and 75.01 or 750 do not.
SET_COMPANY_DEFAULT_FROM_75 = """
UPDATE system_settings
SET value = jsonb_set(value, '{default_va_hourly_rate}', '"3.00"'::jsonb, true)
WHERE key = 'company'
  AND value ? 'default_va_hourly_rate'
  AND (value->>'default_va_hourly_rate') ~ '^[0-9]+(\\.[0-9]+)?$'
  AND (value->>'default_va_hourly_rate')::numeric = 75
"""


def upgrade() -> None:
    op.execute(SET_COMPANY_DEFAULT_FROM_75)


def downgrade() -> None:
    # Leave 3 in place. Putting 75 back would restore the fill-in this revision removes.
    pass
