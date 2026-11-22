import { z } from "zod";

// Bank details typed in for ONE payment or refund and not saved to the person's record. They travel with the request, and are kept only on
// the transaction itself (a JSON note on the return) so its slip and history can still say where the money went.
export const oneTimeAccountInput = z.object({
  bank_name: z.string().trim().min(1, "Enter the bank"),
  account_number: z.string().trim().min(1, "Enter the account number"),
  account_name: z.string().trim().optional(),
  branch: z.string().trim().optional(),
});
export type OneTimeAccount = z.infer<typeof oneTimeAccountInput>;

// The same "— Bank 0123" text a saved account gives in a cash book note.
export const accountText = (a: Pick<OneTimeAccount, "bank_name" | "account_number">) => `${a.bank_name} ${a.account_number}`;

export const bankNoteOf = (a: OneTimeAccount) =>
  JSON.stringify({ bank_name: a.bank_name, account_name: a.account_name ?? "", account_number: a.account_number, branch: a.branch || null });
