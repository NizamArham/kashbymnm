// THE SHOP'S CLOCK. Everything the system stamps with a date or time ("created at", "today", a week's start) is the SHOP's wall-clock time,
// written without a time-zone marker ("2026-11-26 22:43:36"). Which zone that is comes from TIMEZONE in the config (an IANA name such as
// Asia/Colombo, Europe/London or America/New_York — daylight saving is followed automatically). Left unset, it is Asia/Colombo: how the
// system has always run, so existing shops keep their dates exactly as they were. The installer sets it to the Mac's own zone.
//
// SQL reaches this through three functions registered on the database connection (see db/connection.ts):
//   shop_now()    -> "YYYY-MM-DD HH:MM:SS"   (used to be datetime('now', '+330 minutes'), the fixed Sri Lanka offset)
//   shop_today()  -> "YYYY-MM-DD"            (used to be date('now', '+330 minutes'))
//   shop_local(x) -> a UTC stamp such as SQLite's datetime('now') turned into shop time
// and modifiers still work on them: datetime(shop_now(), '-7 days'), date(shop_today(), 'weekday 0').

const FALLBACK_TIMEZONE = "Asia/Colombo";

function isTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

function resolveTimezone(): string {
  const wanted = process.env.TIMEZONE?.trim();
  if (!wanted) return FALLBACK_TIMEZONE;
  if (isTimezone(wanted)) return wanted;
  console.warn(`⚠  TIMEZONE "${wanted}" isn't a time zone this computer knows (use a name like Asia/Colombo or Europe/London) — using ${FALLBACK_TIMEZONE}.`);
  return FALLBACK_TIMEZONE;
}

export const SHOP_TIMEZONE = resolveTimezone();

const formatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: SHOP_TIMEZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

// A moment as the shop's wall clock reads it: "YYYY-MM-DD HH:MM:SS".
export function shopStamp(at: Date): string {
  const p: Record<string, string> = {};
  for (const part of formatter.formatToParts(at)) p[part.type] = part.value;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

// Some queries ask for the time once per row (the customer list), so the text is worked out once per second and reused: it only has
// whole-second precision anyway.
let cachedSecond = -1;
let cachedText = "";
export function shopNowText(): string {
  const second = Math.floor(Date.now() / 1000);
  if (second !== cachedSecond) {
    cachedText = shopStamp(new Date(second * 1000));
    cachedSecond = second;
  }
  return cachedText;
}
export const shopTodayText = () => shopNowText().slice(0, 10);

// A UTC stamp ("YYYY-MM-DD HH:MM:SS", the form SQLite's datetime('now') writes) read as shop time.
export function utcStampToShop(text: string | null | undefined): string | null {
  if (!text) return null;
  const when = new Date(`${text.trim().replace(" ", "T")}Z`);
  return Number.isNaN(when.getTime()) ? null : shopStamp(when);
}
