import type { ExtractedStatementText } from "../statement-parser.interface";

const MONTHS: Record<string, number> = {
  ENE: 1,
  FEB: 2,
  MAR: 3,
  ABR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AGO: 8,
  SEP: 9,
  SET: 9,
  OCT: 10,
  NOV: 11,
  DIC: 12,
};

export const PLATA_DATE_PATTERN = "\\d{2}-[A-Za-z]{3}-\\d{4}";
const PLATA_MONEY_PATTERN = "[+-]?\\s*\\$?\\s*[\\d,]+\\.\\d{2}";

// "<operation date> <charge date> <description> <sign> <amount> <currency>
// <exchange rate> <sign> $<amount in MXN>". Signs are U+2212 in the PDF and
// are normalised to "-" before matching.
export const PLATA_TRANSACTION_PATTERN = new RegExp(
  `^(${PLATA_DATE_PATTERN})\\s+(${PLATA_DATE_PATTERN})\\s+(.+?)\\s+[+-]\\s*[\\d,]+\\.\\d{2}\\s+[A-Z]{3}\\s+[\\d,]*\\.?\\d+\\s+([+-]\\s*\\$?\\s*[\\d,]+\\.\\d{2})$`,
  "i",
);

export const PLATA_MONEY_AT_END_PATTERN = new RegExp(
  `(${PLATA_MONEY_PATTERN})$`,
  "i",
);

export interface PlataSourceLine {
  page: number;
  line: number;
  text: string;
  fold: string;
}

// U+2212 minus, en dash and em dash all show up as the sign glyph.
export function normalizePlataSigns(value: string) {
  return value.replace(/[−‒–]/g, "-");
}

export function foldPlataText(value: string) {
  return normalizePlataSigns(value)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function toPlataSourceLines(
  input: ExtractedStatementText,
): PlataSourceLine[] {
  const pages =
    input.pages.length > 0 ? input.pages : [{ number: 1, text: input.text }];

  return pages.flatMap((page) =>
    page.text
      .split(/\r?\n/)
      .map((raw, index) => {
        const text = normalizePlataSigns(raw).trim().replace(/\s+/g, " ");
        return {
          page: page.number,
          line: index + 1,
          text,
          fold: foldPlataText(text),
        };
      })
      .filter((line) => line.text.length > 0),
  );
}

export function parsePlataDate(value: string) {
  const match = value.trim().match(/^(\d{2})-([A-Za-z]{3})-(\d{4})$/);
  if (!match) {
    return null;
  }

  const day = Number(match[1]);
  const month = MONTHS[match[2].toUpperCase()];
  const year = Number(match[3]);
  if (!month) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day, 12));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

export function parsePlataMoney(value: string) {
  const normalized = normalizePlataSigns(value).trim();
  if (!new RegExp(`^${PLATA_MONEY_PATTERN}$`).test(normalized)) {
    return null;
  }

  const negative = normalized.startsWith("-");
  const amount = Number(normalized.replace(/[+$,\s-]/g, ""));
  if (!Number.isFinite(amount)) {
    return null;
  }
  return negative ? -amount : amount;
}

export function extractPlataTrailingMoney(value: string) {
  const normalized = normalizePlataSigns(value).trim();
  const match = normalized.match(PLATA_MONEY_AT_END_PATTERN);
  return match ? parsePlataMoney(match[1]) : null;
}

export function normalizePlataMerchant(value: string) {
  return value.replace(/\s+/g, " ").trim().slice(0, 120);
}

export function roundPlataMoney(value: number) {
  return Math.round(value * 100) / 100;
}
