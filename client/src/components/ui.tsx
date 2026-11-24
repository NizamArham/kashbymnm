import { CSSProperties, Fragment, ReactNode, useState, useRef, useEffect, useLayoutEffect, forwardRef } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { ChevronDown, ChevronUp, Check, Plus, CalendarDays, ChevronLeft, ChevronRight, ArrowUp, ArrowDown, ArrowRight, Minus, X, MoreVertical } from "lucide-react";
import { api, ApiRequestError } from "../lib/api";
import { useMoneyField } from "../lib/useMoneyField";
import { formatDate } from "../lib/dates";

// ---------------------------------------------------------------------
// UI standards for the whole app — use these instead of one-off values.
//
// Icons: lucide-react only, default stroke, one size scale —
//    12  inside chips, badges and text-xs links
//    14  the default: buttons, table actions, anything beside text-sm
//    16  leading icons in inputs, nav items, standalone icon buttons
//    18  dialog close (X) and card/section headers
//    20, 24  stat tiles          32+  empty-state artwork
//  A close button is always <X size={18} /> in text-gray-400 — never a
//  typed "✕".
// Dialogs: <Modal> only — a header (title, optional subtitle, close), a body
//    that scrolls when it has to, and a footer that stays put with the
//    actions. Never a hand-built "fixed inset-0" overlay.
// Buttons: <Button> (rounded-xl; sm = px-3 py-1.5 text-xs, md = px-4
//    py-2.5 text-sm), icon + label gap-1.5. Table-row actions: <RowActions>.
// Status / type labels: <Badge> only.
// Shape: dialogs rounded-2xl; inputs, buttons and cards rounded-xl;
//    notice boxes rounded-lg. Dialog titles text-base font-semibold.
// Colour: black, grey and white. Red marks an error or a destructive
//    action, amber a warning notice; nothing else.
// ---------------------------------------------------------------------

// A reference to another record (an invoice, a product) shown inline
// in a list or a sentence — a dotted underline (not a solid one, and
// no color change) so it reads as "this is a reference" rather than a
// primary navigation link, and stays discoverable on touch devices
// where hover never happens. stopPropagation is baked in since every
// real usage sits inside a row that already has its own click handler
// (e.g. to expand it) — without this, clicking the reference would
// also trigger that row's own click.
export function RefLink({ to, children, className }: { to: string; children: ReactNode; className?: string }) {
  const navigate = useNavigate();
  return (
    <span
      onClick={(e) => {
        e.stopPropagation();
        navigate(to);
      }}
      className={`cursor-pointer underline decoration-dotted decoration-gray-400 underline-offset-2 ${className ?? ""}`}
    >
      {children}
    </span>
  );
}

// Every page opens the same way: the title (and a line saying what the page is for) on the left, the page's main button(s) on the
// right, and — when the page has them — its tabs on a row underneath. `compact` is for a page that goes straight on to a pinned
// toolbar and wants the title row kept slim: no gap to speak of below it.
export function PageHeader({ title, subtitle, action, tabs, compact = false }: { title: string; subtitle?: string; action?: ReactNode; tabs?: ReactNode; compact?: boolean }) {
  return (
    <div className={compact ? "mb-3" : "mb-6"}>
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">{title}</h1>
          {subtitle && <p className="text-sm text-gray-500 mt-0.5">{subtitle}</p>}
        </div>
        {action}
      </div>
      {tabs && <div className="mt-4">{tabs}</div>}
    </div>
  );
}

// flatOnPhone: a card that is only a card on a wide screen. On a phone its contents are cards themselves (a list of row
// cards), so wrapping them in another bordered box would be a card inside a card; there the wrapper drops its box.
// (Written with lg: classes rather than max-lg: ones, so a caller's padding override for the wide layout is lg:p-0, not p-0.)
export function Card({ children, className = "", flatOnPhone = false }: { children: ReactNode; className?: string; flatOnPhone?: boolean }) {
  const box = flatOnPhone ? "lg:bg-white lg:border lg:border-gray-200 lg:rounded-2xl lg:p-5 lg:shadow-sm" : "bg-white border border-gray-200 rounded-2xl p-5 shadow-sm";
  return <div className={`${box} ${className}`}>{children}</div>;
}

// deltaPct is optional and purely additive — every existing call site
// without it renders exactly as before. When present, it's read as
// "% change vs whatever the caller considers the comparison period"
// (e.g. the same-length window immediately before the current one).
//
// The delta line is kept to a single line no matter how narrow the card
// gets: whitespace-nowrap stops it wrapping to a second line, and the
// card's own overflow-hidden + the text's truncate clip anything that
// doesn't fit (with an ellipsis) rather than spilling outside the card.
export function StatCard({ label, value, deltaPct }: { label: string; value: string; deltaPct?: number | null }) {
  const showDelta = deltaPct != null && Number.isFinite(deltaPct);
  const isUp = showDelta && deltaPct! > 0.05;
  const isDown = showDelta && deltaPct! < -0.05;
  return (
    <div className="bg-white border border-gray-200 rounded-2xl p-5 shadow-sm overflow-hidden">
      <div className="text-xs text-gray-500 mb-1">{label}</div>
      <div className="text-2xl font-semibold text-gray-900">{value}</div>
      {showDelta && (
        <div
          className={`mt-1.5 flex items-center gap-1 text-xs font-medium whitespace-nowrap ${
            isUp ? "text-green-600" : isDown ? "text-red-500" : "text-gray-500"
          }`}
        >
          {isUp ? <ArrowUp size={12} className="flex-shrink-0" /> : isDown ? <ArrowDown size={12} className="flex-shrink-0" /> : <Minus size={12} className="flex-shrink-0" />}
          <span className="truncate">{Math.abs(deltaPct!).toFixed(1)}% vs prev.</span>
        </div>
      )}
    </div>
  );
}

export function Button({
  children,
  onClick,
  type = "button",
  variant = "default",
  size = "md",
  disabled,
  className = "",
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  type?: "button" | "submit";
  variant?: "default" | "primary" | "danger";
  size?: "sm" | "md";
  disabled?: boolean;
  className?: string;
  title?: string;
}) {
  const base = "font-medium rounded-xl transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed";
  const sizes = size === "sm" ? "px-3 py-1.5 text-xs" : "px-4 py-2.5 text-sm";
  const variants = {
    default: "bg-white border border-gray-200 text-gray-700 hover:bg-gray-50",
    primary: "bg-black text-white hover:bg-gray-800",
    danger: "bg-red-50 text-red-600 border border-red-200 hover:bg-red-100",
  };
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`${base} ${sizes} ${variants[variant]} ${className}`}
    >
      {children}
    </button>
  );
}

export const Input = forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(function Input(props, ref) {
  const { className = "", ...rest } = props;
  return (
    <input
      {...rest}
      ref={ref}
      className={`w-full px-3.5 py-2.5 bg-white border border-gray-200 rounded-xl focus:outline-none focus:border-gray-400 focus:ring-2 focus:ring-gray-100 text-sm transition-all duration-200 ${className}`}
    />
  );
});

