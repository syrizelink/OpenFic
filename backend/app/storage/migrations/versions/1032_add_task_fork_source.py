"""Add fork source metadata to tasks.

Revision ID: 1032
Revises: 1031
"""

from alembic import op
import sqlalchemy as sa


revision = "1032"
down_revision = "1031"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("tasks") as batch_op:
        batch_op.add_column(sa.Column("forked_from_task_id", sa.String(), nullable=True))
        batch_op.add_column(
            sa.Column("forked_from_task_title", sa.String(length=200), nullable=True)
        )
        batch_op.create_index("ix_tasks_forked_from_task_id", ["forked_from_task_id"])


def downgrade() -> None:
    with op.batch_alter_table("tasks") as batch_op:
        batch_op.drop_index("ix_tasks_forked_from_task_id")
        batch_op.drop_column("forked_from_task_title")
        batch_op.drop_column("forked_from_task_id")
