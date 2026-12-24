"""API HTTP del RAG: chat con streaming SSE + endpoints de observabilidad.

Eventos SSE de /api/chat:
- status  {step, detail}   — progreso del agente (analizando, buscando, ...)
- sources {sources: [...]} — fuentes citables [n] antes de generar
- token   {text}           — tokens de la respuesta en streaming
- end     {answer, grounded, no_context, rewrites}
- error   {message, quota_remaining?}  — la cuota tras devolver el intento
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import secrets
import uuid
from contextlib import asynccontextmanager

import httpx
from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from qdrant_client import QdrantClient

from .. import __version__
from ..config import Settings, get_settings
from ..graph import prompts
from ..graph.agent import ContractsAgent
from ..ingestion.embedder import OllamaEmbedder
from ..logging_setup import setup_logging
from ..retrieval.store import HybridStore
from ..schemas import ChatRequest, RetrievedChunk, SourceRef
from ..textnorm import html_tables_to_markdown
from .quota import DailyQuota, seconds_until_utc_midnight

log = logging.getLogger("rag.api")

STEP_LABELS = {
    "analyze": "Analizando la pregunta",
    "retrieve": "Buscando en los contratos",
    "grade": "Evaluando relevancia de fragmentos",
    "rewrite": "Reformulando la búsqueda",
    "generate": "Redactando respuesta",
    "verify": "Verificando fidelidad a las fuentes",
    "no_context": "Sin contexto relevante",
    "refuse": "Consulta fuera del alcance del asistente",
}


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    setup_logging(settings.log_level)
    # Falla al arrancar, no en la primera petición: una API sin clave y sin
    # RAG_ALLOW_ANONYMOUS no debe llegar nunca a escuchar en un puerto.
    settings.validate_runtime()
    client = QdrantClient(url=settings.qdrant_url, timeout=60)
    embedder = OllamaEmbedder(
        host=settings.ollama_host,
        model=settings.embedding_model,
        batch_size=settings.embed_batch_size,
    )
    store = HybridStore(
        client,
        embedder,
        settings.collection,
        dense_candidates=settings.dense_candidates,
        text_candidates=settings.text_candidates,
    )
    app.state.settings = settings
    app.state.qdrant = client
    app.state.embedder = embedder
    app.state.store = store
    app.state.agent = ContractsAgent(settings, store)
    app.state.quota = (
        DailyQuota(settings.quota_db_path, settings.chat_daily_limit)
        if settings.public_chat
        else None
    )
    log.info(
        "API lista: llm=%s embed=%s collection=%s",
        settings.active_llm_model,
        settings.embedding_model,
        settings.collection,
    )
    yield
    if app.state.quota is not None:
        app.state.quota.close()
    embedder.close()
    client.close()


def _configure_cors(app: FastAPI, settings: Settings) -> None:
    """CORS según config. Se aplica al CONSTRUIR la app, no en el lifespan.

    Estuvo dentro del lifespan para no llamar a `get_settings()` en import
    time (congelaba la config y calentaba el `lru_cache` antes de que ningún
    test pudiera parchear el entorno). Pero Starlette construye la pila de
    middleware antes de ejecutar el lifespan, así que `add_middleware` allí
    lanza `RuntimeError: Cannot add middleware after an application has
    started`: con cualquier valor en RAG_CORS_ORIGINS el contenedor entraba
    en crash-loop, y sin él la función no hacía nada. En los dos casos el
    CORS configurado no llegaba a existir nunca.

    Los tests siguen controlando la config porque montan la app poniendo
    `app.state.settings` a mano; lo único que se resuelve aquí es la lista de
    orígenes, que ninguno ejercita.
    """
    origins = settings.cors_origin_list
    if not origins:
        return  # mismo origen (nginx sirve front y API): no hace falta CORS
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type", "X-API-Key"],
    )


app = FastAPI(title="SEIN Free Users Contracts RAG", version=__version__, lifespan=lifespan)
_configure_cors(app, get_settings())


def _has_valid_api_key(request: Request) -> bool:
    settings: Settings = request.app.state.settings
    if not settings.api_key:
        return False
    provided = request.headers.get("x-api-key", "")
    # compare_digest: la comparación con `!=` corta en el primer byte distinto
    # y filtra la clave carácter a carácter ante un atacante que mida.
    #
    # Sobre bytes y no sobre str: `compare_digest` lanza TypeError comparando
    # cadenas con caracteres no ASCII, y Starlette decodifica las cabeceras
    # como latin-1. Un solo byte >= 0x80 en X-API-Key (`curl -H $'X-API-Key:
    # \xff'`) convertía el 401 en un 500 sin autenticar, en /api/chat,
    # /api/documents y /api/meta.
    return secrets.compare_digest(provided.encode("utf-8"), settings.api_key.encode("utf-8"))


async def require_api_key(request: Request) -> None:
    settings: Settings = request.app.state.settings
    if not settings.api_key:
        # Solo se llega aquí si validate_runtime() aceptó allow_anonymous.
        return
    if not _has_valid_api_key(request):
        raise HTTPException(status_code=401, detail="API key inválida o ausente")


def _client_ip(request: Request) -> str:
    """IP que identifica al cliente para la cuota.

    La cabecera solo se cree si quien la envía es un proxy de confianza: antes
    se aceptaba de cualquiera, así que quien alcanzara el backend sin pasar
    por nginx (el puerto 8000 está publicado en loopback) se inventaba una IP
    por petición y estrenaba cuota cada vez. Además se valida que el valor sea
    una IP de verdad: sin eso, la clave primaria de la tabla `quota` y de los
    logs era texto arbitrario elegido por el cliente.
    """
    settings: Settings = request.app.state.settings
    peer = request.client.host if request.client else ""
    header_ip = request.headers.get(settings.trusted_ip_header, "").strip()
    if header_ip:
        if settings.is_trusted_proxy(peer):
            # Un encadenamiento de proxies añade por la derecha: el último
            # salto es el único que el cliente no controla.
            candidate = header_ip.rsplit(",", 1)[-1].strip()
            try:
                return str(ipaddress.ip_address(candidate))
            except ValueError:
                log.warning(
                    "%s no trae una IP válida; se usa la del peer",
                    settings.trusted_ip_header,
                )
        else:
            log.warning(
                "%s ignorada: el peer no está en RAG_TRUSTED_PROXIES",
                settings.trusted_ip_header,
            )
    return peer or "desconocida"


def _quota_key(ip: str) -> str:
    """Clave de la cuota: la IPv4 tal cual, o el /64 de una IPv6.

    Una conexión doméstica recibe un /64 entero y el sistema operativo rota de
    dirección dentro de él. Contando por dirección, cada una estrenaba cuota.
    """
    try:
        addr = ipaddress.ip_address(ip)
    except ValueError:
        return ip
    if addr.version == 4:
        return ip
    if addr.ipv4_mapped:
        return str(addr.ipv4_mapped)
    return str(ipaddress.IPv6Network((int(addr), 64), strict=False))


async def chat_access(request: Request) -> None:
    """Acceso a /api/chat: clave válida = ilimitado; sin clave, cuota por IP.

    Con RAG_PUBLIC_CHAT=false se comporta exactamente como require_api_key
    (el modo histórico). La cuota vive en el backend y no en nginx porque
    nginx solo sabe limitar ráfagas por minuto; el costo real es el total de
    preguntas del día contra un LLM que atiende en serie.

    Aquí solo se decide QUIÉN paga: el intento se consume en `consume_quota`,
    dentro del handler. Como dependencia corría antes de validar el cuerpo, y
    una petición mal formada (422) gastaba un intento.
    """
    settings: Settings = request.app.state.settings
    request.state.quota_ip = None  # ilimitado
    if _has_valid_api_key(request):
        return
    if not settings.public_chat:
        await require_api_key(request)
        return
    request.state.quota_ip = _quota_key(_client_ip(request))


async def consume_quota(request: Request) -> int | None:
    """Consume un intento de la IP que fijó `chat_access`. None = ilimitado."""
    ip = getattr(request.state, "quota_ip", None)
    if ip is None:
        return None
    settings: Settings = request.app.state.settings
    quota: DailyQuota = request.app.state.quota
    allowed, remaining = await asyncio.to_thread(quota.hit, ip)
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail=(
                f"Alcanzaste el límite de {settings.chat_daily_limit} preguntas "
                "por día. La cuota se renueva a las 00:00 UTC."
            ),
            headers={"Retry-After": str(seconds_until_utc_midnight())},
        )
    return remaining


def _sse(event_type: str, data: dict) -> str:
    payload = json.dumps({"type": event_type, "data": data}, ensure_ascii=False)
    return f"data: {payload}\n\n"


def _sources_from(docs: list[RetrievedChunk]) -> list[dict]:
    return [
        SourceRef(
            n=i,
            source_file=d.source_file,
            doc_id=d.doc_id,
            section=d.section,
            page_start=d.page_start,
            page_end=d.page_end,
            usuario_libre=d.usuario_libre,
            suministrador=d.suministrador,
            fecha_suscripcion=d.fecha_suscripcion,
            tipo=d.tipo,
            source_url=d.source_url,
            # Las tablas del OCR son HTML crudo y el panel de fuentes las
            # descartaba al renderizar Markdown: el usuario no podía comprobar
            # con sus ojos la cifra citada, que es justo lo que vuelve creíble
            # al producto. Convertidas se ven; por eso el snippet es más largo.
            snippet=html_tables_to_markdown(d.text)[:700],
        ).model_dump()
        for i, d in enumerate(docs, start=1)
    ]


@app.get("/api/health")
async def health(request: Request, response: Response):
    """Estado del servicio. Devuelve 503 si algo esencial no responde.

    Antes siempre devolvía 200, así que el HEALTHCHECK del contenedor
    (`curl -fsS`) daba OK con Ollama caído: Docker reportaba el backend sano
    y la primera noticia del incidente venía de un usuario. Ojo: sin Swarm,
    Docker solo marca el contenedor `unhealthy`; `restart: unless-stopped`
    no lo reinicia por eso.

    Los detalles del fallo van al log, no al cuerpo: este endpoint no
    requiere autenticación y las cadenas de excepción exponían la topología
    interna (nombres DNS de contenedores, puertos, versiones de librerías).
    """
    settings: Settings = request.app.state.settings
    out = {
        "status": "ok",
        "version": __version__,
        "llm": settings.active_llm_model,
        "embeddings": settings.embedding_model,
    }
    try:
        out["indexed_chunks"] = await asyncio.to_thread(request.app.state.store.count)
        out["qdrant"] = "ok"
    except Exception:  # noqa: BLE001
        out["status"] = "degraded"
        # Un despliegue nuevo antes de la primera ingesta no tiene colección:
        # Qdrant responde, y decir `qdrant: error` mandaba a buscar el fallo
        # en el sitio equivocado.
        try:
            exists = await asyncio.to_thread(request.app.state.store.collection_exists)
        except Exception:  # noqa: BLE001
            exists = None
        if exists is False:
            log.error("Health: la colección no existe (¿falta la primera ingesta?)")
            out["qdrant"] = "ok"
            out["collection"] = "missing"
        else:
            log.exception("Health: Qdrant no responde")
            out["qdrant"] = "error"
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(f"{settings.ollama_host}/api/tags")
            r.raise_for_status()
            available = {m.get("name", "") for m in r.json().get("models", [])}
            out["ollama"] = "ok"
            required = (
                (settings.embedding_model,)
                if settings.llm_provider != "ollama"
                else (settings.llm_model, settings.embedding_model)
            )
            missing = [m for m in required if m not in available and f"{m}:latest" not in available]
            if missing:
                out["missing_models"] = missing
                out["status"] = "degraded"
    except Exception:  # noqa: BLE001
        log.exception("Health: Ollama no responde")
        out["ollama"] = "error"
        out["status"] = "degraded"

    if out["status"] != "ok":
        response.status_code = 503
    return out


@app.get("/api/documents", dependencies=[Depends(require_api_key)])
async def documents(request: Request):
    try:
        # list_documents pagina la colección entera de forma síncrona.
        docs = await asyncio.to_thread(request.app.state.store.list_documents)
    except Exception as e:  # noqa: BLE001
        ref = uuid.uuid4().hex[:12]
        log.exception("Fallo listando documentos (ref=%s)", ref)
        raise HTTPException(
            status_code=503, detail=f"Servicio de índice no disponible (ref {ref})"
        ) from e
    return {"count": len(docs), "documents": docs}


@app.get("/api/meta", dependencies=[Depends(require_api_key)])
async def meta(request: Request):
    """Metadatos del despliegue. Detrás de la API key: `auth_required: false`
    le decía a cualquier escáner que /api/chat y /api/documents están abiertos,
    sin necesidad de probar."""
    settings: Settings = request.app.state.settings
    return {
        "version": __version__,
        "prompt_version": prompts.PROMPT_VERSION,
        "llm": settings.active_llm_model,
        "embeddings": settings.embedding_model,
        "collection": settings.collection,
    }


@app.post("/api/chat", dependencies=[Depends(chat_access)])
async def chat(request: Request, body: ChatRequest):
    agent: ContractsAgent = request.app.state.agent
    remaining = await consume_quota(request)

    async def event_stream():
        state_in = {
            "question": body.question,
            # El grafo trabaja con dicts planos; el modelo pydantic solo
            # existe para acotar y validar lo que entra por HTTP.
            "history": [m.model_dump() for m in body.history],
            "user_filters": body.filters or None,
            "rewrites": 0,
        }
        final: dict = {}
        sources_sent = False
        try:
            async for ev in agent.graph.astream_events(state_in, version="v2"):
                kind = ev["event"]
                name = ev.get("name", "")
                if kind == "on_chain_start" and name in STEP_LABELS:
                    yield _sse("status", {"step": name, "detail": STEP_LABELS[name]})
                elif kind == "on_chain_end" and name in STEP_LABELS:
                    output = ev.get("data", {}).get("output") or {}
                    if isinstance(output, dict):
                        final.update(output)
                    if name == "grade" and not sources_sent:
                        docs = final.get("relevant_documents") or []
                        if docs:
                            yield _sse("sources", {"sources": _sources_from(docs)})
                            sources_sent = True
                elif (
                    kind == "on_chat_model_stream"
                    and ev.get("metadata", {}).get("langgraph_node") == "generate"
                ):
                    chunk = ev.get("data", {}).get("chunk")
                    text = getattr(chunk, "content", "")
                    if text:
                        yield _sse("token", {"text": text})
            yield _sse(
                "end",
                {
                    "answer": final.get("answer", ""),
                    "grounded": final.get("grounded"),
                    "no_context": bool(final.get("no_context")),
                    "rewrites": final.get("rewrites", 0),
                    "sources": _sources_from(final.get("relevant_documents") or []),
                    # Informe del verificador adversario: cuántas afirmaciones
                    # se contrastaron una a una y cuáles no lo resistieron.
                    "claims_total": final.get("claims_total", 0),
                    "claims_ok": final.get("claims_ok", 0),
                    "claims_unchecked": final.get("claims_unchecked", 0),
                    "claim_issues": final.get("claim_issues") or [],
                },
            )
        except Exception:  # noqa: BLE001
            ref = uuid.uuid4().hex[:12]
            log.exception("Error en /api/chat (ref=%s)", ref)
            # El fallo es del servidor: el intento se devuelve. Un corte del
            # cliente o "Detener" no llegan aquí y siguen contando, o cada
            # pregunta abandonada a medias saldría gratis.
            data = {"message": f"Error interno del agente. Referencia para soporte: {ref}"}
            ip = getattr(request.state, "quota_ip", None)
            if ip is not None:
                # La cabecera X-Quota-Remaining ya salió con el intento cobrado:
                # sin este dato la interfaz seguía diciendo "Agotaste".
                data["quota_remaining"] = await asyncio.to_thread(
                    request.app.state.quota.refund, ip
                )
            yield _sse("error", data)

    headers = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
    if remaining is not None:
        # El frontend muestra cuántas preguntas quedan hoy sin otra llamada.
        headers["X-Quota-Remaining"] = str(remaining)
    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers=headers,
    )
