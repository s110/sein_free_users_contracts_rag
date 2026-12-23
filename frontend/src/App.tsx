import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { decodeAccessKey, fetchHealth, getApiKey, setApiKey, streamChat } from "./api";
import { Message } from "./components/Message";
import { SourcesPanel } from "./components/SourcesPanel";
import type { ChatMessage, Filters, HealthInfo, SourceRef, SseEvent } from "./types";

const SUGGESTIONS = [
  "¿Cuál es la potencia contratada en el contrato más reciente?",
  "¿Qué cláusulas de resolución anticipada existen?",
  "Resume las condiciones de precio del contrato de un usuario libre",
];

// El mismo ancho que en styles.css convierte el panel de fuentes en una capa
// encima del chat.
const panelTapaElChat = () => window.matchMedia("(max-width: 900px)").matches;

export default function App() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState<Filters>({});
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [panelSources, setPanelSources] = useState<SourceRef[]>([]);
  // Cerrar el panel no descarta las fuentes: se puede reabrir desde la
  // barra superior (antes, cerrarlo era irreversible hasta la siguiente
  // pregunta).
  const [panelOpen, setPanelOpen] = useState(() => !panelTapaElChat());
  const [highlighted, setHighlighted] = useState<number | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState(getApiKey());
  // null = sin cuota conocida (modo con API key o backend sin modo público).
  const [quotaRemaining, setQuotaRemaining] = useState<number | null>(null);
  // Lo último que vació "Nueva conversación", hasta la siguiente pregunta: con
  // una cuota de pocas preguntas al día, un clic de más costaba caro.
  const [descartada, setDescartada] = useState<ChatMessage[] | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const highlightTimer = useRef<number | undefined>(undefined);
  // El chat sigue al texto nuevo salvo que el usuario haya subido a leer.
  const seguirRef = useRef(true);
  const ultimoScrollRef = useRef(0);

  const refrescarSalud = useCallback(() => {
    fetchHealth().then(setHealth).catch(() => setHealth(null));
  }, []);

  useEffect(() => {
    // Link mágico de acceso ilimitado: contracts.../#acceso=CLAVE guarda la
    // clave una sola vez y limpia la URL. Va en el fragmento (#) a propósito:
    // los fragmentos no llegan al servidor ni a los logs de nginx/Cloudflare.
    const m = window.location.hash.match(/^#acceso=(.+)$/);
    if (m) {
      const clave = decodeAccessKey(m[1]);
      setApiKey(clave);
      // Sincronización única al montar (guardar la clave del link mágico);
      // no puede cascadear: solo corre si la URL traía #acceso=.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setApiKeyInput(clave);
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    refrescarSalud();
  }, [refrescarSalud]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && seguirRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const onScrollMensajes = () => {
    const el = scrollRef.current;
    if (!el) return;
    // El texto nuevo solo aleja el final: si la posición retrocede, es el
    // usuario. Un trackpad sube de a pocos píxeles, así que el margen de 40 vale
    // para volver a seguir, no para ignorar que está subiendo.
    const alFinal = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (el.scrollTop < ultimoScrollRef.current) seguirRef.current = alFinal <= 1;
    else if (alFinal < 40) seguirRef.current = true;
    ultimoScrollRef.current = el.scrollTop;
  };

  const showSources = useCallback((sources: SourceRef[]) => {
    setPanelSources(sources);
    setPanelOpen(true);
  }, []);

  const closePanel = useCallback(() => setPanelOpen(false), []);

  const onCite = useCallback((s: SourceRef, sources: SourceRef[]) => {
    // El panel pasa a mostrar las fuentes del MENSAJE citado (cada respuesta
    // conserva las suyas); el scroll espera al re-render del panel.
    setPanelSources(sources);
    setPanelOpen(true);
    setHighlighted(s.n);
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame(() => {
      document
        .getElementById(`source-${s.n}`)
        ?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "center" });
    });
    // Sin cancelar el anterior, una segunda cita perdía su resaltado cuando
    // vencía el temporizador de la primera.
    window.clearTimeout(highlightTimer.current);
    highlightTimer.current = window.setTimeout(() => setHighlighted(null), 2000);
  }, []);

  const send = useCallback(
    async (question: string) => {
      const q = question.trim();
      if (!q || busy) return;
      setInput("");
      setBusy(true);
      setDescartada(null);
      seguirRef.current = true;
      // Las fuentes de la respuesta anterior siguen visibles en el panel
      // hasta que lleguen las nuevas; cada mensaje conserva las suyas.

      // Una respuesta con error o detenida sale del historial junto con su
      // pregunta. Antes el texto parcial viajaba como respuesta completa, y
      // tras un error el turno siguiente mandaba dos preguntas seguidas.
      const fallida = (r?: ChatMessage) => !!r && (!!r.error || !!r.stopped);
      const history: { role: string; content: string }[] = [];
      messages.forEach((m, i) => {
        if (m.role === "user" ? fallida(messages[i + 1]) : fallida(m)) return;
        history.push({ role: m.role, content: m.content });
      });

      setMessages((prev) => [
        ...prev,
        { role: "user", content: q },
        { role: "assistant", content: "", streaming: true, status: "Conectando" },
      ]);

      const updateLast = (patch: Partial<ChatMessage>) =>
        setMessages((prev) => {
          const next = [...prev];
          next[next.length - 1] = { ...next[next.length - 1], ...patch };
          return next;
        });

      const appendToken = (text: string) =>
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          next[next.length - 1] = { ...last, content: last.content + text, status: undefined };
          return next;
        });

      // La pregunta vuelve a la caja para reintentar sin teclearla de nuevo,
      // salvo que el usuario ya esté escribiendo otra.
      const fallar = (error: string) => {
        updateLast({ streaming: false, status: undefined, error });
        setInput((actual) => actual || q);
      };

      const controller = new AbortController();
      abortRef.current = controller;
      // Si el stream se corta sin evento `end` (backend OOM-killed, timeout de
      // nginx, frame corrupto), el mensaje se quedaba con streaming:true para
      // siempre: cursor parpadeando, sin error y sin pie, como si la respuesta
      // siguiera llegando.
      let finished = false;
      try {
        await streamChat(q, history, filters, (ev: SseEvent) => {
          switch (ev.type) {
            case "status":
              updateLast({ status: ev.data.detail });
              break;
            case "sources":
              updateLast({ sources: ev.data.sources });
              setPanelSources(ev.data.sources);
              // Como capa taparía la respuesta; ahí se abre desde "Fuentes" o
              // desde una cita.
              if (!panelTapaElChat()) setPanelOpen(true);
              break;
            case "token":
              appendToken(ev.data.text);
              break;
            case "end":
              finished = true;
              updateLast({
                content: ev.data.answer,
                sources: ev.data.sources,
                grounded: ev.data.grounded,
                claimsTotal: ev.data.claims_total,
                claimsOk: ev.data.claims_ok,
                claimsUnchecked: ev.data.claims_unchecked ?? 0,
                claimIssues: ev.data.claim_issues,
                noContext: ev.data.no_context,
                streaming: false,
                status: undefined,
              });
              setPanelSources(ev.data.sources);
              break;
            case "error":
              finished = true;
              fallar(ev.data.message);
              break;
          }
        }, controller.signal, setQuotaRemaining);
        if (!finished) {
          fallar("La conexión se cortó antes de terminar la respuesta. Vuelve a intentarlo.");
        }
      } catch (e) {
        if ((e as Error).name !== "AbortError") {
          fallar((e as Error).message);
        } else {
          updateLast({ streaming: false, status: undefined, stopped: true });
        }
      } finally {
        setBusy(false);
        abortRef.current = null;
        refrescarSalud();
      }
    },
    [busy, filters, messages, refrescarSalud],
  );

  const stop = () => abortRef.current?.abort();

  const nuevaConversacion = useCallback(() => {
    // El historial viaja completo en cada pregunta: sin forma de vaciarlo, un
    // tema viejo seguía condicionando las respuestas nuevas (y pagándose como
    // tokens de entrada en cada turno).
    abortRef.current?.abort();
    setDescartada(
      messages.map((m) =>
        m.streaming ? { ...m, streaming: false, status: undefined, stopped: true } : m,
      ),
    );
    setMessages([]);
    setPanelSources([]);
    setHighlighted(null);
    setInput("");
  }, [messages]);

  const recuperarConversacion = () => {
    if (!descartada) return;
    setMessages(descartada);
    setPanelSources(descartada.at(-1)?.sources ?? []);
    setDescartada(null);
  };

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <h1>Contratos SEIN</h1>
          <span className="subtitle">RAG local · usuarios libres · Osinergmin</span>
        </div>
        <div className="topbar-right">
          {health && (
            <span
              className={`health ${health.status === "ok" ? "health-ok" : "health-warn"}`}
              title={`LLM: ${health.llm} · Embeddings: ${health.embeddings} · Chunks: ${health.indexed_chunks ?? "?"}`}
            >
              ● {health.status === "ok" ? "operativo" : "degradado"}
              {health.indexed_chunks != null && ` · ${health.indexed_chunks} chunks`}
            </span>
          )}
          {panelSources.length > 0 && !panelOpen && (
            <button className="btn-fuentes" onClick={() => setPanelOpen(true)}>
              Fuentes ({panelSources.length})
            </button>
          )}
          {messages.length > 0 && (
            <button
              className="btn-nueva"
              onClick={nuevaConversacion}
              title="Vaciar la conversación y empezar de cero"
            >
              + Nueva conversación
            </button>
          )}
          <button
            className="icon-btn"
            onClick={() => setShowSettings((v) => !v)}
            aria-label="Ajustes"
            aria-expanded={showSettings}
          >
            ⚙
          </button>
        </div>
      </header>

      {showSettings && (
        <form
          className="settings"
          onSubmit={(e) => {
            e.preventDefault();
            setApiKey(apiKeyInput);
            // Con clave el backend no manda X-Quota-Remaining: el último
            // valor anónimo dejaba visible "Agotaste tus preguntas de hoy".
            setQuotaRemaining(null);
            setShowSettings(false);
          }}
        >
          <label>
            Acceso sin límite diario (clave privada del administrador):{" "}
            <input
              type="password"
              value={apiKeyInput}
              onChange={(e) => setApiKeyInput(e.target.value)}
              placeholder="X-API-Key"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <button type="submit">Guardar</button>
        </form>
      )}

      <div className="filters-bar">
        <select
          value={filters.tipo ?? ""}
          aria-label="Filtrar por tipo de documento"
          onChange={(e) => setFilters((f) => ({ ...f, tipo: e.target.value || undefined }))}
        >
          <option value="">Tipo: todos</option>
          <option value="contrato">Solo contratos</option>
          <option value="adenda">Solo adendas</option>
        </select>
        <input
          className="razon-input"
          placeholder="Filtrar por razón social, ej. lavandería landeo"
          aria-label="Filtrar por razón social del usuario libre"
          value={filters.usuario_libre ?? ""}
          maxLength={200}
          onChange={(e) =>
            setFilters((f) => ({ ...f, usuario_libre: e.target.value || undefined }))
          }
        />
        <input
          className="ruc-input"
          placeholder="Filtrar por RUC, ej. 20100017491"
          aria-label="Filtrar por RUC del usuario libre (11 dígitos)"
          inputMode="numeric"
          value={filters.ruc_usuario_libre ?? ""}
          maxLength={11}
          onChange={(e) => {
            const v = e.target.value.replace(/\D/g, "");
            setFilters((f) => ({ ...f, ruc_usuario_libre: v || undefined }));
          }}
        />
      </div>

      <main className="layout">
        <section className="chat">
          <div className="messages" ref={scrollRef} onScroll={onScrollMensajes}>
            {messages.length === 0 && (
              <div className="empty-state">
                <p>
                  Pregunta sobre los contratos de suministro eléctrico indexados. Cada respuesta
                  cita sus fuentes.
                </p>
                <div className="suggestions">
                  {SUGGESTIONS.map((s) => (
                    <button key={s} onClick={() => send(s)} disabled={busy}>
                      {s}
                    </button>
                  ))}
                  {descartada && (
                    <button onClick={recuperarConversacion} disabled={busy}>
                      Recuperar la conversación anterior
                    </button>
                  )}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              <Message key={i} message={m} onCite={onCite} onShowSources={showSources} />
            ))}
          </div>
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              if (busy) return;
              // En táctil el teclado abierto tapa media respuesta.
              if (window.matchMedia("(pointer: coarse)").matches) {
                (document.activeElement as HTMLElement | null)?.blur();
              }
              send(input);
            }}
          >
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder="Escribe tu pregunta… (Enter para enviar)"
              aria-label="Tu pregunta sobre los contratos"
              rows={2}
            />
            {busy ? (
              <button type="button" className="btn-stop" onClick={stop}>
                Detener
              </button>
            ) : (
              <button type="submit" disabled={!input.trim()}>
                Enviar
              </button>
            )}
          </form>
          {quotaRemaining !== null && (
            <p className="quota-note" aria-live="polite">
              {quotaRemaining > 0
                ? `Te queda${quotaRemaining === 1 ? "" : "n"} ${quotaRemaining} pregunta${quotaRemaining === 1 ? "" : "s"} hoy.`
                : "Agotaste tus preguntas de hoy. La cuota se renueva a las 00:00 UTC."}
            </p>
          )}
        </section>
        {panelOpen && (
          <SourcesPanel
            sources={panelSources}
            highlighted={highlighted}
            onClose={closePanel}
          />
        )}
      </main>
    </div>
  );
}
