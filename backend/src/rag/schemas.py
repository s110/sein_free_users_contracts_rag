"""Esquemas compartidos entre ingesta, retrieval, grafo y API."""

from __future__ import annotations

import unicodedata
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints


def normalize_text_filter(value: str) -> str:
    """Minúsculas, sin tildes, espacio simple.

    El MISMO tratamiento se aplica al indexar (`usuario_libre_norm`) y al
    filtrar, para que "lavanderia landeo" matchee
    "LAVANDERÍA INDUSTRIAL LANDEO S.A.C." sin exigirle tildes al usuario.
    """
    lowered = " ".join(value.split()).lower()
    decomposed = unicodedata.normalize("NFD", lowered)
    return "".join(c for c in decomposed if not unicodedata.combining(c))


class DocumentMeta(BaseModel):
    """Frontmatter YAML que emite ocr_pdf_markdown (campos relevantes al RAG)."""

    source_file: str
    source_hash: str
    created: str | None = None
    pages: int | None = None
    tipo: str | None = None  # contrato | adenda
    suministrador: str | None = None
    suministrador_code: str | None = None
    usuario_libre: str | None = None
    ruc_usuario_libre: str | None = None
    fecha_suscripcion: str | None = None
    source_url: str | None = None
    tags: list[str] = Field(default_factory=list)


class Chunk(BaseModel):
    """Unidad indexable: fragmento de texto + metadata heredada del documento."""

    chunk_id: str  # uuid5 determinístico: reingesta idéntica = mismos IDs
    doc_id: str  # relativo al vault, estable entre corridas
    chunk_index: int
    text: str
    section: str | None = None  # último header markdown visto
    page_start: int | None = None
    page_end: int | None = None
    meta: DocumentMeta


class RetrievedChunk(BaseModel):
    chunk_id: str
    doc_id: str
    text: str
    score: float
    section: str | None = None
    page_start: int | None = None
    page_end: int | None = None
    source_file: str
    tipo: str | None = None
    suministrador: str | None = None
    usuario_libre: str | None = None
    ruc_usuario_libre: str | None = None
    fecha_suscripcion: str | None = None
    source_url: str | None = None


class HistoryMessage(BaseModel):
    """Turno previo de la conversación. Acotado para que validar el cuerpo no
    sea un vector de DoS: el cliente reenvía el historial completo en cada
    pregunta y `list[dict]` sin límite permitía POSTear megabytes que pydantic
    materializaba entero antes de que nadie lo truncara."""

    role: Literal["user", "assistant"]
    content: str = Field(max_length=8000)


class ChatRequest(BaseModel):
    question: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)
    ]
    history: list[HistoryMessage] = Field(default_factory=list, max_length=50)
    # {"tipo": "contrato", ...}. Los filtros viajan al prompt del analizador:
    # sin tope, eran la vía para mandar al LLM casi 1 MB por petición con la
    # pregunta acotada a 4000 caracteres.
    filters: (
        dict[
            Annotated[str, StringConstraints(max_length=40)],
            Annotated[str, StringConstraints(max_length=200)],
        ]
        | None
    ) = Field(default=None, max_length=8)


class SourceRef(BaseModel):
    """Cita mostrada al usuario: [n] → documento/página."""

    n: int
    source_file: str
    doc_id: str
    section: str | None = None
    page_start: int | None = None
    page_end: int | None = None
    usuario_libre: str | None = None
    suministrador: str | None = None
    fecha_suscripcion: str | None = None
    tipo: str | None = None
    source_url: str | None = None
    snippet: str = ""


class ChatEvent(BaseModel):
    """Evento SSE hacia el frontend."""

    type: Literal["status", "sources", "token", "end", "error"]
    data: dict
