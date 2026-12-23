import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./App";

const enc = new TextEncoder();

function sse(chunks: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(enc.encode(s));
      c.close();
    },
  });
  return new Response(body, { status });
}

const HEALTH = { status: "ok", version: "1.0.0", llm: "qwen3:4b", embeddings: "bge-m3" };

function installFetch(chatResponse: () => Response, health: unknown = HEALTH, healthStatus = 200) {
  const spy = vi.fn((url: string, init?: RequestInit) => {
    void init;
    if (String(url).includes("/api/health")) return Promise.resolve(Response.json(health, { status: healthStatus }));
    return Promise.resolve(chatResponse());
  });
  vi.stubGlobal("fetch", spy as unknown as typeof fetch);
  return spy;
}

beforeEach(() => {
  vi.stubGlobal("scrollTo", () => {});
});
afterEach(() => vi.unstubAllGlobals());

async function ask(question = "¿Potencia contratada?") {
  const box = screen.getByPlaceholderText(/Escribe tu pregunta/);
  await userEvent.type(box, question);
  await userEvent.click(screen.getByRole("button", { name: "Enviar" }));
}

describe("App", () => {
  it("muestra el estado de salud del backend", async () => {
    installFetch(() => sse([]));
    render(<App />);
    expect(await screen.findByText(/operativo/)).toBeInTheDocument();
  });

  it("marca el backend como degradado", async () => {
    // El backend real responde 503 con el detalle en el cuerpo.
    installFetch(() => sse([]), { ...HEALTH, status: "degraded" }, 503);
    render(<App />);
    expect(await screen.findByText(/degradado/)).toBeInTheDocument();
  });

  it("sobrevive a un /api/health caído", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("network"))) as unknown as typeof fetch,
    );
    render(<App />);
    expect(await screen.findByPlaceholderText(/Escribe tu pregunta/)).toBeInTheDocument();
  });

  it("mantiene Enviar deshabilitado mientras el input está vacío", async () => {
    installFetch(() => sse([]));
    render(<App />);
    expect(screen.getByRole("button", { name: "Enviar" })).toBeDisabled();
  });

  it("renderiza tokens en streaming y la respuesta final con su fuente", async () => {
    installFetch(() =>
      sse([
        'data: {"type":"status","data":{"step":"retrieve","detail":"Buscando"}}\n\n',
        'data: {"type":"token","data":{"text":"La potencia "}}\n\n',
        'data: {"type":"token","data":{"text":"es 10 MW [1]."}}\n\n',
        'data: {"type":"end","data":{"answer":"La potencia es 10 MW [1].","grounded":true,"no_context":false,"rewrites":0,"claims_total":1,"claims_ok":1,"claim_issues":[],"sources":[{"n":1,"source_file":"c1.md","doc_id":"d1","section":null,"page_start":2,"page_end":2,"usuario_libre":null,"suministrador":null,"fecha_suscripcion":null,"tipo":null,"source_url":null,"snippet":"s"}]}}\n\n',
      ]),
    );
    render(<App />);
    await ask();
    expect(await screen.findByText(/La potencia es 10 MW/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("c1.md")).toBeInTheDocument());
    expect(screen.getByText(/1 afirmacion contrastada/)).toBeInTheDocument();
  });

  it("nueva conversación vacía los mensajes y el panel de fuentes", async () => {
    installFetch(() =>
      sse([
        'data: {"type":"end","data":{"answer":"respuesta previa","grounded":null,"no_context":false,"rewrites":0,"claims_total":0,"claims_ok":0,"claim_issues":[],"sources":[]}}\n\n',
      ]),
    );
    render(<App />);
    await ask("algo antiguo");
    await screen.findByText("respuesta previa");
    await userEvent.click(screen.getByRole("button", { name: /Nueva conversación/ }));
    expect(screen.queryByText("respuesta previa")).not.toBeInTheDocument();
    expect(screen.queryByText("algo antiguo")).not.toBeInTheDocument();
    // Vuelve el estado inicial con sus sugerencias
    expect(screen.getByText(/Pregunta sobre los contratos/)).toBeInTheDocument();
  });

  it("muestra el error del backend sin romper la conversación", async () => {
    installFetch(() =>
      sse(['data: {"type":"error","data":{"message":"Ollama no responde"}}\n\n']),
    );
    render(<App />);
    await ask();
    expect(await screen.findByText(/Ollama no responde/)).toBeInTheDocument();
  });

  it("reporta un 401 como problema de API key", async () => {
    installFetch(() => new Response("", { status: 401 }));
    render(<App />);
    await ask();
    expect(await screen.findByText(/API key/)).toBeInTheDocument();
  });

  it("envía el historial previo en la segunda pregunta", async () => {
    const spy = installFetch(() =>
      sse([
        'data: {"type":"end","data":{"answer":"ok","grounded":null,"no_context":false,"rewrites":0,"sources":[]}}\n\n',
      ]),
    );
    render(<App />);
    await ask("primera");
    await screen.findByText("ok");
    await ask("segunda");
    await waitFor(() => {
      const chatCalls = spy.mock.calls.filter((c) => String(c[0]).includes("/api/chat"));
      expect(chatCalls).toHaveLength(2);
      const body = JSON.parse(
        chatCalls[1][1]!.body as string,
      );
      expect(body.history).toEqual([
        { role: "user", content: "primera" },
        { role: "assistant", content: "ok" },
      ]);
    });
  });

  it("aplica los filtros de tipo y RUC en la petición", async () => {
    const spy = installFetch(() =>
      sse([
        'data: {"type":"end","data":{"answer":"ok","grounded":null,"no_context":false,"rewrites":0,"sources":[]}}\n\n',
      ]),
    );
    render(<App />);
    await userEvent.selectOptions(screen.getByRole("combobox"), "adenda");
    await userEvent.type(screen.getByPlaceholderText(/Filtrar por RUC/), "20AB123456789");
    await ask();
    await waitFor(() => {
      const call = spy.mock.calls.find((c) => String(c[0]).includes("/api/chat"))!;
      const body = JSON.parse(call[1]!.body as string);
      // el input descarta no-dígitos y recorta a 11
      expect(body.filters).toEqual({ tipo: "adenda", ruc_usuario_libre: "20123456789" });
    });
  });

  it("persiste la API key desde el panel de ajustes", async () => {
    installFetch(() => sse([]));
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Ajustes" }));
    await userEvent.type(screen.getByPlaceholderText("X-API-Key"), "clave-123");
    await userEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(localStorage.getItem("sein-rag-api-key")).toBe("clave-123");
  });

  it("dispara una sugerencia con un solo click", async () => {
    const spy = installFetch(() =>
      sse([
        'data: {"type":"end","data":{"answer":"resp","grounded":null,"no_context":false,"rewrites":0,"sources":[]}}\n\n',
      ]),
    );
    render(<App />);
    const suggestion = screen.getByRole("button", { name: /potencia contratada/i });
    await userEvent.click(suggestion);
    await waitFor(() =>
      expect(spy.mock.calls.some((c) => String(c[0]).includes("/api/chat"))).toBe(true),
    );
  });
});

