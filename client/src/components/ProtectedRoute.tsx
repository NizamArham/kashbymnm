import { Navigate } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import Loader from "./Loader";
import { ForcedPasswordScreen } from "./ChangePassword";
import { useShop } from "../lib/shop";

interface Props {
  children: React.ReactNode;
  adminOnly?: boolean;
}

export default function ProtectedRoute({ children, adminOnly }: Props) {
  const { user, loading } = useAuth();
  const { loaded: shopLoaded } = useShop();

  if (loading) return <Loader fullScreen />;
  if (!user) return <Navigate to="/login" replace />;

  // A new login, a reset one, or one too weak for today's rules: the person chooses their own before anything else.
  if (user.must_change_password) return <ForcedPasswordScreen />;

  // The shop's currency, name and clock are known before any screen draws an amount or a date.
  if (!shopLoaded) return <Loader fullScreen />;

  // Enforced here for UI convenience only — the backend enforces the same
  // restriction independently, so this can never be bypassed for real.
  if (adminOnly && user.role !== "admin") {
    return <Navigate to="/pos" replace />;
  }

  return <>{children}</>;
}
