/** Same-origin bridge to the loopback Python service. Credentials stay in Python. */
const BACKEND = process.env.MYRJ_BACKEND_URL || "http://127.0.0.1:8000";

async function forward(request: Request, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const incoming = new URL(request.url);
  const origin = request.headers.get("origin");
  if (!["GET", "HEAD"].includes(request.method) && origin && origin !== incoming.origin) {
    return Response.json({ detail: "Origen no autorizado" }, { status: 403 });
  }
  const target = new URL(`${BACKEND}/${path.map(encodeURIComponent).join("/")}`);
  target.search = incoming.search;
  const headers = new Headers();
  for (const key of ["content-type", "range", "if-range", "cookie"]) {
    const value = request.headers.get(key);
    if (value) headers.set(key, value);
  }
  // Python checks the configured local UI origin, never an arbitrary browser header.
  headers.set("origin", process.env.MYRJ_FRONTEND || "http://127.0.0.1:3000");
  try {
    const upstream = await fetch(target, {
      method: request.method, headers, cache: "no-store", redirect: "manual",
      body: ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer(),
      signal: AbortSignal.timeout(180_000),
    });
    const outgoing = new Headers();
    for (const key of ["content-type", "content-length", "content-range", "accept-ranges", "set-cookie"]) {
      const value = upstream.headers.get(key);
      if (value) outgoing.set(key, value);
    }
    outgoing.set("cache-control", "no-store");
    return new Response(upstream.body, { status: upstream.status, headers: outgoing });
  } catch {
    return Response.json({ detail: "Backend local no disponible. Inicia FastAPI en 127.0.0.1:8000." }, { status: 503 });
  }
}

export { forward as GET, forward as HEAD, forward as POST, forward as PUT, forward as PATCH, forward as DELETE };
