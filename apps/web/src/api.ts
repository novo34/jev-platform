export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code = message, readonly failures: string[] = []) {
    super(message);
  }
}

async function request(path: string, options: RequestInit): Promise<Response> {
  const response = await fetch(`/api${path}`, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body != null ? { "Content-Type": "application/json" } : {}),
      "X-JEV-Browser-Session": "1",
      ...(options.headers ?? {})
    }
  });

  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: "REQUEST_FAILED" }));
    throw new ApiError(response.status, body.message ??
      (typeof body.error === "object" ? body.error?.message : body.error) ?? `HTTP ${response.status}`,
      typeof body.error === "string" ? body.error : undefined, Array.isArray(body.failures) ? body.failures : []);
  }

  return response;
}

// For downloads: the session cookie only works with the header above, so a plain link cannot.
export async function apiText(path: string): Promise<string> {
  // text() would drop the BOM that makes spreadsheets read UTF-8.
  const bytes = await (await request(path, {})).arrayBuffer();
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

export async function api<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const response = await request(path, options);
  if (response.status === 204) {
    return undefined as T;
  }

  return response.json() as Promise<T>;
}
