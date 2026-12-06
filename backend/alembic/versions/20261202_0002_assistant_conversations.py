"""Assistant conversations stored per user and case, so they follow the user across browsers."""

import sqlalchemy as sa
from alembic import op

revision = "20261202_0002"
down_revision = "20260930_0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # The initial revision builds every table from the current models, so a fresh database already has it.
    if sa.inspect(op.get_bind()).has_table("assistant_conversations"):
        return
    op.create_table(
        "assistant_conversations",
        sa.Column("id", sa.String(64), primary_key=True),
        sa.Column("owner", sa.String(128), nullable=False),
        sa.Column("analysis_id", sa.String(36), sa.ForeignKey("analyses.id"), nullable=False),
        sa.Column("title", sa.String(200), nullable=False),
        sa.Column("messages", sa.JSON(), nullable=False),
        sa.Column("draft", sa.Text(), nullable=False, server_default=""),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
    )
    op.create_index("ix_assistant_conversations_owner", "assistant_conversations", ["owner"])
    op.create_index("ix_assistant_conversations_analysis_id", "assistant_conversations", ["analysis_id"])


def downgrade() -> None:
    op.drop_index("ix_assistant_conversations_analysis_id", table_name="assistant_conversations")
    op.drop_index("ix_assistant_conversations_owner", table_name="assistant_conversations")
    op.drop_table("assistant_conversations")
