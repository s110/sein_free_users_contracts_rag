import type { Filters, HealthInfo, IndexedDocument, SseEvent } from "./types";

const API_KEY_STORAGE = "sein-rag-api-key";

export function getApiKey(): string {
  return localStorage.getItem(API_KEY_STORAGE) ?? "";
}

export function setApiKey(key: string): void {
  if (key) localStorage.setItem(API_KEY_STORAGE, key);
  else localStorage.removeItem(API_KEY_STORAGE);
}

function headers(json = true): HeadersInit {
  const h: Record<string, string> = {};
  if (json) h["Content-Type"] = "application/json";
  const key = getApiKey();
  if (key) h["X-API-Key"] = key;
  return h;
}

/** El fragmento llega tal como lo pegaron: una clave con un `%` suelto no es
 *  una secuencia válida, y el URIError dejaba la página en blanco. */
export function decodeAccessKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function fetchHealth(): Promise<HealthInfo> {
  const res = await fetch("/api/health");
  if (res.ok) return res.json();
  // El backend degradado responde 503 con el detalle en el cuerpo. Tratarlo
  // como fallo escondía el aviso "degradado" justo cuando tocaba mostrarlo.
  // El 503 de nginx (límite de peticiones) trae HTML y sí es un fallo.
  const body = res.status === 503 ? await res.json().catch(() => null) : null;
  if (typeof body?.status !== "string") throw new Error(`health ${res.status}`);
  return body;
}

export async function fetchDocuments(): Promise<IndexedDocument[]> {
  const res = await fetch("/api/documents", { headers: headers(false) });
  if (!res.ok) throw new Error(`documents ${res.status}`);
  const data = await res.json();
  return data.documents;
}

// Topes de ChatRequest en el backend (schemas.py). Pasarlos es un 422, y como
// el historial solo crece, el error se repetía en cada pregunta siguiente
// hasta vaciar la conversación.
const MAX_HISTORY = 50;
const MAX_HISTORY_CHARS = 8000;

type HistoryItem = { role: string; content: string };

function acotarHistorial(history: HistoryItem[]): HistoryItem[] {
  // Array.from corta por caracteres completos: el backend cuenta así, y un
  // emoji partido en dos tampoco pasa su validación.
  return history.slice(-MAX_HISTORY).map((m) =>
    m.content.length > MAX_HISTORY_CHARS
      ? { ...m, content: Array.from(m.content).slice(0, MAX_HISTORY_CHARS).join("") }
      : m,
  );
}

/**
 * POST /api/chat como stream SSE. EventSource solo soporta GET, así que
 * se parsea el stream de fetch a mano (frames "data: {...}\n\n").
 */
export async function streamChat(
  question: string,
  history: HistoryItem[],
  filters: Filters,
  onEvent: (ev: SseEvent) => void,
  signal: AbortSignal,
  onQuota?: (remaining: number) => void,
): Promise<void> {
  const cleanFilters: Record<string, string> = {};
  if (filters.tipo) cleanFilters.tipo = filters.tipo;
  if (filters.ruc_usuario_libre) cleanFilters.ruc_usuario_libre = filters.ruc_usuario_libre;
  if (filters.usuario_libre) cleanFilters.usuario_libre = filters.usuario_libre;

  const res = await fetch("/api/chat", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      question,
      history: acotarHistorial(history),
      filters: Object.keys(cleanFilters).length ? cleanFilters : null,
    }),
    signal,
  });
  if (res.status === 401) throw new Error("API key inválida. Configúrala en el panel superior.");
  if (res.status === 429) {
    // El backend explica el límite y cuándo se renueva; ese texto es el error.
    const detail = await res
      .json()
      .then((d) => (typeof d?.detail === "string" ? d.detail : ""))
      .catch(() => "");
    onQuota?.(0);
    throw new Error(detail || "Alcanzaste el límite diario de preguntas. Vuelve mañana.");
  }
  if (res.status === 422) {
    throw new Error(
      "El servidor no aceptó la consulta: la pregunta admite hasta 4000 caracteres. Acórtala y vuelve a enviarla.",
    );
  }
  if (!res.ok || !res.body) throw new Error(`Error del servidor (${res.status})`);

  const quotaHeader = res.headers.get("x-quota-remaining");
  if (quotaHeader !== null) onQuota?.(Number(quotaHeader));

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const line = frame.split("\n").find((l) => l.startsWith("data: "));
      if (!line) continue;
      let ev: SseEvent;
      try {
        ev = JSON.parse(line.slice(6)) as SseEvent;
      } catch {
        // frame corrupto: se ignora, el evento "end" trae la respuesta completa
        continue;
      }
      if (ev.type === "error" && ev.data.quota_remaining != null) {
        onQuota?.(ev.data.quota_remaining);
      }
      // Fuera del try: un fallo del manejador no es un frame corrupto, y
      // tragárselo dejaba el mensaje a medio actualizar sin ningún error.
      onEvent(ev);
    }
  }
}