// A money amount typed with thousands commas ("120,000"). The value and onChange speak plain digits ("120000"), so it drops in
// where a type="number" box was: <MoneyInput value={amount} onChange={setAmount} />
// bare: no standard box styling — for a field that brings all of its own (a big figure in a dialog).
export const MoneyInput = forwardRef<
  HTMLInputElement,
  Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "type" | "inputMode"> & { value: string; onChange: (raw: string) => void; bare?: boolean }
>(function MoneyInput({ value, onChange, className = "", bare = false, ...rest }, forwarded) {
  const field = useMoneyField(value, onChange);
  const { ref: own, ...props } = field;
  const setRef = (el: HTMLInputElement | null) => {
    own.current = el;
    if (typeof forwarded === "function") forwarded(el);
    else if (forwarded) forwarded.current = el;
  };
  if (bare) return <input {...rest} {...props} ref={setRef} className={`tabular-nums ${className}`} />;
  return <Input {...rest} {...props} ref={setRef} className={`tabular-nums ${className}`} />;
});

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  const { className = "", children, ...rest } = props;
  return (
    <select
      {...rest}
      className={`w-full px-3.5 py-2.5 bg-white border border-gray-200 rounded-xl focus:outline-none focus:border-gray-400 focus:ring-2 focus:ring-gray-100 text-sm transition-all duration-200 ${className}`}
    >
      {children}
    </select>
  );
}

export interface DropdownOption {
  value: string;
  label: string;
  sublabel?: string;
  // Extra text a search also matches (a SKU or barcode, say) without it being shown in the list.
  keywords?: string;
}

