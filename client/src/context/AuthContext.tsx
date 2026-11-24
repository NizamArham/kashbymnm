import { createContext, useContext, useState, useEffect, ReactNode } from "react";
import { api } from "../lib/api";
import { AuthUser } from "../lib/types";
import { clearViewMemory } from "../lib/viewMemory";
import { clearExchangeDraft } from "../lib/exchangeDraft";

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<AuthUser>;
  logout: () => void;
  // An admin steps into a staff-level session to work the till, and back out with their password.
  enterCashierMode: () => Promise<AuthUser>;
  exitCashierMode: (password: string) => Promise<AuthUser>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // The old way kept the login token (and the user) in the browser's storage, where a script could read it. Remove any left behind.
    localStorage.removeItem("mm_token");
    localStorage.removeItem("mm_user");
    // Who is logged in is the server's to say (the login is a protected cookie this page can't read): ask once on load.
    let live = true;
    api
      .get<AuthUser>("/auth/me")
      .then((u) => live && setUser(u))
      .catch(() => live && setUser(null))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, []);

  async function login(username: string, password: string) {
    const result = await api.post<{ user: AuthUser }>("/auth/login", { username, password });
    setUser(result.user);
    return result.user;
  }

  async function switchSession(path: string, body: unknown) {
    const result = await api.post<{ user: AuthUser }>(path, body);
    setUser(result.user);
    return result.user;
  }

  const enterCashierMode = () => switchSession("/auth/cashier-mode", {});
  const exitCashierMode = (password: string) => switchSession("/auth/exit-cashier-mode", { password });

  function logout() {
    // Tell the server, which ends the session and clears the login cookie; the screen doesn't wait for the answer.
    api.post("/auth/logout", {}).catch(() => {});
    // Where someone was browsing, and an exchange they had open, belong to them — not to whoever logs in next.
    clearViewMemory();
    clearExchangeDraft();
    setUser(null);
  }

  return (
    <AuthContext.Provider value={{ user, loading, login, logout, enterCashierMode, exitCashierMode }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
