import { useState, useEffect, FormEvent, Fragment, useMemo, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { Pencil, Plus, Search, KeyRound } from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { api, ApiRequestError } from "../lib/api";
import { StaffMember } from "../lib/types";
import { PASSWORD_MIN } from "../components/ChangePassword";
import { useKeyboardShortcut } from "../lib/useKeyboardShortcut";
import { useSortableData } from "../lib/useSortableData";
import { useConfirm, useToast } from "../components/Feedback";
import {
  PageHeader,
  Card,
  Input,
  Label,
  FormGroup,
  ErrorText,
  SuccessText,
  Button,
  Table,
  Th,
  Td,
  SortHeader,
  Dropdown,
  DatePicker,
  EmptyState,
  HelpHint,
  Modal,
  MoneyInput,
} from "../components/ui";
import { formatDate } from "../lib/dates";
import { cur, sym } from "../lib/shop";

// A login row, plus whether it is locked right now after too many wrong passwords (until when), from the server.
type StaffRow = StaffMember & { locked_until?: string | null };

type StaffSortKey = "username" | "name" | "job_title" | "role" | "reports_to";

const JOB_TITLES = ["Cashier", "Sales Assistant", "Store Manager", "Inventory Assistant", "Delivery Coordinator"];

export default function StaffPage() {
  const { confirm: confirmDialog } = useConfirm();
  const toast = useToast();
  const navigate = useNavigate();
  const { user } = useAuth();
  const [staffList, setStaffList] = useState<StaffRow[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  useKeyboardShortcut("/", () => searchInputRef.current?.focus());
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [editForm, setEditForm] = useState<Record<string, string>>({});
  const [editError, setEditError] = useState<string | null>(null);
  const [editSuccess, setEditSuccess] = useState<string | null>(null);

  // Admin-only password reset — no old password needed, since the whole
  // point is covering the case where a staff member has forgotten theirs.
  const [resettingUser, setResettingUser] = useState<StaffRow | null>(null);
  const [newPassword, setNewPassword] = useState("");
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetSubmitting, setResetSubmitting] = useState(false);

  async function load() {
    try {
      setStaffList(await api.get<StaffRow[]>("/auth/users"));
    } catch {
      // non-critical
    }
  }

  useEffect(() => {
    load();
  }, []);

  const filteredStaff = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return staffList;
    return staffList.filter((s) =>
      [String(s.id), s.username, s.name, s.nic, s.job_title, s.role, s.reports_to_name]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query))
    );
  }, [searchQuery, staffList]);

  const { sorted: sortedStaff, sortKey, sortDir, toggleSort } = useSortableData<StaffRow, StaffSortKey>(
    filteredStaff,
    (s, key) => {
      switch (key) {
        case "username":
          return s.username.toLowerCase();
        case "name":
          return (s.name ?? "").toLowerCase();
        case "job_title":
          return (s.job_title ?? "").toLowerCase();
        case "role":
          return s.role.toLowerCase();
        case "reports_to":
          return (s.reports_to_name ?? "").toLowerCase();
      }
    },
    "username"
  );

  async function unlock(s: StaffRow) {
    try {
      await api.post(`/auth/users/${s.id}/unlock`, {});
      toast.success(`${s.name ?? s.username} can sign in again`);
      load();
    } catch (err) {
      toast.error(err instanceof ApiRequestError ? err.message : "Couldn't unlock that login");
    }
  }

  function toggleExpand(s: StaffRow) {
    if (expandedId === s.id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(s.id);
    setIsEditing(false);
    setEditForm({
      username: s.username,
      name: s.name ?? "",
      job_title: s.job_title ?? "",
      joined_date: s.joined_date ?? "",
      nic: s.nic ?? "",
      phone: s.phone ?? "",
      address: s.address ?? "",
      salary: s.salary != null ? String(s.salary) : "",
      bank_name: s.bank_name ?? "",
      bank_account_no: s.bank_account_no ?? "",
      bank_account_name: s.bank_account_name ?? "",
      reports_to: s.reports_to != null ? String(s.reports_to) : "",
      role: s.role,
    });
    setEditError(null);
    setEditSuccess(null);
  }

  async function saveEdit(id: number) {
    setEditError(null);
    setEditSuccess(null);
    try {
      await api.put(`/auth/users/${id}`, {
        username: editForm.username || undefined,
        name: editForm.name || undefined,
        job_title: editForm.job_title || undefined,
        joined_date: editForm.joined_date || undefined,
        nic: editForm.nic || undefined,
        phone: editForm.phone || undefined,
        address: editForm.address || undefined,
        salary: editForm.salary ? parseFloat(editForm.salary) : undefined,
        bank_name: editForm.bank_name || undefined,
        bank_account_no: editForm.bank_account_no || undefined,
        bank_account_name: editForm.bank_account_name || undefined,
        reports_to: editForm.reports_to ? parseInt(editForm.reports_to, 10) : undefined,
        role: editForm.role,
      });
      setEditSuccess("Saved.");
      setIsEditing(false);
      load();
    } catch (err) {
      setEditError(err instanceof ApiRequestError ? err.message : "Failed to update staff member");
    }
  }

  async function handleDeleteUser(id: number) {
    if (!(await confirmDialog({ title: "Remove this login?", message: "They won't be able to sign in any more.", confirmLabel: "Remove login", danger: true }))) return;
    try {
      await api.delete(`/auth/users/${id}`);
      setExpandedId(null);
      load();
    } catch (err) {
      toast.error(err instanceof ApiRequestError ? err.message : "Failed to remove account");
    }
  }

  function openResetPassword(s: StaffRow) {
    setResettingUser(s);
    setNewPassword("");
    setResetError(null);
  }

  async function submitResetPassword() {
    if (!resettingUser) return;
    setResetError(null);
    if (newPassword.length < PASSWORD_MIN) {
      setResetError(`Password must be at least ${PASSWORD_MIN} characters.`);
      return;
    }
    setResetSubmitting(true);
    try {
      await api.put(`/auth/users/${resettingUser.id}/password`, { password: newPassword });
      setResettingUser(null);
    } catch (err) {
      setResetError(err instanceof ApiRequestError ? err.message : "Failed to reset password");
    } finally {
      setResetSubmitting(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="Staff"
        subtitle="Create logins, assign roles, and manage employment details."
        action={
          <Button variant="primary" onClick={() => navigate("/staff/add")} className="inline-flex items-center gap-1.5">
            <Plus size={16} />
            Add staff
          </Button>
        }
      />

      <Card className="p-0 overflow-clip">
        <div className="border-b border-gray-100 p-3">
          <div className="relative max-w-sm">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <Input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search staff..."
              className="pl-9 py-2 text-sm"
            />
          </div>
        </div>

        <Table>
          <thead>
            <tr>
              <Th></Th>
              <SortHeader<StaffSortKey> label="Username" sortKey="username" activeKey={sortKey} dir={sortDir} onClick={toggleSort} />
              <SortHeader<StaffSortKey> label="Name" sortKey="name" activeKey={sortKey} dir={sortDir} onClick={toggleSort} />
              <SortHeader<StaffSortKey> label="Job title" sortKey="job_title" activeKey={sortKey} dir={sortDir} onClick={toggleSort} />
              <SortHeader<StaffSortKey> label="Role" sortKey="role" activeKey={sortKey} dir={sortDir} onClick={toggleSort} />
              <SortHeader<StaffSortKey> label="Reports to" sortKey="reports_to" activeKey={sortKey} dir={sortDir} onClick={toggleSort} />
            </tr>
          </thead>
          <tbody>
            {sortedStaff.map((s) => {
              const isExpanded = expandedId === s.id;
              // The very first account (the shop owner's own login) — its
              // role can't be changed and it can't be deleted, enforced
              // server-side too so this is just the UI reflecting that.
              const isProtected = s.id === 1;
              return (
                <Fragment key={s.id}>
                  <tr onClick={() => toggleExpand(s)} className="cursor-pointer hover:bg-gray-50">
                    <Td className="w-6">{isExpanded ? "▾" : "▸"}</Td>
                    <Td>
                      {s.username}
                      {s.locked_until && (
                        <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">Locked</span>
                      )}
                    </Td>
                    <Td className="font-medium">{s.name ?? "—"}</Td>
                    <Td>{s.job_title ?? "—"}</Td>
                    <Td className="capitalize">{s.role}</Td>
                    <Td>{s.reports_to_name ?? "—"}</Td>
                  </tr>
                  {isExpanded && (
                    <tr>
                      <Td colSpan={6} className="bg-gray-50">
                        <div className="py-3">
                          <div className="bg-white rounded-xl p-4">
                            <div className="flex items-center justify-between mb-3">
                              <h3 className="text-sm font-semibold text-gray-900">Staff details</h3>
                              <div className="flex items-center gap-3">
                                {s.locked_until && (
                                  <span className="inline-flex items-center gap-2 text-xs text-amber-700">
                                    Locked after too many wrong passwords
                                    <Button size="sm" onClick={() => unlock(s)}>
                                      Unlock
                                    </Button>
                                  </span>
                                )}
                                {!isEditing && (
                                  <button onClick={() => setIsEditing(true)} className="text-xs text-gray-500 hover:text-gray-800 inline-flex items-center gap-1">
                                    <Pencil size={12} />
                                    Edit
                                  </button>
                                )}
                              </div>
                            </div>

                            {isEditing ? (
                              <>
                                <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                                  <FormGroup>
                                    <Label>Username</Label>
                                    <Input value={editForm.username} onChange={(e) => setEditForm((f) => ({ ...f, username: e.target.value }))} />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>Name</Label>
                                    <Input value={editForm.name} onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))} />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>Job title</Label>
                                    <Dropdown
                                      value={editForm.job_title}
                                      onChange={(v) => setEditForm((f) => ({ ...f, job_title: v }))}
                                      placeholder="— Select —"
                                      options={JOB_TITLES.map((t) => ({ value: t, label: t }))}
                                    />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>
                                      System role
                                      {isProtected && <HelpHint text="This is the shop's primary admin account — its role is locked and can't be changed." />}
                                    </Label>
                                    <Dropdown
                                      value={editForm.role}
                                      onChange={(value) => setEditForm((f) => ({ ...f, role: value }))}
                                      options={[{ value: "staff", label: "Staff" }, { value: "admin", label: "Admin" }]}
                                      disabled={isProtected}
                                    />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>Joined date</Label>
                                    <DatePicker value={editForm.joined_date} onChange={(value) => setEditForm((f) => ({ ...f, joined_date: value }))} />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>NIC</Label>
                                    <Input value={editForm.nic} onChange={(e) => setEditForm((f) => ({ ...f, nic: e.target.value }))} />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>Phone</Label>
                                    <Input value={editForm.phone} onChange={(e) => setEditForm((f) => ({ ...f, phone: e.target.value }))} />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>Reports to</Label>
                                    <Dropdown
                                      value={editForm.reports_to}
                                      onChange={(v) => setEditForm((f) => ({ ...f, reports_to: v }))}
                                      placeholder="— None —"
                                      options={staffList.filter((x) => x.id !== s.id).map((x) => ({ value: String(x.id), label: x.name ?? x.username }))}
                                    />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>Salary ({sym()})</Label>
                                    <MoneyInput value={editForm.salary} onChange={(v) => setEditForm((f) => ({ ...f, salary: v }))} />
                                  </FormGroup>
                                </div>
                                <FormGroup>
                                  <Label>Address</Label>
                                  <Input value={editForm.address} onChange={(e) => setEditForm((f) => ({ ...f, address: e.target.value }))} />
                                </FormGroup>
                                <div className="grid grid-cols-3 gap-3">
                                  <FormGroup>
                                    <Label>Bank name</Label>
                                    <Input value={editForm.bank_name} onChange={(e) => setEditForm((f) => ({ ...f, bank_name: e.target.value }))} />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>Account number</Label>
                                    <Input
                                      value={editForm.bank_account_no}
                                      onChange={(e) => setEditForm((f) => ({ ...f, bank_account_no: e.target.value }))}
                                    />
                                  </FormGroup>
                                  <FormGroup>
                                    <Label>Account name</Label>
                                    <Input
                                      value={editForm.bank_account_name}
                                      onChange={(e) => setEditForm((f) => ({ ...f, bank_account_name: e.target.value }))}
                                    />
                                  </FormGroup>
                                </div>
                                {editError && <ErrorText>{editError}</ErrorText>}
                                {editSuccess && <SuccessText>{editSuccess}</SuccessText>}
                                <div className="flex gap-2 mt-2">
                                  <Button variant="primary" size="sm" onClick={() => saveEdit(s.id)}>
                                    Save changes
                                  </Button>
                                  <Button size="sm" onClick={() => setIsEditing(false)}>
                                    Cancel
                                  </Button>
                                  <Button size="sm" onClick={() => openResetPassword(s)} className="inline-flex items-center gap-1.5">
                                    <KeyRound size={12} />
                                    Reset password
                                  </Button>
                                  {s.id !== user?.id && !isProtected && (
                                    <Button variant="danger" size="sm" onClick={() => handleDeleteUser(s.id)}>
                                      Remove login
                                    </Button>
                                  )}
                                </div>
                              </>
                            ) : (
                              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                                <div>
                                  <p className="text-xs text-gray-500">Joined</p>
                                  <p className="text-gray-900">{formatDate(s.joined_date)}</p>
                                </div>
                                <div>
                                  <p className="text-xs text-gray-500">NIC</p>
                                  <p className="text-gray-900">{s.nic ?? "—"}</p>
                                </div>
                                <div>
                                  <p className="text-xs text-gray-500">Phone</p>
                                  <p className="text-gray-900">{s.phone ?? "—"}</p>
                                </div>
                                <div>
                                  <p className="text-xs text-gray-500">Reports to</p>
                                  <p className="text-gray-900">{s.reports_to_name ?? "—"}</p>
                                </div>
                                <div className="col-span-2">
                                  <p className="text-xs text-gray-500">Address</p>
                                  <p className="text-gray-900">{s.address ?? "—"}</p>
                                </div>
                                <div>
                                  <p className="text-xs text-gray-500">Salary</p>
                                  <p className="text-gray-900">{s.salary != null ? `${cur()}${s.salary.toLocaleString()}` : "—"}</p>
                                </div>
                                <div>
                                  <p className="text-xs text-gray-500">Bank</p>
                                  <p className="text-gray-900">{s.bank_name ? `${s.bank_name} (${s.bank_account_no ?? "—"})` : "—"}</p>
                                </div>
                              </div>
                            )}
                          </div>
                        </div>
                      </Td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </Table>
        {filteredStaff.length === 0 && <EmptyState bare title="No staff members match your search" actions={[{ label: "Clear search", onClick: () => setSearchQuery("") }]} />}
      </Card>

      {resettingUser && (
        <Modal
          size="sm"
          onClose={() => setResettingUser(null)}
          title="Reset password"
          footer={
            <>
              <Button onClick={() => setResettingUser(null)}>Cancel</Button>
              <Button variant="primary" onClick={submitResetPassword} disabled={resetSubmitting}>
                {resetSubmitting ? "Saving..." : "Set new password"}
              </Button>
            </>
          }
        >
              <p className="text-xs text-gray-500 mb-3">
                Sets a first password for <span className="font-medium text-gray-700">{resettingUser.name ?? resettingUser.username}</span> — no
                need for their old one. They choose their own when they next sign in, and anywhere they're signed in now is signed out.
              </p>
              <FormGroup>
                <Label>New password</Label>
                <Input
                  type="text"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder={`At least ${PASSWORD_MIN} characters`}
                  autoFocus
                />
              </FormGroup>
              {resetError && <ErrorText>{resetError}</ErrorText>}
        </Modal>
      )}
    </div>
  );
}
