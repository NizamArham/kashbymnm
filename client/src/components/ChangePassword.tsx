import { FormEvent, useState } from "react";
import { ShoppingBag } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { ApiRequestError } from "../lib/api";
import { Button, ErrorText, FormGroup, HelperText, Input, Label, Modal } from "./ui";
import { useToast } from "./Feedback";
import { PRODUCT } from "../lib/shop";

// Changing your own password: the current one, the new one, the new one again. Used on the Profile page, and as the one screen a person
// sees until they have chosen their own password (a new login, one an admin reset, or one that is too weak by today's rules).
export const PASSWORD_MIN = 10;
export const PASSWORD_HINT = `At least ${PASSWORD_MIN} characters — a few ordinary words together is ideal. Not a common password, and not your own name or login.`;

function useChangePasswordForm(onDone: () => void) {
  const { changePassword } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e?: FormEvent) {
    e?.preventDefault();
    setError(null);
    if (!current) return setError("Enter your current password");
    if (next.length < PASSWORD_MIN) return setError(`The new password needs at least ${PASSWORD_MIN} characters`);
    if (next !== again) return setError("The two new passwords don't match");
    if (next === current) return setError("Choose a password different from the current one");
    setBusy(true);
    try {
      await changePassword(current, next);
      onDone();
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Couldn't change the password — try again");
      setBusy(false);
    }
  }

  const fields = (
    <form onSubmit={submit} id="change-password-form">
      <FormGroup>
        <Label>Current password</Label>
        <Input id="cp-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} autoFocus />
      </FormGroup>
      <FormGroup>
        <Label>New password</Label>
        <Input id="cp-new" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        <HelperText>{PASSWORD_HINT}</HelperText>
      </FormGroup>
      <FormGroup>
        <Label>New password again</Label>
        <Input id="cp-again" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
      </FormGroup>
      {error && <ErrorText>{error}</ErrorText>}
      {/* lets Enter submit from any box */}
      <button type="submit" className="hidden" tabIndex={-1} aria-hidden />
    </form>
  );
  return { fields, submit, busy, error };
}

// The "Change password" dialog (Profile page).
export function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const form = useChangePasswordForm(() => {
    toast.success("Password changed");
    onClose();
  });
  return (
    <Modal
      size="sm"
      onClose={onClose}
      title="Change password"
      subtitle="Other places you are signed in will be signed out."
      footer={
        <>
          <Button onClick={onClose} disabled={form.busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => form.submit()} disabled={form.busy}>
            {form.busy ? "Saving…" : "Change password"}
          </Button>
        </>
      }
    >
      {form.fields}
    </Modal>
  );
}

// Shown instead of the whole app while the signed-in person still has to choose their own password.
export function ForcedPasswordScreen() {
  const { user, logout } = useAuth();
  const form = useChangePasswordForm(() => {});
  return (
    <div className="flex min-h-screen items-center justify-center bg-black px-6 py-10">
      <div className="w-full max-w-md rounded-3xl bg-neutral-50 p-8 shadow-2xl sm:p-10">
        <div className="mb-6 flex items-center gap-2 text-black">
          <ShoppingBag size={22} />
          <span className="text-lg font-bold tracking-tight">
            Kash <span className="text-xs font-light italic text-gray-500">by {PRODUCT.by}</span>
          </span>
        </div>
        <h1 className="text-2xl font-semibold tracking-tight text-black">Choose your own password</h1>
        <p className="mb-6 mt-1 text-sm text-gray-500">
          {user?.name ?? user?.username}, the password you signed in with was set for you or is too easy to guess. Pick one only you know — you'll go
          straight into the system after.
        </p>
        {form.fields}
        <div className="mt-2 flex items-center gap-3">
          <Button variant="primary" onClick={() => form.submit()} disabled={form.busy} className="flex-1">
            {form.busy ? "Saving…" : "Save and continue"}
          </Button>
          <button type="button" onClick={logout} className="text-sm text-gray-500 underline-offset-2 hover:text-gray-800 hover:underline">
            Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
