const base = process.env.API_URL ?? "http://localhost:4000";

const response = await fetch(`${base}/health`, {
  headers: { Accept: "application/json" },
});

if (!response.ok) {
  throw new Error(`Health check failed: HTTP ${response.status}`);
}

const body = await response.json();

if (body?.status !== "ok" || typeof body?.uptimeSeconds !== "number") {
  throw new Error(`Unexpected health payload: ${JSON.stringify(body)}`);
}

console.log(
  JSON.stringify({
    url: `${base}/health`,
    status: body.status,
    uptimeSeconds: body.uptimeSeconds,
    requestId: body.requestId,
  }),
);
