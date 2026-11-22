import { z } from "zod";
import { db } from "../db/connection";
import { ApiError } from "./errors";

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

// The account a bank-transfer payout goes to: one of the person's SAVED accounts (`bank_account_id`) or details typed in for this payout only
// (`one_time_account`). Refuses when neither was given, or the saved one isn't this person's.
export function resolvePayoutAccount(opts: {
  owner: "customer" | "supplier";
  ownerId: number;
  bank_account_id?: number;
  one_time_account?: OneTimeAccount;
}): { bank_name: string; account_number: string; saved: boolean; one_time?: OneTimeAccount } {
  if (opts.bank_account_id) {
    const table = opts.owner === "customer" ? "customer_bank_accounts" : "supplier_bank_accounts";
    const col = opts.owner === "customer" ? "customer_id" : "supplier_id";
    const a = db.prepare(`SELECT bank_name, account_number FROM ${table} WHERE id = ? AND ${col} = ?`).get(opts.bank_account_id, opts.ownerId) as
      | { bank_name: string; account_number: string }
      | undefined;
    if (!a) throw new ApiError(400, `That bank account isn't on file for this ${opts.owner}.`);
    return { ...a, saved: true };
  }
  if (opts.one_time_account) {
    return { bank_name: opts.one_time_account.bank_name, account_number: opts.one_time_account.account_number, saved: false, one_time: opts.one_time_account };
  }
  throw new ApiError(400, "Pick the account to send it to.");
}