// Custom-styled dropdown replacing the plain native <select> for a more
// deliberate look — used for Category, Sub-category, Supplier, Gender,
// and (with searchable=true) long lists like "pick an existing product"
// where scrolling alone isn't practical.
export function Dropdown({
  value,
  onChange,
  options,
  placeholder = "— Select —",
  disabled = false,
  searchable = false,
  onCreateNew,
  createNewLabel = "+ Add new",
  size = "md",
  menuClassName = "",
  onSearchEnter,
}: {
  value: string;
  onChange: (value: string) => void;
  options: DropdownOption[];
  placeholder?: string;
  disabled?: boolean;
  searchable?: boolean;
  onCreateNew?: () => void;
  createNewLabel?: string;
  // "sm" is for dropdowns sitting inside a table row (inline edit): the
  // same text size and a row-friendly height, so editing a row doesn't
  // make it taller than its neighbours.
  size?: "sm" | "md";
  // Extra classes for the open list — e.g. a minimum width when the trigger
  // itself is narrow (a country-code picker) but the options need room.
  menuClassName?: string;
  // Searchable only: Enter in the search box (a barcode scanner ends a scan with it). Return true if the text was dealt
  // with — an exact SKU or barcode, say — and the list closes; otherwise Enter picks the one match, if there is only one.
  onSearchEnter?: (query: string) => boolean;
}) {
  const compact = size === "sm";
  const [open, setOpen] = useState(false);
  // Where the open list sits on screen. It is drawn on the top layer (like the ⋯ menus), not inside the field's own box, so a scrolling
  // panel or a card that clips its edges can never cut part of the list off.
  const [pos, setPos] = useState<{ left: number; width: number; top?: number; bottom?: number; maxHeight: number } | null>(null);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      const target = e.target as Node;
      if (ref.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
      setQuery("");
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Puts the list under the field, or above it when there isn't room below (a field low in a modal or in the POS details panel), and
  // never taller than the room it has, so every option can be reached by scrolling the list.
  function place() {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const wanted = Math.min(300, options.length * (compact ? 30 : 42) + 12 + (onCreateNew ? 44 : 0));
    const up = below < wanted && above > below;
    setPos({
      left: r.left,
      width: r.width,
      ...(up ? { bottom: window.innerHeight - r.top + 6 } : { top: r.bottom + 6 }),
      maxHeight: Math.max(120, Math.min(300, up ? above : below)),
    });
  }

  // While it is open the list follows its field if the page scrolls or the window changes size.
  useEffect(() => {
    if (!open) return;
    const follow = (e: Event) => {
      if (panelRef.current?.contains(e.target as Node)) return;
      place();
    };
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, options.length, compact]);

  // A list wider than its field (a minimum width) mustn't run off the right edge of the screen.
  useLayoutEffect(() => {
    if (!open || !pos || !panelRef.current) return;
    const r = panelRef.current.getBoundingClientRect();
    if (r.right > window.innerWidth - 8) {
      const left = Math.max(8, window.innerWidth - 8 - r.width);
      if (Math.abs(left - pos.left) > 1) setPos({ ...pos, left });
    }
  }, [open, pos]);

  function toggleOpen() {
    if (!open) place();
    setOpen((o) => !o);
  }

  // Opens (never toggles closed) — for the searchable variant's trigger,
  // which is a real text input: focusing it should always open the list,
  // the same way any combobox does, rather than the open/close toggle a
  // button gets on click.
  function openPanel() {
    if (!open) {
      place();
      setOpen(true);
      setQuery("");
    }
  }

  const selected = options.find((o) => o.value === value);
  const filteredOptions =
    searchable && query.trim()
      ? options.filter(
          (o) =>
            o.label.toLowerCase().includes(query.trim().toLowerCase()) ||
            o.sublabel?.toLowerCase().includes(query.trim().toLowerCase()) ||
            o.keywords?.toLowerCase().includes(query.trim().toLowerCase())
        )
      : options;

  return (
    <div className="relative" ref={ref}>
      {searchable ? (
        <div className="relative">
          <input
            ref={searchInputRef}
            type="text"
            disabled={disabled}
            value={open ? query : selected?.label ?? ""}
            onFocus={openPanel}
            onChange={(e) => {
              setQuery(e.target.value);
              if (!open) openPanel();
            }}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || !query.trim()) return;
              e.preventDefault();
              if (onSearchEnter?.(query.trim())) {
                setOpen(false);
                setQuery("");
              } else if (filteredOptions.length === 1) {
                onChange(filteredOptions[0].value);
                setOpen(false);
                setQuery("");
              }
            }}
            placeholder={placeholder}
            className={`w-full ${compact ? "h-7 px-2 pr-6 text-xs rounded-lg" : "px-3.5 py-2.5 pr-8 text-sm rounded-xl"} bg-white border text-gray-900 placeholder:text-gray-400 transition-all duration-200
              ${disabled ? "opacity-50 cursor-not-allowed bg-gray-50" : "hover:border-gray-300"}
              ${open ? "border-gray-400 ring-2 ring-gray-100" : "border-gray-200"}`}
          />
          <ChevronDown
            size={compact ? 12 : 15}
            className={`pointer-events-none absolute ${compact ? "right-2" : "right-3.5"} top-1/2 -translate-y-1/2 text-gray-400 transition-transform ${
              open ? "rotate-180" : ""
            }`}
          />
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          onClick={toggleOpen}
          className={`w-full flex items-center justify-between gap-1.5 ${compact ? "h-7 px-2 text-xs rounded-lg" : "px-3.5 py-2.5 text-sm rounded-xl"} bg-white border text-left transition-all duration-200
            ${disabled ? "opacity-50 cursor-not-allowed bg-gray-50" : "hover:border-gray-300"}
            ${open ? "border-gray-400 ring-2 ring-gray-100" : "border-gray-200"}`}
        >
          <span className={`${selected ? "text-gray-900" : "text-gray-400"} ${compact ? "min-w-0 truncate" : ""}`}>{selected ? selected.label : placeholder}</span>
          <ChevronDown size={compact ? 12 : 15} className={`flex-shrink-0 text-gray-400 transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
      )}

      {open &&
        !disabled &&
        pos &&
        createPortal(
        <div
          ref={panelRef}
          style={{ position: "fixed", left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom }}
          className={`z-[90] ${compact ? "min-w-[9rem] rounded-xl" : "rounded-2xl"} bg-white border border-gray-200 shadow-xl overflow-hidden ${menuClassName}`}
        >
          {/* Searching happens directly in the trigger input above (when
              searchable) — no separate search box in the panel anymore. */}
          <div className="overflow-y-auto p-1.5" style={{ maxHeight: Math.min(288, pos.maxHeight) }}>
            {filteredOptions.length === 0 ? (
              onCreateNew ? (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    setQuery("");
                    onCreateNew();
                  }}
                  className="w-full flex items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-left text-gray-900 font-medium hover:bg-gray-50 transition-colors"
                >
                  <span className="flex-shrink-0 w-5 h-5 rounded-full bg-gray-100 flex items-center justify-center">
                    <Plus size={12} />
                  </span>
                  {query.trim() ? `${createNewLabel} "${query.trim()}"` : createNewLabel}
                </button>
              ) : (
                <div className="px-3 py-2.5 text-sm text-gray-500">No matches</div>
              )
            ) : (
              filteredOptions.map((opt) => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                      setQuery("");
                    }}
                    className={`w-full flex items-center justify-between gap-2 rounded-lg ${compact ? "px-2.5 py-1.5 text-xs" : "px-3 py-2.5 text-sm"} text-left transition-colors ${
                      isSelected ? "bg-gray-50 font-medium text-gray-900" : "text-gray-700 hover:bg-gray-50"
                    }`}
                  >
                    <span className="truncate">
                      {opt.label}
                      {opt.sublabel && <span className="text-gray-500 ml-1.5 text-xs font-normal">{opt.sublabel}</span>}
                    </span>
                    {isSelected && <Check size={14} className="flex-shrink-0 text-gray-900" />}
                  </button>
                );
              })
            )}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}

// Tap a common reason instead of typing one from scratch every time —
// "Other" reveals a free-text field for anything that doesn't fit the
// presets. `value` is always the final reason string (a preset's own
// text, or whatever was typed under "Other"), so callers don't need to
// know which mode produced it.
export function ReasonPicker({
  value,
  onChange,
  presets,
  placeholder = "Type reason...",
}: {
  value: string;
  onChange: (value: string) => void;
  presets: string[];
  placeholder?: string;
}) {
  const [customMode, setCustomMode] = useState(() => value !== "" && !presets.includes(value));

  return (
    <div>
      <div className="flex flex-wrap gap-1.5">
        {presets.map((p) => (
          <button
            key={p}
            type="button"
            onClick={() => {
              setCustomMode(false);
              onChange(p);
            }}
            className={`px-3 py-1.5 rounded-full text-xs font-medium border transition ${
              !customMode && value === p
                ? "bg-black text-white border-black"
                : "border-gray-200 text-gray-600 hover:border-gray-400"
            }`}
          >
            {p}
          </button>
        ))}
        <button
          type="button"
          onClick={() => {
            setCustomMode(true);
            onChange("");
          }}
          className={`px-3 py-1.5 rounded-full text-xs font-medium border transition ${
            customMode ? "bg-black text-white border-black" : "border-gray-200 text-gray-600 hover:border-gray-400"
          }`}
        >
          Other
        </button>
      </div>
      {customMode && (
        <Input className="mt-2" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoFocus />
      )}
    </div>
  );
}

const REASON_OTHER = "__other__";

// Same idea as ReasonPicker (tap a common reason, or type your own) but
// as one compact dropdown row instead of a block of wrapping chips —
// for tight spaces like an inline row-expansion where every extra line
// of height is felt.
export function ReasonDropdown({
  value,
  onChange,
  presets,
  placeholder = "Type reason...",
}: {
  value: string;
  onChange: (value: string) => void;
  presets: string[];
  placeholder?: string;
}) {
  const [customMode, setCustomMode] = useState(() => value !== "" && !presets.includes(value));

  return (
    <div>
      <Dropdown
        value={customMode ? REASON_OTHER : value}
        onChange={(v) => {
          if (v === REASON_OTHER) {
            setCustomMode(true);
            onChange("");
          } else {
            setCustomMode(false);
            onChange(v);
          }
        }}
        placeholder="Select a reason"
        options={[...presets.map((p) => ({ value: p, label: p })), { value: REASON_OTHER, label: "Other — type your own" }]}
      />
      {customMode && (
        <Input className="mt-2" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoFocus />
      )}
    </div>
  );
}

export function Label({ children }: { children: ReactNode }) {
  return <label className="block text-xs font-medium text-gray-500 mb-1.5">{children}</label>;
}

// A small muted "?" — sits inline next to a label/heading, wherever a
// longer explanation would otherwise sit as permanent on-page text. Shows
// its tip on hover (desktop) and tap (touch, since hover never fires
// there); tapping elsewhere closes it.
// The tip is drawn on the very top layer (outside the page's own layout, like the row menus): a card that clips its contents, a pinned
// table header or a dialog can never cover or cut it off. It sits under the "?" — or above it when there is no room below — and is kept
// inside the screen; scrolling or resizing closes it.
export function HelpHint({ text, className = "" }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    const close = () => setOpen(false);
    document.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  // Place the tip once it has rendered and can be measured.
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const btn = ref.current;
    const tip = tipRef.current;
    if (!btn || !tip) return;
    const r = btn.getBoundingClientRect();
    const w = tip.offsetWidth;
    const h = tip.offsetHeight;
    const left = Math.max(8, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 8));
    const below = r.bottom + 6;
    const top = below + h <= window.innerHeight - 8 ? below : Math.max(8, r.top - 6 - h);
    setPos({ left, top });
  }, [open, text]);

  return (
    <span className={`relative inline-flex align-middle ml-1 ${className}`} ref={ref}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        className="w-4 h-4 flex items-center justify-center rounded-full bg-gray-200 text-gray-600 text-xs font-bold leading-none hover:bg-gray-300 hover:text-gray-800 transition-colors"
        aria-label="More info"
      >
        ?
      </button>
      {open &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            style={{ position: "fixed", left: pos?.left ?? 0, top: pos?.top ?? 0, visibility: pos ? "visible" : "hidden" }}
            className="pointer-events-none z-[200] w-72 max-w-[85vw] rounded-lg bg-gray-900 px-3.5 py-2.5 text-xs leading-relaxed text-white shadow-lg"
          >
            {text}
          </div>,
          document.body
        )}
    </span>
  );
}

// Every dialog in the app. The header and the footer never scroll away — only
// the body between them does — so the title and the action buttons are always
// in reach however long the content gets. Escape and a click outside close it
// (only the top-most one, when a dialog opens another).
//   size   — one of four widths, chosen by what the dialog is for:
//              sm 448px  a question or a one-field prompt (confirm, reason, a single amount)
//              md 576px  a form with several fields (the default)
//              lg 896px  two columns, steps, or a table
//              xl 1024px the biggest two-panel flows only (the exchange order, step wizards)
//   footer — the action buttons, right-aligned (usually Cancel then the main one)
//   stacked — set when it opens on top of another dialog
//   height — a fixed panel height instead of "as tall as the content" (wizards
//            with side-by-side columns); flush — a body with no padding that
//            doesn't scroll itself, for content that lays out and scrolls its own columns
const MODAL_WIDTH = { sm: "max-w-md", md: "max-w-xl", lg: "max-w-4xl", xl: "max-w-5xl" } as const;
const openModals: symbol[] = [];

export function Modal({
  title,
  subtitle,
  onClose,
  children,
  footer,
  size = "md",
  stacked = false,
  dismissOnBackdrop = true,
  height,
  flush = false,
  widthClass,
  tabs,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof MODAL_WIDTH;
  stacked?: boolean;
  dismissOnBackdrop?: boolean;
  height?: string;
  flush?: boolean;
  // A width of its own for the rare dialog that is a picture of something with fixed proportions (the cheque) rather than a form.
  widthClass?: string;
  tabs?: ReactNode;
}) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const id = Symbol("modal");
    openModals.push(id);
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && openModals[openModals.length - 1] === id) closeRef.current();
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const at = openModals.indexOf(id);
      if (at >= 0) openModals.splice(at, 1);
    };
  }, []);

  return (
    <div
      className={`fixed inset-0 ${stacked ? "z-[70]" : "z-50"} flex items-center justify-center bg-black/50 p-4`}
      onClick={dismissOnBackdrop ? onClose : undefined}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={`flex ${height ?? "max-h-[calc(100dvh-2rem)]"} w-full ${widthClass ?? MODAL_WIDTH[size]} flex-col overflow-hidden rounded-2xl bg-white shadow-2xl`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-shrink-0 items-start justify-between gap-4 border-b border-gray-100 px-6 py-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-gray-900">{title}</h2>
            {subtitle && <p className="mt-0.5 text-xs text-gray-500">{subtitle}</p>}
          </div>
          {tabs && <div className="hidden flex-shrink-0 self-center sm:block">{tabs}</div>}
          <button type="button" onClick={onClose} aria-label="Close" className="-mr-1 flex-shrink-0 rounded-lg p-1 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600">
            <X size={18} />
          </button>
        </div>
        {/* On a phone there is no room beside the title, so the strip gets its own band. */}
        {tabs && <div className="flex-shrink-0 border-b border-gray-100 px-6 py-2.5 sm:hidden">{tabs}</div>}
        {/* A table's pinned header sticks to the very top of this scrolling body, not below the page's own top bar (the page sets that
            via --sticky-top). The body has 1.25rem of top padding, which a pinned header would otherwise sit below, so offset for it. */}
        <div
          className={flush ? "min-h-0 flex-1 overflow-hidden" : "min-h-0 flex-1 overflow-y-auto px-6 py-5"}
          style={{ "--sticky-top": flush ? "0px" : "-1.25rem" } as CSSProperties}
        >
          {children}
        </div>
        {footer && (
          <div className="flex flex-shrink-0 flex-wrap items-center justify-end gap-2 border-t border-gray-100 bg-gray-50 px-6 py-3.5">{footer}</div>
        )}
      </div>
    </div>
  );
}

export function FormGroup({ children }: { children: ReactNode }) {
  return <div className="mb-4">{children}</div>;
}

export function ErrorText({ children }: { children: ReactNode }) {
  return <div className="text-xs text-red-500 mt-1.5">{children}</div>;
}

export function SuccessText({ children }: { children: ReactNode }) {
  return <div className="text-xs text-green-600 mt-1.5">{children}</div>;
}

export function HelperText({ children }: { children: ReactNode }) {
  return <p className="text-xs text-gray-500 mt-1">{children}</p>;
}

// A way forward from an empty page: what to open, add or widen. "primary" is the thing to create (a black button); the others
// are pointers to somewhere that does have something ("2 packed, waiting to dispatch →").
export interface EmptyAction {
  label: string;
  onClick: () => void;
  primary?: boolean;
}

// A list of actions may hold "nothing" entries (a condition that was false), which are simply skipped.
export type EmptyActions = (EmptyAction | null | false | undefined)[];

// bare: for an empty list that already sits inside a card — no box of its own.
export function EmptyState({ icon: Icon, title, subtitle, actions, bare }: { icon?: any; title: string; subtitle?: string; actions?: EmptyActions; bare?: boolean }) {
  const shown = (actions ?? []).filter((a): a is EmptyAction => !!a);
  return (
    <div className={bare ? "text-center py-10 px-4" : "text-center py-16 bg-white border border-gray-200 rounded-2xl px-4"}>
      {Icon && <Icon size={48} className="text-gray-300 mx-auto mb-3" />}
      <h3 className="text-base font-medium text-gray-700">{title}</h3>
      {subtitle && <p className="text-sm text-gray-500 mt-1">{subtitle}</p>}
      {shown.length > 0 && (
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          {shown.map((a) => (
            <button
              key={a.label}
              type="button"
              onClick={a.onClick}
              className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-medium transition focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 ${
                a.primary ? "bg-black text-white hover:bg-gray-800" : "border border-gray-200 bg-white text-gray-900 hover:bg-gray-50"
              }`}
            >
              {a.label}
              {!a.primary && <ArrowRight size={14} className="text-gray-400" />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// A table scrolls sideways only when it really is wider than its box. Until then the wrapper clips instead of scrolling:
// a scrolling wrapper would trap the header, and a header can only stay pinned to the top of the page (see Th) when none of its
// ancestors is a scroll container.
export function Table({ children, className = "" }: { children: ReactNode; className?: string }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const table = wrap?.firstElementChild as HTMLElement | null;
    if (!wrap || !table || typeof ResizeObserver === "undefined") return;
    const measure = () => setWide(table.scrollWidth > wrap.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    ro.observe(table);
    return () => ro.disconnect();
  }, []);
  return (
    <div ref={wrapRef} className={wide ? "overflow-x-auto" : "overflow-x-clip"}>
      <table className={`w-full text-sm ${className}`}>{children}</table>
    </div>
  );
}

// children is optional: an empty header cell (an actions column) is normal.
// align="right" is for money and other figures: the column's header and every cell in it line up on the right edge, so the
// digits stack by place value. (Table cells already use tabular figures — see index.css.)
// The header row stays pinned while a long list scrolls under it (--sticky-top is how far down: 0, unless the page has its own
// pinned bar above the table). Its bottom line is an inset shadow, not a border: a collapsed border doesn't travel with a pinned cell.
export function Th({ children, className = "", align }: { children?: ReactNode; className?: string; align?: "right" }) {
  return (
    <th
      className={`${align === "right" ? "text-right" : "text-left"} sticky top-[var(--sticky-top,0px)] z-[5] bg-white px-3 py-2.5 text-xs font-medium text-gray-500 shadow-[inset_0_-1px_0_0_#f3f4f6] ${className}`}
    >
      {children}
    </th>
  );
}

// A clickable <Th> that shows the active sort column/direction — pairs
// with the useSortableData hook (lib/useSortableData.ts). Generic over
// the caller's own sort-key union so every table gets its own type-safe
// set of sortable columns without redeclaring this component.
export function SortHeader<K extends string>({
  label,
  sortKey,
  activeKey,
  dir,
  onClick,
  align,
  className = "",
}: {
  label: string;
  sortKey: K;
  activeKey: K;
  dir: "asc" | "desc";
  onClick: (key: K) => void;
  align?: "right";
  className?: string;
}) {
  const isActive = activeKey === sortKey;
  return (
    <Th className={`${align === "right" ? "text-right" : ""} ${className}`}>
      <button
        onClick={() => onClick(sortKey)}
        className={`inline-flex items-center gap-1 hover:text-gray-700 transition-colors ${
          align === "right" ? "flex-row-reverse" : ""
        } ${isActive ? "text-gray-900" : ""}`}
      >
        {label}
        {isActive ? dir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} /> : null}
      </button>
    </Th>
  );
}

// Every body cell is at least h-11 (44px) tall, and a row is as tall as its tallest cell — so every one-line row in every list
// is the same height, and a row only grows when its content really needs two lines. (Sales and the Cash book page their rows
// by this height: keep ROW_HEIGHT / TABLE_ROW_HEIGHT in step with it.)
export function Td({
  children,
  colSpan,
  className = "",
  title,
  align,
}: {
  children: ReactNode;
  colSpan?: number;
  className?: string;
  title?: string;
  align?: "right";
}) {
  return (
    <td colSpan={colSpan} title={title} className={`h-11 px-3 py-1.5 border-b border-gray-50 text-gray-700 ${align === "right" ? "text-right whitespace-nowrap" : ""} ${className}`}>
      {children}
    </td>
  );
}

export interface RowAction {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  // Plain until hovered, then tinted: "good" green, "bad" red.
  tone?: "default" | "good" | "bad";
  disabled?: boolean;
}

// A table row's inline actions as one tidy segmented button group — equal
// 28px-high buttons divided by hairlines, neutral until hovered. Icon-only
// (the label is the tooltip and the screen-reader name) so a row of four
// actions stays compact.
export function RowActions({ actions }: { actions: RowAction[] }) {
  const hover = {
    default: "hover:bg-gray-100 hover:text-gray-900",
    good: "hover:bg-green-50 hover:text-green-700",
    bad: "hover:bg-red-50 hover:text-red-600",
  };
  return (
    <div className="inline-flex items-center divide-x divide-gray-200 overflow-hidden rounded-lg border border-gray-200 bg-white shadow-sm">
      {actions.map((action) => (
        <button
          key={action.label}
          type="button"
          onClick={action.onClick}
          disabled={action.disabled}
          title={action.label}
          aria-label={action.label}
          className={`inline-flex h-7 w-8 items-center justify-center text-gray-500 transition-colors focus:outline-none focus-visible:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40 ${hover[action.tone ?? "default"]}`}
        >
          {action.icon}
        </button>
      ))}
    </div>
  );
}

// The "three dots" button at the end of a row, opening a small list of actions.
// The list is drawn above everything else (not inside the table), so a table
// that scrolls or clips its content can't cut it off, and it opens upward when
// there's no room below. Give it a `label` and it's a labelled button with a
// chevron instead ("Points ▾"), for a group of related actions in a panel.
export function ActionMenu({
  items,
  label,
  icon,
  align = "right",
  triggerClassName = "",
}: {
  // `group` puts a small heading above the first item of each run of items that share it ("Points", "Store credit"...).
  items: { label: string; icon?: ReactNode; onClick: () => void; danger?: boolean; group?: string }[];
  label?: string;
  icon?: ReactNode;
  align?: "left" | "right";
  triggerClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number; left: number; up: boolean }>({ top: 0, right: 0, left: 0, up: false });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  function toggle(e: React.MouseEvent) {
    e.stopPropagation();
    if (!open && buttonRef.current) {
      const r = buttonRef.current.getBoundingClientRect();
      const roomBelow = window.innerHeight - r.bottom;
      const needed = items.length * 38 + 12 + (items.some((i) => i.group) ? 90 : 0);
      setPos({
        top: roomBelow < needed ? r.top : r.bottom,
        right: window.innerWidth - r.right,
        // A menu that hangs off the left edge of its button mustn't run off the right edge of the screen.
        left: Math.max(8, Math.min(r.left, window.innerWidth - 216)),
        up: roomBelow < needed,
      });
    }
    setOpen((o) => !o);
  }

  useEffect(() => {
    if (!open) return;
    function close(e: Event) {
      if (menuRef.current?.contains(e.target as Node) || buttonRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <>
      {label ? (
        <button
          ref={buttonRef}
          type="button"
          onClick={toggle}
          aria-haspopup="menu"
          aria-expanded={open}
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl border border-gray-200 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 transition hover:bg-gray-50 ${triggerClassName}`}
        >
          {icon}
          {label}
          <ChevronDown size={12} className="text-gray-400" />
        </button>
      ) : (
        <button
          ref={buttonRef}
          type="button"
          onClick={toggle}
          title="Actions"
          aria-label="Actions"
          className="rounded-lg p-1.5 text-gray-400 transition hover:bg-gray-100 hover:text-gray-700"
        >
          <MoreVertical size={16} />
        </button>
      )}
      {open &&
        createPortal(
          <div
            ref={menuRef}
            onClick={(e) => e.stopPropagation()}
            style={{ position: "fixed", ...(align === "left" ? { left: pos.left } : { right: pos.right }), ...(pos.up ? { bottom: window.innerHeight - pos.top + 4 } : { top: pos.top + 4 }) }}
            className={`z-[80] rounded-xl border border-gray-200 bg-white py-1 shadow-lg ${items.some((i) => i.group) ? "w-60" : "w-52"}`}
          >
            {items.map((item, i) => (
              <Fragment key={item.label}>
                {item.group && item.group !== items[i - 1]?.group && (
                  <p className={`px-3.5 pb-1 pt-2 text-xs text-gray-500 ${i > 0 ? "mt-1 border-t border-gray-100" : ""}`}>{item.group}</p>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    item.onClick();
                  }}
                  className={`flex w-full items-center gap-2 px-3.5 py-2 text-left text-sm transition ${
                    item.danger ? "text-red-600 hover:bg-red-50" : "text-gray-700 hover:bg-gray-50"
                  }`}
                >
                  {item.icon}
                  {item.label}
                </button>
              </Fragment>
            ))}
          </div>,
          document.body
        )}
    </>
  );
}

// Mobile replacement for a table row — used below `lg` where a wide table
// with 5+ columns stops being readable. One RowCard per record; put the
// most important 1-2 fields up top and secondary numbers in the stat strip.
export function RowCard({
  children,
  onClick,
  className = "",
}: {
  children: ReactNode;
  onClick?: () => void;
  className?: string;
}) {
  return (
    <div
      onClick={onClick}
      className={`bg-white border border-gray-200 rounded-xl p-3.5 ${
        onClick ? "cursor-pointer active:bg-gray-50 transition-colors" : ""
      } ${className}`}
    >
      {children}
    </div>
  );
}

// A row of small label/value stats inside a RowCard (qty, price, totals,
// etc.) — labels are uppercase and muted, values are the emphasis.
export function RowCardStats({ children }: { children: ReactNode }) {
  return <div className="flex items-center gap-5 mt-2.5 pt-2.5 border-t border-gray-100">{children}</div>;
}

export function RowCardStat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <p className="text-xs text-gray-500 uppercase tracking-wide">{label}</p>
      <p className="text-sm font-semibold text-gray-900 mt-0.5">{value}</p>
    </div>
  );
}

// The one status / type label used everywhere in the app — the same quiet
// look on every page: black text on a light grey pill, no border, nothing
// that pulls the eye. What a label means is carried by its words (Paid,
// Unpaid, Bounced...), not by colour or weight. `tone` is still accepted so
// callers can say what kind of state it is, but it no longer changes the
// look — if a state ever needs to stand out again, this is the one place
// to do it.
export type BadgeTone = "success" | "warning" | "danger" | "neutral" | "outline";

export function Badge({ label }: { label: string; tone?: BadgeTone }) {
  return (
    <span className="inline-block whitespace-nowrap rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-900 first-letter:uppercase">
      {label}
    </span>
  );
}

export function paymentStatusTone(status: string): "success" | "warning" | "danger" {
  if (status === "paid") return "success";
  if (status === "partial") return "warning";
  return "danger";
}

export function inventoryStatusTone(status: string): "success" | "warning" | "danger" | "neutral" {
  if (status === "available") return "success";
  if (status === "sold") return "neutral";
  return "danger";
}

export function deliveryStatusTone(status: string): "success" | "warning" | "danger" | "neutral" {
  if (status === "delivered") return "success";
  if (status === "shipped") return "warning";
  if (status === "returned") return "danger";
  return "neutral";
}

// stretch: on a phone the options share one row, full width, instead of wrapping onto a second line.
export function TabToggle<T extends string>({
  value,
  onChange,
  options,
  stretch,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string; count?: number }[];
  stretch?: boolean;
}) {
  return (
    <div className={`bg-gray-100 rounded-xl p-1 gap-1 ${stretch ? "flex w-full sm:inline-flex sm:w-auto sm:flex-wrap" : "inline-flex flex-wrap"}`}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          onClick={() => onChange(opt.value)}
          className={`py-1.5 text-sm font-medium rounded-lg transition-all ${stretch ? "flex-1 whitespace-nowrap px-2 sm:flex-none sm:px-4" : "px-4"} ${
            value === opt.value ? "bg-white text-gray-900 shadow-sm" : "text-gray-500 hover:text-gray-700"
          }`}
        >
          {opt.label}
          {opt.count !== undefined && <span className="ml-1.5 text-xs font-normal tabular-nums text-gray-400">{opt.count.toLocaleString()}</span>}
        </button>
      ))}
    </div>
  );
}

export function NewSupplierModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (supplier: { id: number; name: string; supplier_code: string }) => void;
}) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [city, setCity] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleCreate() {
    setError(null);
    if (!name.trim()) {
      setError("Supplier name is required");
      return;
    }
    setSubmitting(true);
    try {
      const created = await api.post<{ id: number; name: string; supplier_code: string }>("/suppliers", {
        name: name.trim(),
        phone: phone.trim() || undefined,
        city: city.trim() || undefined,
      });
      onCreated(created);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Failed to create supplier");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      size="sm"
      stacked
      onClose={onClose}
      title="New supplier"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={submitting} onClick={handleCreate}>
            {submitting ? "Creating..." : "Create supplier"}
          </Button>
        </>
      }
    >
        <FormGroup>
          <Label>Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </FormGroup>
        <FormGroup>
          <Label>Phone</Label>
          <Input value={phone} onChange={(e) => setPhone(e.target.value)} />
        </FormGroup>
        <FormGroup>
          <Label>City</Label>
          <Input value={city} onChange={(e) => setCity(e.target.value)} />
        </FormGroup>
        {error && <ErrorText>{error}</ErrorText>}
    </Modal>
  );
}

export function NewCategoryModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (category: { id: number; name: string; sub_categories: { id: number; name: string }[] }) => void;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleCreate() {
    setError(null);
    if (!name.trim()) {
      setError("Category name is required");
      return;
    }
    setSubmitting(true);
    try {
      const created = await api.post<{ id: number; name: string; sub_categories: { id: number; name: string }[] }>(
        "/categories",
        { name: name.trim() }
      );
      onCreated(created);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Failed to create category");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      size="sm"
      stacked
      onClose={onClose}
      title="New category"
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={submitting} onClick={handleCreate}>
            {submitting ? "Creating..." : "Create category"}
          </Button>
        </>
      }
    >
        <FormGroup>
          <Label>Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </FormGroup>
        {error && <ErrorText>{error}</ErrorText>}
    </Modal>
  );
}

export function NewSubCategoryModal({
  categoryId,
  categoryName,
  onClose,
  onCreated,
}: {
  categoryId: number;
  categoryName: string;
  onClose: () => void;
  onCreated: (subCategory: { id: number; category_id: number; name: string }) => void;
}) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleCreate() {
    setError(null);
    if (!name.trim()) {
      setError("Sub-category name is required");
      return;
    }
    setSubmitting(true);
    try {
      const created = await api.post<{ id: number; category_id: number; name: string }>(
        `/categories/${categoryId}/sub-categories`,
        { name: name.trim() }
      );
      onCreated(created);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : "Failed to create sub-category");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      size="sm"
      stacked
      onClose={onClose}
      title="New sub-category"
      subtitle={`Under ${categoryName}`}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={submitting} onClick={handleCreate}>
            {submitting ? "Creating..." : "Create sub-category"}
          </Button>
        </>
      }
    >
        <FormGroup>
          <Label>Name</Label>
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </FormGroup>
        {error && <ErrorText>{error}</ErrorText>}
    </Modal>
  );
}

// Custom date-range picker — replaces the native <input type="date"> pair
// with a proper calendar dropdown, since native pickers vary wildly
// across browsers and look inconsistent with the rest of the app.
// Quick-range presets (Today, Last 7/30 days, This month) cover the
// common cases; the calendar handles anything else.
export function DateRangePicker({
  startDate,
  endDate,
  onChange,
  idle,
}: {
  startDate: string | null; // "YYYY-MM-DD" or null
  endDate: string | null;
  onChange: (start: string | null, end: string | null) => void;
  // What the page is showing while no range has been picked here — a preset such as "This month" (its dates, as { start, end }) or
  // "All time" (as text). Shown like a chosen range, in normal text, so the button never looks switched off.
  idle?: { start: string; end: string } | string;
}) {
  const idleRange = idle && typeof idle === "object" ? idle : null;
  const [open, setOpen] = useState(false);
  // Where the calendar sits, in pixels from the button's left edge. It normally hangs from the button's right edge and grows
  // leftwards (right for a button at the right of the page), but a button near the left (Cheques) would push it under the
  // sidebar, and on a phone it can overflow either side — so it is kept inside the screen when it opens.
  const [panelOffset, setPanelOffset] = useState<number | null>(null);
  const [viewMonth, setViewMonth] = useState(() => {
    const base = startDate ? new Date(startDate) : new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });
  const [pendingStart, setPendingStart] = useState<string | null>(startDate ?? idleRange?.start ?? null);
  const [pendingEnd, setPendingEnd] = useState<string | null>(endDate ?? idleRange?.end ?? null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    setPendingStart(startDate ?? idleRange?.start ?? null);
    setPendingEnd(endDate ?? idleRange?.end ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startDate, endDate, open, idleRange?.start, idleRange?.end]);

  function toISO(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function formatDisplay(iso: string): string {
    return formatDate(iso);
  }

  function toggleOpen() {
    if (!open && ref.current) {
      const r = ref.current.getBoundingClientRect();
      const sidebar = window.innerWidth >= 1024 ? 256 : 0; // the fixed menu on a wide screen (lg:ml-64)
      const PANEL = 320;
      const MARGIN = 8;
      const minLeft = sidebar + MARGIN;
      const maxLeft = Math.max(minLeft, window.innerWidth - MARGIN - PANEL);
      const hangFromRight = r.right - PANEL;
      const wanted = hangFromRight >= minLeft ? hangFromRight : r.left;
      setPanelOffset(Math.min(Math.max(wanted, minLeft), maxLeft) - r.left);
    }
    setOpen((o) => !o);
  }

  function applyPreset(days: number | "month" | "today") {
    const today = new Date();
    let start: Date;
    let end = today;
    if (days === "today") {
      start = today;
    } else if (days === "month") {
      start = new Date(today.getFullYear(), today.getMonth(), 1);
    } else {
      start = new Date(today);
      start.setDate(start.getDate() - (days - 1));
    }
    const s = toISO(start);
    const e = toISO(end);
    onChange(s, e);
    setOpen(false);
  }

  function handleDayClick(d: Date) {
    const iso = toISO(d);
    if (!pendingStart || (pendingStart && pendingEnd)) {
      // Starting a fresh range
      setPendingStart(iso);
      setPendingEnd(null);
    } else if (iso < pendingStart) {
      // Clicked before the current start — becomes the new start
      setPendingStart(iso);
    } else {
      setPendingEnd(iso);
      onChange(pendingStart, iso);
      setOpen(false);
    }
  }

  const daysInMonth = new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 0).getDate();
  const firstWeekday = new Date(viewMonth.getFullYear(), viewMonth.getMonth(), 1).getDay();
  const monthLabel = viewMonth.toLocaleDateString(undefined, { month: "long", year: "numeric" });

  const showRange = (start: string, end: string) => (start === end ? formatDisplay(start) : `${formatDisplay(start)} – ${formatDisplay(end)}`);
  const hasRange = !!(startDate && endDate);
  const displayLabel = hasRange ? showRange(startDate!, endDate!) : idleRange ? showRange(idleRange.start, idleRange.end) : typeof idle === "string" ? idle : "Select date range";
  // Only a bare "Select date range" is a placeholder; anything the page is actually showing reads as normal text.
  const isPlaceholder = !hasRange && !idle;

  return (
    <div className="relative inline-block" ref={ref}>
      <button
        type="button"
        onClick={toggleOpen}
        className="flex items-center gap-2 px-3.5 py-2.5 bg-white border border-gray-200 rounded-xl text-sm hover:border-gray-300 transition-all"
      >
        <CalendarDays size={14} className="text-gray-400" />
        <span className={isPlaceholder ? "text-gray-600" : "text-gray-900"}>{displayLabel}</span>
      </button>

      {open && (
        <div style={panelOffset === null ? { right: 0 } : { left: panelOffset }} className="absolute z-20 mt-1.5 bg-white border border-gray-200 rounded-xl shadow-lg p-3 w-[320px]">
          <div className="flex gap-1.5 flex-wrap mb-3 pb-3 border-b border-gray-100">
            <button onClick={() => applyPreset("today")} className="px-2.5 py-1 text-xs bg-gray-100 hover:bg-gray-200 rounded-lg transition">
              Today
            </button>
            <button onClick={() => applyPreset(7)} className="px-2.5 py-1 text-xs bg-gray-100 hover:bg-gray-200 rounded-lg transition">
              Last 7 days
            </button>
            <button onClick={() => applyPreset(30)} className="px-2.5 py-1 text-xs bg-gray-100 hover:bg-gray-200 rounded-lg transition">
              Last 30 days
            </button>
            <button onClick={() => applyPreset("month")} className="px-2.5 py-1 text-xs bg-gray-100 hover:bg-gray-200 rounded-lg transition">
              This month
            </button>
          </div>

          <div className="flex items-center justify-between mb-2">
            <button
              onClick={() => setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() - 1, 1))}
              aria-label="Previous month"
              className="p-1 hover:bg-gray-100 rounded-lg transition"
            >
              <ChevronLeft size={14} />
            </button>
            <span className="text-sm font-medium text-gray-900">{monthLabel}</span>
            <button
              onClick={() => setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 1))}
              aria-label="Next month"
              className="p-1 hover:bg-gray-100 rounded-lg transition"
            >
              <ChevronRight size={14} />
            </button>
          </div>

          <div className="grid grid-cols-7 gap-1 mb-1">
            {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => (
              <div key={i} className="text-center text-xs font-medium text-gray-500 py-1">
                {d}
              </div>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-1">
            {Array.from({ length: firstWeekday }).map((_, i) => (
              <div key={`blank-${i}`} />
            ))}
            {Array.from({ length: daysInMonth }).map((_, i) => {
              const day = i + 1;
              const date = new Date(viewMonth.getFullYear(), viewMonth.getMonth(), day);
              const iso = toISO(date);
              const isStart = pendingStart === iso;
              const isEnd = pendingEnd === iso;
              const inRange = pendingStart && pendingEnd && iso > pendingStart && iso < pendingEnd;
              return (
                <button
                  key={day}
                  onClick={() => handleDayClick(date)}
                  className={`aspect-square rounded-lg text-xs transition ${
                    isStart || isEnd
                      ? "bg-black text-white font-medium"
                      : inRange
                      ? "bg-gray-100 text-gray-900"
                      : "text-gray-700 hover:bg-gray-50"
                  }`}
                >
                  {day}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function DatePicker({
  value,
  onChange,
  placeholder = "Select date",
}: {
  value: string | null; // "YYYY-MM-DD" or null
  onChange: (date: string) => void;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  // Screen coordinates for the portal-rendered panel below, computed
  // fresh each time it opens. Rendering into document.body via a portal
  // (instead of as a normal descendant) is what actually matters here —
  // positioned purely by these coordinates, the panel is never clipped
  // or forced to scroll by a modal's own overflow-y-auto card or any
  // other ancestor's bounds, no matter how tight the space around the
  // field is.
  const [panelPos, setPanelPos] = useState<{ top: number; left: number } | null>(null);
  const [viewMonth, setViewMonth] = useState(() => {
    const base = value ? new Date(value + "T00:00:00") : new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const PANEL_WIDTH = 320;

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      const target = e.target as Node;
      if (ref.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  // Closing on scroll (rather than tracking/repositioning) matches how
  // a native <select> behaves, and sidesteps the panel drifting out of
  // sync if the modal's own body — not the window — is what scrolled.
  // Capture phase so this fires for a scroll anywhere, including inside
  // a nested overflow-y-auto container.
  useEffect(() => {
    if (!open) return;
    function handleScroll() {
      setOpen(false);
    }
    document.addEventListener("scroll", handleScroll, true);
    return () => document.removeEventListener("scroll", handleScroll, true);
  }, [open]);

  // Positions the panel right against the field first (a fixed, honest
  // guess — no invented height), then — once it's actually in the DOM —
  // corrects against its real measured height in a layout effect below.
  // That correction runs synchronously before the browser paints, so
  // there's no visible jump; it just means the very first guess here
  // only has to be reasonable, not exact.
  function handleToggle() {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const openLeftward = window.innerWidth - rect.left < PANEL_WIDTH;
      setPanelPos({
        top: rect.bottom + 6,
        left: openLeftward ? rect.right - PANEL_WIDTH : rect.left,
      });
    }
    setOpen((o) => !o);
  }

  useLayoutEffect(() => {
    if (!open || !buttonRef.current || !panelRef.current) return;
    const rect = buttonRef.current.getBoundingClientRect();
    const panelHeight = panelRef.current.getBoundingClientRect().height;
    const openUpward = window.innerHeight - rect.bottom < panelHeight + 8 && rect.top > panelHeight + 8;
    const openLeftward = window.innerWidth - rect.left < PANEL_WIDTH;
    setPanelPos({
      top: openUpward ? rect.top - panelHeight - 6 : rect.bottom + 6,
      left: openLeftward ? rect.right - PANEL_WIDTH : rect.left,
    });
    // Only re-runs when the panel opens (or the visible month changes
    // the panel's own height, e.g. a 5-row vs 6-row month) — not on
    // every panelPos update, which would just loop against itself.
  }, [open, viewMonth]);

  function toISO(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function formatDisplay(iso: string): string {
    return formatDate(iso);
  }

  function handleDayClick(d: Date) {
    onChange(toISO(d));
    setOpen(false);
  }

  const daysInMonth = new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 0).getDate();
  const firstWeekday = new Date(viewMonth.getFullYear(), viewMonth.getMonth(), 1).getDay();
  const monthLabel = viewMonth.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const todayIso = toISO(new Date());

  return (
    <div className="relative inline-block w-full" ref={ref}>
      <button
        ref={buttonRef}
        type="button"
        onClick={handleToggle}
        className="w-full flex items-center gap-2 px-3.5 py-2.5 bg-white border border-gray-200 rounded-xl text-sm hover:border-gray-300 transition-all"
      >
        <CalendarDays size={14} className="text-gray-400 flex-shrink-0" />
        <span className={value ? "text-gray-900" : "text-gray-400"}>{value ? formatDisplay(value) : placeholder}</span>
      </button>

      {open &&
        panelPos &&
        createPortal(
          <div
            ref={panelRef}
            style={{ position: "fixed", top: panelPos.top, left: panelPos.left, width: PANEL_WIDTH, zIndex: 60 }}
            className="bg-white border border-gray-200 rounded-xl shadow-lg p-3.5"
          >
            <div className="flex items-center justify-between mb-2">
              <button
                type="button"
                onClick={() => setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() - 1, 1))}
                aria-label="Previous month"
                className="p-1 hover:bg-gray-100 rounded-lg transition"
              >
                <ChevronLeft size={14} />
              </button>
              <span className="text-sm font-medium text-gray-900">{monthLabel}</span>
              <button
                type="button"
                onClick={() => setViewMonth(new Date(viewMonth.getFullYear(), viewMonth.getMonth() + 1, 1))}
                aria-label="Next month"
                className="p-1 hover:bg-gray-100 rounded-lg transition"
              >
                <ChevronRight size={14} />
              </button>
            </div>

            <div className="grid grid-cols-7 gap-1 mb-1">
              {["S", "M", "T", "W", "T", "F", "S"].map((d, i) => (
                <div key={i} className="text-center text-xs font-medium text-gray-500 py-1">
                  {d}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7 gap-1">
              {Array.from({ length: firstWeekday }).map((_, i) => (
                <div key={`blank-${i}`} />
              ))}
              {Array.from({ length: daysInMonth }).map((_, i) => {
                const day = i + 1;
                const date = new Date(viewMonth.getFullYear(), viewMonth.getMonth(), day);
                const iso = toISO(date);
                const isSelected = value === iso;
                const isToday = todayIso === iso;
                return (
                  <button
                    type="button"
                    key={day}
                    onClick={() => handleDayClick(date)}
                    className={`aspect-square rounded-lg text-xs transition ${
                      isSelected
                        ? "bg-black text-white font-medium"
                        : isToday
                        ? "bg-gray-100 text-gray-900 font-medium"
                        : "text-gray-700 hover:bg-gray-50"
                    }`}
                  >
                    {day}
                  </button>
                );
              })}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}