describe("App: stream cortado", () => {
  it("marca error cuando el stream termina sin evento end", async () => {
    // Backend OOM-killed a mitad: el mensaje se quedaba con el cursor
    // parpadeando para siempre, sin error y sin pie.
    installFetch(() => sse(['data: {"type":"token","data":{"text":"La potencia es"}}\n\n']));
    render(<App />);
    await ask();
    expect(await screen.findByText(/conexión se cortó/i)).toBeInTheDocument();
  });

  it("no marca error cuando sí llegó el end", async () => {
    installFetch(() =>
      sse([
        'data: {"type":"end","data":{"answer":"listo","grounded":null,"no_context":false,"rewrites":0,"sources":[]}}\n\n',
      ]),
    );
    render(<App />);
    await ask();
    await screen.findByText("listo");
    expect(screen.queryByText(/conexión se cortó/i)).not.toBeInTheDocument();
  });

  it("no marca error cuando el backend reportó su propio error", async () => {
    installFetch(() => sse(['data: {"type":"error","data":{"message":"Ollama caído"}}\n\n']));
    render(<App />);
    await ask();
    expect(await screen.findByText(/Ollama caído/)).toBeInTheDocument();
    expect(screen.queryByText(/conexión se cortó/i)).not.toBeInTheDocument();
  });
});

describe("App: link mágico de acceso", () => {
  it("guarda la clave del fragmento #acceso= y limpia la URL", async () => {
    window.location.hash = "#acceso=clave-magica-123";
    localStorage.clear();
    const { getApiKey } = await import("./api");
    render(<App />);
    await waitFor(() => expect(getApiKey()).toBe("clave-magica-123"));
    expect(window.location.hash).toBe("");
    window.location.hash = "";
  });
});

describe("App: conversación larga", () => {
  const fin = (answer: string) =>
    sse([
      `data: ${JSON.stringify({
        type: "end",
        data: { answer, grounded: null, no_context: false, rewrites: 0, sources: [] },
      })}\n\n`,
    ]);

  // Los topes de ChatRequest en el backend. Pasarlos es un 422 que se repite en
  // cada pregunta siguiente: el historial solo crece.
  function cabeEnElBackend(body: { history: { role: string; content: string }[] }) {
    expect(body.history.length).toBeLessThanOrEqual(50);
    for (const m of body.history) expect([...m.content].length).toBeLessThanOrEqual(8000);
    if (body.history.length > 0) expect(body.history[0].role).toBe("user");
  }

  it("sigue preguntando después de más de 25 turnos y de una respuesta enorme", async () => {
    let n = 0;
    // La tercera respuesta mide 9000 caracteres y su corte cae sobre emojis.
    const spy = installFetch(() => fin(++n === 3 ? "⚡🔌".repeat(4500) : `respuesta ${n}`));
    render(<App />);
    for (let i = 1; i <= 28; i++) {
      await userEvent.click(screen.getByPlaceholderText(/Escribe tu pregunta/));
      await userEvent.paste(`pregunta ${i}`);
      await userEvent.click(await screen.findByRole("button", { name: "Enviar" }));
      await waitFor(() => expect(n).toBe(i));
      await screen.findByRole("button", { name: "Enviar" });
    }
    const bodies = spy.mock.calls
      .filter((c) => String(c[0]).includes("/api/chat"))
      .map((c) => JSON.parse(c[1]!.body as string));
    expect(bodies).toHaveLength(28);
    bodies.forEach(cabeEnElBackend);
    // Lo que se descarta es lo viejo: el último turno siempre viaja.
    expect(bodies[27].history.at(-1)).toEqual({ role: "assistant", content: "respuesta 27" });
  });
});

