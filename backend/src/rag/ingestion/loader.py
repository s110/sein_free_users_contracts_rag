"""Carga de .md producidos por ocr_pdf_markdown: frontmatter YAML + cuerpo.

El contrato de datos con el pipeline OCR es el frontmatter: `source_hash`
(SHA-256 del PDF origen) es la clave de idempotencia para indexado
incremental, y los campos Osinergmin (ruc_usuario_libre, suministrador,
fecha_suscripcion, tipo) se vuelven payload filtrable en Qdrant.
"""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from pathlib import Path

import yaml

from ..schemas import DocumentMeta

log = logging.getLogger("rag.ingestion")

SKIP_DIRS = {".ocr", ".obsidian", ".git", ".trash"}


@dataclass
class LoadedDocument:
    doc_id: str  # ruta relativa al vault, sin extensión
    path: Path
    meta: DocumentMeta
    body: str


# El mismo SafeLoader sobre libyaml: cada ingesta relee el frontmatter de todo el
# vault, y el parser en Python se llevaba tres segundos y medio de los seis.
_SafeLoader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)


class _LoaderSinFechas(_SafeLoader):
    """SafeLoader que deja las fechas como texto en vez de construirlas."""


_LoaderSinFechas.yaml_implicit_resolvers = {
    k: [(tag, regex) for tag, regex in v if tag != "tag:yaml.org,2002:timestamp"]
    for k, v in yaml.SafeLoader.yaml_implicit_resolvers.items()
}


def _parse_yaml(text: str) -> object:
    try:
        return yaml.load(text, Loader=_SafeLoader)  # noqa: S506 (es SafeLoader)
    except ValueError:
        # `fecha_suscripcion: 2024-02-30` parece fecha y no lo es: PyYAML lanza
        # ValueError, que no es YAMLError, y un solo contrato así abortaba la
        # corrida entera. El valor queda como texto y el resto se conserva.
        return yaml.load(text, Loader=_LoaderSinFechas)  # noqa: S506 (hereda de SafeLoader)


_FRONTMATTER_RE = re.compile(r"\A---\s*\n(.*?)\n---\s*\n?(.*)\Z", re.DOTALL)


def split_frontmatter(text: str) -> tuple[dict, str]:
    """Separa frontmatter YAML del cuerpo. Sin frontmatter → ({}, texto)."""
    m = _FRONTMATTER_RE.match(text)
    if not m:
        return {}, text
    try:
        data = _parse_yaml(m.group(1)) or {}
        if not isinstance(data, dict):
            return {}, text
    except (yaml.YAMLError, ValueError):
        log.warning("Frontmatter inválido, se ingesta sin metadata")
        return {}, text
    return data, m.group(2).lstrip("\n")


class EmptyDocumentError(ValueError):
    """El .md se lee bien pero no tiene cuerpo tras el frontmatter."""


def load_document(path: Path, vault_root: Path) -> LoadedDocument | None:
    """Carga un .md; None si no se puede leer o si no tiene cuerpo."""
    try:
        return read_document(path, vault_root)
    except OSError as e:
        log.error("No se pudo leer %s: %s", path, e)
        return None
    except EmptyDocumentError:
        log.warning("Documento vacío, se salta: %s", path)
        return None


def read_document(path: Path, vault_root: Path) -> LoadedDocument:
    """Como `load_document`, pero distingue los dos fallos.

    `OSError` si el fichero no se lee y `EmptyDocumentError` si se lee y está
    vacío. La ingesta trata distinto cada caso: un EIO transitorio no dice nada
    del contenido, y un fichero vacío sí.
    """
    text = path.read_text(encoding="utf-8", errors="replace")
    fm, body = split_frontmatter(text)
    if not body.strip():
        raise EmptyDocumentError(str(path))

    source_hash = str(fm.get("source_hash") or "")
    if not source_hash:
        # Sin hash no hay idempotencia; usamos hash del contenido como fallback
        import hashlib

        source_hash = hashlib.sha256(text.encode()).hexdigest()[:16]
        log.info("Sin source_hash en frontmatter, fallback a hash de contenido: %s", path.name)

    tags = fm.get("tags") or []
    if not isinstance(tags, list):
        tags = [tags]  # `tags: contrato` o `tags: 2024`

    meta = DocumentMeta(
        source_file=str(fm.get("source_file") or path.name),
        source_hash=source_hash,
        created=_opt_str(fm.get("created")),
        pages=_opt_int(fm.get("pages")),
        tipo=_opt_str(fm.get("tipo")),
        suministrador=_opt_str(fm.get("suministrador")),
        suministrador_code=_opt_str(fm.get("suministrador_code")),
        usuario_libre=_opt_str(fm.get("usuario_libre")),
        ruc_usuario_libre=_opt_str(fm.get("ruc_usuario_libre")),
        fecha_suscripcion=_opt_str(fm.get("fecha_suscripcion")),
        source_url=_opt_str(fm.get("source_url")),
        tags=[str(t) for t in tags],
    )
    doc_id = str(path.relative_to(vault_root).with_suffix(""))
    return LoadedDocument(doc_id=doc_id, path=path, meta=meta, body=body)


def iter_vault(vault_root: Path) -> list[Path]:
    """Lista .md del vault, ignorando directorios de sistema, orden estable."""
    files = [
        p
        for p in sorted(vault_root.rglob("*.md"))
        if not any(part in SKIP_DIRS for part in p.parts)
    ]
    return files


def _opt_str(v: object) -> str | None:
    if v is None or v == "":
        return None
    return str(v)


def _opt_int(v: object) -> int | None:
    try:
        return int(v)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return None
