// Display formats used in every view as `fmt.money(...)`, `fmt.date(...)` etc.
// Kenyan conventions: KES with thousands separators, day-month-year, Nairobi time.
import { config } from '../config.js';
import { formatPhone } from './phone.js';

const tz = config.timezone;
const moneyFmt = new Intl.NumberFormat('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyFmt = new Intl.NumberFormat('en-KE', { maximumFractionDigits: 3 });

export const fmt = {
  /** 1234.5 or "1234.50" → "1,234.50" (add "KES " yourself where the column doesn't say it) */
  money: (value) => (value === null || value === undefined || value === '' ? '' : moneyFmt.format(Number(value))),
  /** 12.500 → "12.5" */
  qty: (value) => (value === null || value === undefined || value === '' ? '' : qtyFmt.format(Number(value))),
  /** → "30 Oct 2026" */
  date: (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: tz }) : ''),
  /** → "30 Oct 2026, 14:05" */
  dateTime: (d) => (d ? new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: tz }) : ''),
  /** → "14:05" */
  time: (d) => (d ? new Date(d).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz }) : ''),
  /** +254712345678 → "0712 345 678" */
  phone: formatPhone,
  /** Hours as the clock says them: 1.17 → "1 h 10 min", 1.5 → "1 h 30 min", 2 → "2 h". */
  hm: (hours) => {
    const total = Math.round(Number(hours) * 60);
    const h = Math.floor(total / 60);
    const m = total % 60;
    return [h ? `${h} h` : '', m ? `${m} min` : ''].filter(Boolean).join(' ') || '0 h';
  },
  /** Personal details shown masked: ID or PIN → "****7996"; phone → "0712 ••• 678" */
  mask: (value, kind = 'id') => {
    if (!value) return '';
    const v = String(value);
    if (kind === 'phone') { const p = formatPhone(v); return p.length > 7 ? `${p.slice(0, 4)} ••• ${p.slice(-3)}` : '••••'; }
    return `****${v.length > 4 ? v.slice(-4) : ''}`;
  },
  /**
   * One rule for a margin's colour on every page (pill tone): green at or above the target margin
   * (System → Settings), amber below it, red under 10% or a loss; grey when there is no price.
   */
  marginTone: (margin, target) => (margin === null || margin === undefined ? 'neutral' : margin < 10 ? 'bad' : margin < target ? 'warn' : 'ok'),
};
