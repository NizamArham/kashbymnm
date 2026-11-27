import { createContext, useContext, useState, useEffect, ReactNode } from "react";
import { api } from "../lib/api";
import { AuthUser } from "../lib/types";
import { clearViewMemory } from "../lib/viewMemory";
import { clearExchangeDraft } from "../lib/exchangeDraft";
import { loadShop } from "../lib/shop";

// The logged-in person. `must_change_password` is true while they still have to choose their own password — the app then shows
// nothing but that screen (the server allows nothing else either).
export type SessionUser = AuthUser & { must_change_password?: boolean };

interface AuthContextValue {
  user: SessionUser | null;
  loading: boolean;
  login: (username: string, password: string) => Promise<SessionUser>;
  logout: () => void;
  // An admin steps into a staff-level session to work the till, and back out with their password.
  enterCashierMode: () => Promise<AuthUser>;
  exitCashierMode: (password: string) => Promise<AuthUser>;
  // Changes the signed-in person's own password (their current one is asked for); the session carries on under the new password.
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // The old way kept the login token (and the user) in the browser's storage, where a script could read it. Remove any left behind.
    localStorage.removeItem("mm_token");
    localStorage.removeItem("mm_user");
    // Who is logged in is the server's to say (the login is a protected cookie this page can't read): ask once on load.
    let live = true;
    api
      .get<SessionUser>("/auth/me")
      .then((u) => live && setUser(u))
      .catch(() => live && setUser(null))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, []);

  // Once someone is properly signed in (not still choosing a first password), fetch the shop's currency, name, logo and clock settings.
  useEffect(() => {
    if (user && !user.must_change_password) loadShop();
  }, [user?.id, user?.must_change_password]);

  async function login(username: string, password: string) {
    const result = await api.post<{ user: SessionUser }>("/auth/login", { username, password });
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

  async function changePassword(currentPassword: string, newPassword: string) {
    const result = await api.post<{ user: SessionUser }>("/auth/change-password", { current_password: currentPassword, new_password: newPassword });
    setUser(result.user);
  }

  function logout() {
    // Tell the server, which ends the session and clears the login cookie; the screen doesn't wait for the answer.
    api.post("/auth/logout", {}).catch(() => {});
    // Where someone was browsing, and an exchange they had open, belong to them — not to whoever logs in next.
    clearViewMemory();
    clearExchangeDraft();
    setUser(null);
  }

  return (
    <AuthContext.Provider value={{ user, loading, login, logout, enterCashierMode, exitCashierMode, changePassword }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
