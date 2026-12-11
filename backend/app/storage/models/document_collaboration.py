"""Durable Yjs identity and binary state for Markdown documents (note, world_entry, character)."""

from sqlalchemy import Column, LargeBinary
from sqlmodel import Field, SQLModel

from app.core.ids import generate_id


class DocumentCollaboration(SQLModel, table=True):
    __tablename__ = "document_collaboration"

    entity_type: str = Field(primary_key=True)
    entity_id: str = Field(primary_key=True)
    epoch: str = Field(default_factory=generate_id)
    state: bytes | None = Field(
        default=None, sa_column=Column(LargeBinary, nullable=True)
    )
    version: int = Field(default=0)