describe("App: un turno entero, paso a paso", () => {
  it("oculta el estado mientras fluye el texto, lo muestra al verificar y permite deshacer el vaciado", async () => {
    let c!: ReadableStreamDefaultController<Uint8Array>;
    const spy = installFetch(() => {
      // Como el fetch real: abortar la petición corta también el cuerpo.
      const signal = spy.mock.calls.at(-1)![1]!.signal!;
      signal.addEventListener("abort", () => c.error(signal.reason));
      return new Response(new ReadableStream<Uint8Array>({ start: (x) => void (c = x) }));
    });
    const emitir = (type: string, data: unknown) =>
      c.enqueue(enc.encode(`data: ${JSON.stringify({ type, data })}\n\n`));
    render(<App />);
    await ask("primera pregunta");

    emitir("status", { step: "generate", detail: "Redactando respuesta" });
    expect(await screen.findByText(/Redactando respuesta/)).toBeInTheDocument();
    emitir("token", { text: "La potencia es 10 MW." });
    expect(await screen.findByText(/10 MW/)).toBeInTheDocument();
    expect(screen.queryByText(/Redactando respuesta/)).not.toBeInTheDocument();
    emitir("status", { step: "verify", detail: "Verificando fidelidad a las fuentes" });
    expect(await screen.findByText(/Verificando fidelidad/)).toBeInTheDocument();

    // Vaciar a mitad del stream y arrepentirse: vuelve lo que había, marcado
    // como detenido y no como una respuesta que sigue llegando.
    await userEvent.click(screen.getByRole("button", { name: /Nueva conversación/ }));
    expect(screen.queryByText(/10 MW/)).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole("button", { name: /Recuperar la conversación/ }));
    expect(screen.getByText("primera pregunta")).toBeInTheDocument();
    expect(screen.getByText(/10 MW/)).toBeInTheDocument();
    expect(screen.getByText(/Respuesta detenida/)).toBeInTheDocument();
    expect(screen.queryByText(/Verificando fidelidad/)).not.toBeInTheDocument();
  });

  it("tras un fallo devuelve la pregunta a la caja sin pisar la que se esté escribiendo", async () => {
    let c!: ReadableStreamDefaultController<Uint8Array>;
    installFetch(() => new Response(new ReadableStream<Uint8Array>({ start: (x) => void (c = x) })));
    const fallar = () => {
      c.enqueue(enc.encode('data: {"type":"error","data":{"message":"Error interno"}}\n\n'));
      c.close();
    };
    render(<App />);
    const caja = screen.getByPlaceholderText(/Escribe tu pregunta/);
    await ask("¿Qué potencia tiene?");
    fallar();
    await waitFor(() => expect(caja).toHaveValue("¿Qué potencia tiene?"));

    await userEvent.click(await screen.findByRole("button", { name: "Enviar" }));
    await userEvent.type(caja, "¿Y el precio?");
    fallar();
    await waitFor(() => expect(screen.getAllByText(/Error interno/)).toHaveLength(2));
    expect(caja).toHaveValue("¿Y el precio?");
  });
});

describe("App: intento devuelto", () => {
  it("un error del servidor devuelve la pregunta también en el aviso de cuota", async () => {
    // El backend cobra al abrir el stream (cabecera a 0) y devuelve el intento
    // si el agente falla: el aviso no puede quedarse en "Agotaste".
    installFetch(() => {
      const r = sse([
        'data: {"type":"error","data":{"message":"Error interno","quota_remaining":1}}\n\n',
      ]);
      r.headers.set("X-Quota-Remaining", "0");
      return r;
    });
    render(<App />);
    await ask();
    expect(await screen.findByText(/Error interno/)).toBeInTheDocument();
    expect(screen.getByText(/Te queda 1 pregunta hoy/)).toBeInTheDocument();
  });
});

describe("App: link de acceso mal codificado", () => {
  it("una clave con un % suelto no deja la página en blanco", async () => {
    window.location.hash = "#acceso=clave%zz-100%";
    localStorage.clear();
    installFetch(() => sse([]));
    render(<App />);
    expect(await screen.findByPlaceholderText(/Escribe tu pregunta/)).toBeInTheDocument();
    expect(localStorage.getItem("sein-rag-api-key")).toBe("clave%zz-100%");
    window.location.hash = "";
    localStorage.clear();
  });
});
