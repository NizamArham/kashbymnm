// Where the server is. The built app (an installed copy) is served BY the server, so it just asks the address it came from; while
// developing, Vite serves the page on its own port and the server answers on :4000 of the same machine. VITE_API_BASE overrides both.
const API_BASE: string = import.meta.env.VITE_API_BASE ?? (import.meta.env.PROD ? "/api" : `http://${window.location.hostname}:4000/api`);

// The login is kept in a protected cookie (HttpOnly) that this page's own code can't read: the browser sends it by itself with
// `credentials: "include"`. Every request also says it comes from the app (X-MM-Client), which the server requires for anything that
// changes data — so another website can't make your logged-in browser do something.
const APP_HEADER = { "X-MM-Client": "web" };

export class ApiRequestError extends Error {
  status: number;
  // "needs_approval" = a cashier can't do this alone; an admin's password at the till unlocks it.
  code?: string;
  // Extra facts sent with the error (e.g. which customer already has a phone number).
  details?: Record<string, any>;
  constructor(status: number, message: string, code?: string, details?: Record<string, any>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// Sent along with one action to say "an admin OK'd this" — their password, for this request only.
export interface RequestOptions {
  approval?: string;
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions
): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...APP_HEADER };
  if (options?.approval) headers["X-Admin-Approval"] = encodeURIComponent(options.approval);

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    credentials: "include",
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (res.status === 204) return undefined as T;

  let data: any = null;
  try {
    data = await res.json();
  } catch {
    // no body — fine for some responses
  }

  if (!res.ok) {
    const message = data?.error || `Request failed (${res.status})`;
    // A 401 on an already-authenticated request means the session is
    // gone — bounce to login. A 401 from the login attempt itself is
    // just wrong credentials, not an expired session, so it must NOT
    // trigger this (a hard redirect here would wipe the page before
    // the login form ever gets to show the error).
    // (The check on page load, /auth/me, answers 401 simply because nobody is logged in yet — also not a reason to bounce.)
    if (res.status === 401 && path !== "/auth/login" && path !== "/auth/me") {
      window.location.href = "/login";
    }
    throw new ApiRequestError(res.status, message, data?.code, data?.details);
  }

  return data as T;
}

export const api = {
  get: <T,>(path: string, options?: RequestOptions) => request<T>("GET", path, undefined, options),
  post: <T,>(path: string, body?: unknown, options?: RequestOptions) => request<T>("POST", path, body, options),
  put: <T,>(path: string, body?: unknown, options?: RequestOptions) => request<T>("PUT", path, body, options),
  delete: <T,>(path: string) => request<T>("DELETE", path),
};

// For endpoints that return a raw file (e.g. a DB backup) instead of
// JSON — the other `request()` helper always parses the body as JSON,
// which would choke on binary content, so this is a separate small path
// that fetches a blob and triggers a normal browser download.
export async function downloadFile(path: string, fallbackName: string): Promise<void> {
  const res = await fetch(`${API_BASE}${path}`, { headers: APP_HEADER, credentials: "include" });
  if (!res.ok) {
    let message = `Download failed (${res.status})`;
    try {
      const data = await res.json();
      if (data?.error) message = data.error;
    } catch {
      // no JSON body — keep the generic message
    }
    throw new ApiRequestError(res.status, message);
  }

  const disposition = res.headers.get("Content-Disposition") ?? "";
  const match = disposition.match(/filename="?([^"]+)"?/);
  const filename = match?.[1] ?? fallbackName;

  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
