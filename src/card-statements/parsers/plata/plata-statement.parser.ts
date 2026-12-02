import { Injectable } from "@nestjs/common";
import {
  StatementInstrumentKind,
  StatementPaymentTargetKind,
  StatementReconciliationStatus,
  StatementRowDecision,
  StatementRowKind,
  StatementSection,
} from "@prisma/client";
import type {
  ParsedStatementData,
  ParsedStatementInstrument,
  ParsedStatementPaymentTarget,
  ParsedStatementRow,
} from "../../card-statements.types";
import type {
  ExtractedStatementText,
  StatementParser,
} from "../statement-parser.interface";
import { StatementProcessingError } from "../statement-parser.interface";
import {
  extractPlataTrailingMoney,
  foldPlataText,
  normalizePlataMerchant,
  parsePlataDate,
  parsePlataMoney,
  PLATA_DATE_PATTERN,
  PLATA_MONEY_AT_END_PATTERN,
  PLATA_TRANSACTION_PATTERN,
  type PlataSourceLine,
  roundPlataMoney,
  toPlataSourceLines,
} from "./plata-statement.normalizers";

const PARSER_VERSION = "plata-text-v1";
// The target label can wrap over up to three lines before its amount.
const TARGET_MAX_LINES = 3;

interface SummaryValues {
  openingBalance: number | null;
  chargesTotal: number | null;
  paymentsTotal: number | null;
  closingBalance: number | null;
}

// Banco Plata (PlataCard) statements. Summary lines carry footnote digits
// glued to the label and Unicode minus signs; both are normalised upstream.
@Injectable()
export class PlataStatementParser implements StatementParser {
  canParse(input: ExtractedStatementText): boolean {
    const text = foldPlataText(input.text);
    return (
      (/\bBANCO PLATA\b/.test(text) || /\bBANCOPLATA\.MX\b/.test(text)) &&
      /\bESTADO DE CUENTA\b/.test(text) &&
      /\bPAGO PARA NO GENERAR INTERESES\b/.test(text)
    );
  }

  parse(input: ExtractedStatementText): ParsedStatementData {
    if (!this.canParse(input)) {
      throw new StatementProcessingError(
        "UNSUPPORTED_STATEMENT_ISSUER",
        "The PDF is not a supported Plata statement",
      );
    }

    const lines = toPlataSourceLines(input);
    const period = this.extractPeriod(lines);
    if (!period) {
      throw new StatementProcessingError(
        "PLATA_PERIOD_NOT_FOUND",
        "The Plata statement period could not be identified",
      );
    }

    const { rows, instruments } = this.extractRows(lines);
    if (rows.length === 0) {
      throw new StatementProcessingError(
        "PLATA_TRANSACTIONS_NOT_FOUND",
        "No Plata statement transactions could be identified",
      );
    }

    const dueDate = this.extractDueDate(lines);
    const paymentTargets = this.extractPaymentTargets(lines, dueDate);
    const reconciliation = this.buildReconciliation(this.extractSummary(lines));
    const cutoff = this.extractCutoff(lines);

    const warningCount =
      rows.reduce((total, row) => total + (row.warningCodes ?? []).length, 0) +
      (paymentTargets.length === 0 ? 1 : 0) +
      (cutoff && cutoff.getTime() !== period.end.getTime() ? 1 : 0) +
      (this.hasRowTotalsMismatch(lines, rows) ? 1 : 0) +
      (this.hasUnparsedInstallments(lines) ? 1 : 0) +
      (reconciliation.status === StatementReconciliationStatus.PASSED ? 0 : 1);

    return {
      parserVersion: PARSER_VERSION,
      periodStart: period.start,
      periodEnd: period.end,
      warningCount,
      reconciliation: { ...reconciliation, currency: "MXN" },
      instruments,
      financingPlans: [],
      paymentTargets,
      rows,
    };
  }

  private extractPeriod(lines: PlataSourceLine[]) {
    const pattern = new RegExp(
      `^PERIODO\\s+(${PLATA_DATE_PATTERN})\\s+(?:AL|A)\\s+(${PLATA_DATE_PATTERN})`,
      "i",
    );
    for (const line of lines) {
      const match = line.text.match(pattern);
      if (!match) {
        continue;
      }
      const start = parsePlataDate(match[1]);
      const end = parsePlataDate(match[2]);
      if (start && end && end >= start) {
        return { start, end };
      }
    }
    return null;
  }

  private extractCutoff(lines: PlataSourceLine[]) {
    const pattern = new RegExp(
      `^FECHA DE CORTE\\s*:?\\s*(${PLATA_DATE_PATTERN})`,
      "i",
    );
    for (const line of lines) {
      const match = line.fold.match(pattern);
      if (match) {
        return parsePlataDate(match[1]);
      }
    }
    return null;
  }

  private extractDueDate(lines: PlataSourceLine[]) {
    // Printed as "Fecha límite de pago 1 lun, 14-dic-2026": footnote digit and
    // weekday abbreviation are optional noise before the date.
    const pattern = new RegExp(
      `^FECHA LIMITE DE PAGO\\s*:?\\s*\\d*\\s*(?:[A-Z]+,\\s*)?(${PLATA_DATE_PATTERN})`,
      "i",
    );
    for (const line of lines) {
      const match = line.fold.match(pattern);
      if (match) {
        return parsePlataDate(match[1]);
      }
    }
    return null;
  }

  private extractPaymentTargets(
    lines: PlataSourceLine[],
    dueDate: Date | null,
  ): ParsedStatementPaymentTarget[] {
    const definitions = [
      {
        kind: StatementPaymentTargetKind.NO_INTEREST,
        label: "Payment to avoid interest",
        pattern: /^PAGO PARA NO GENERAR INTERESES(?: \d+)? \$/,
      },
      {
        kind: StatementPaymentTargetKind.MINIMUM_PLUS_INSTALLMENTS,
        label: "Minimum payment plus installments",
        pattern:
          /^PAGO MINIMO \+ COMPRAS Y CARGOS? DIFERIDOS A MESES(?: \d+)? \$/,
      },
      {
        kind: StatementPaymentTargetKind.MINIMUM,
        label: "Minimum payment",
        pattern: /^PAGO MINIMO(?: \d+)? \$/,
      },
    ];
    const targets: ParsedStatementPaymentTarget[] = [];
    const capturedKinds = new Set<StatementPaymentTargetKind>();

    lines.forEach((line, index) => {
      const joined = this.joinWrappedLabel(lines, index);
      if (!joined) {
        return;
      }
      const definition = definitions.find(
        (candidate) =>
          !capturedKinds.has(candidate.kind) &&
          candidate.pattern.test(joined.fold),
      );
      if (!definition) {
        return;
      }
      const amount = extractPlataTrailingMoney(joined.text);
      if (amount === null) {
        return;
      }
      capturedKinds.add(definition.kind);
      targets.push({
        position: targets.length,
        kind: definition.kind,
        label: definition.label,
        amount: Math.abs(amount),
        currency: "MXN",
        dueDate,
        sourceRowNumber: line.line,
      });
    });

    return targets;
  }

  // The "Pago mínimo + compras y cargos diferidos a meses" label wraps over
  // several lines with the amount on its own line. Join lines of the same page
  // until one ends with money.
  private joinWrappedLabel(lines: PlataSourceLine[], index: number) {
    const first = lines[index];
    if (!/^PAGO /.test(first.fold)) {
      return null;
    }
    let text = first.text;
    for (let offset = 1; offset <= TARGET_MAX_LINES; offset += 1) {
      if (PLATA_MONEY_AT_END_PATTERN.test(text)) {
        break;
      }
      const next = lines[index + offset];
      if (!next || next.page !== first.page) {
        return null;
      }
      text = `${text} ${next.text}`;
    }
    return PLATA_MONEY_AT_END_PATTERN.test(text)
      ? { text, fold: foldPlataText(text) }
      : null;
  }

  private extractRows(lines: PlataSourceLine[]) {
    const rows: ParsedStatementRow[] = [];
    const instruments: ParsedStatementInstrument[] = [];
    let inMovements = false;

    for (const line of lines) {
      if (/^CARGOS, ABONOS Y COMPRAS REGULARES/.test(line.fold)) {
        inMovements = true;
        const instrument = this.parseInstrument(line, instruments.length);
        if (
          instrument &&
          !instruments.some((known) => known.last4 === instrument.last4)
        ) {
          instruments.push(instrument);
        }
        continue;
      }
      if (
        /^(?:TOTAL CARGOS|TOTAL ABONOS|ATENCION DE QUEJAS|REESTRUCTURA DE TU DEUDA|COMPRAS Y CARGOS DIFERIDOS|NOTAS ACLARATORIAS|GLOSARIO)/.test(
          line.fold,
        )
      ) {
        inMovements = false;
        continue;
      }
      if (!inMovements) {
        continue;
      }

      const match = line.text.match(PLATA_TRANSACTION_PATTERN);
      if (!match) {
        continue;
      }
      const transactionDate = parsePlataDate(match[1]);
      const amount = parsePlataMoney(match[4]);
      const description = match[3].trim();
      if (!transactionDate || amount === null || !description) {
        continue;
      }

      const kind = this.classifyRow(description, amount);
      rows.push({
        occurrenceKey: `page-${line.page}:line-${line.line}`,
        section: StatementSection.CURRENT_CHARGES,
        sourceRowNumber: line.line,
        position: rows.length,
        transactionDate,
        description,
        merchantName: normalizePlataMerchant(description),
        amount: Math.abs(amount),
        currency: "MXN",
        kind,
        decision:
          kind === StatementRowKind.CHARGE
            ? StatementRowDecision.PENDING
            : StatementRowDecision.INFO_ONLY,
        warningCodes: [],
        rawText: line.text,
      });
    }

    this.markRepeatedOccurrences(rows);
    return { rows, instruments };
  }

  private parseInstrument(
    line: PlataSourceLine,
    position: number,
  ): ParsedStatementInstrument | null {
    const match = line.fold.match(/TARJETA (TITULAR|ADICIONAL)\s*\[([^\]]+)\]/);
    if (!match) {
      return null;
    }
    const digits = match[2].replace(/\D/g, "");
    const last4 = digits.length >= 4 ? digits.slice(-4) : null;
    return {
      position,
      label:
        match[1] === "TITULAR" ? "Plata holder card" : "Plata additional card",
      kind: StatementInstrumentKind.PHYSICAL,
      last4,
    };
  }

  private classifyRow(description: string, amount: number) {
    if (amount >= 0) {
      return StatementRowKind.CHARGE;
    }
    return /\bPAGO\b|\bABONO\b/.test(foldPlataText(description))
      ? StatementRowKind.PAYMENT
      : StatementRowKind.CREDIT;
  }

  private extractSummary(lines: PlataSourceLine[]): SummaryValues {
    return {
      openingBalance: this.findLabeledAmount(
        lines,
        /^ADEUDO DEL PERIODO ANTERIOR\b/,
      ),
      chargesTotal: this.sumLabeledAmounts(lines, [
        /^CARGOS REGULARES(?: \([^)]*\))?(?: \d+)? \+/,
        /^CARGOS COMPRAS A MESES \(CAPITAL\)(?: \d+)? \+/,
        /^MONTO DE INTERESES(?: \d+)? \+/,
        /^MONTO DE COMISIONES(?: \d+)? \+/,
        /^IVA DE INTERESES Y COMISIONES(?: \d+)? \+/,
      ]),
      paymentsTotal: this.findLabeledAmount(lines, /^PAGOS Y ABONOS\b/),
      // "Pago para no generar intereses = $x" closes the summary table.
      closingBalance: this.findLabeledAmount(
        lines,
        /^PAGO PARA NO GENERAR INTERESES(?: \d+)? =/,
      ),
    };
  }

  private findLabeledAmount(lines: PlataSourceLine[], label: RegExp) {
    for (const line of lines) {
      if (!label.test(line.fold)) {
        continue;
      }
      const amount = extractPlataTrailingMoney(line.text);
      if (amount !== null) {
        return Math.abs(amount);
      }
    }
    return null;
  }

  private sumLabeledAmounts(lines: PlataSourceLine[], labels: RegExp[]) {
    let total = 0;
    let found = false;
    for (const line of lines) {
      if (!labels.some((label) => label.test(line.fold))) {
        continue;
      }
      const amount = extractPlataTrailingMoney(line.text);
      if (amount !== null) {
        total += Math.abs(amount);
        found = true;
      }
    }
    return found ? roundPlataMoney(total) : null;
  }

  private buildReconciliation(summary: SummaryValues) {
    const complete = Object.values(summary).every((value) => value !== null);
    const openingBalance = summary.openingBalance ?? 0;
    const chargesTotal = summary.chargesTotal ?? 0;
    const paymentsTotal = summary.paymentsTotal ?? 0;
    const closingBalance = summary.closingBalance ?? 0;
    const difference = complete
      ? roundPlataMoney(
          openingBalance + chargesTotal - paymentsTotal - closingBalance,
        )
      : 0;
    const passed = complete && Math.abs(difference) <= 0.01;

    return {
      openingBalance,
      chargesTotal,
      paymentsTotal,
      creditsTotal: 0,
      closingBalance,
      difference,
      status: passed
        ? StatementReconciliationStatus.PASSED
        : StatementReconciliationStatus.FAILED,
      message: !complete
        ? "Plata statement reconciliation labels could not be safely aligned"
        : passed
          ? null
          : "Plata statement reconciliation totals do not balance",
    };
  }

  // The statement prints "Total cargos" and "Total abonos" under the movement
  // tables; when the parsed rows do not add up, a row was missed or misread.
  private hasRowTotalsMismatch(
    lines: PlataSourceLine[],
    rows: ParsedStatementRow[],
  ) {
    const statedCharges = this.findLabeledAmount(lines, /^TOTAL CARGOS\b/);
    const statedPayments = this.findLabeledAmount(lines, /^TOTAL ABONOS\b/);
    const sum = (predicate: (row: ParsedStatementRow) => boolean) =>
      roundPlataMoney(
        rows.filter(predicate).reduce((total, row) => total + row.amount, 0),
      );
    const chargesMismatch =
      statedCharges !== null &&
      Math.abs(
        sum((row) => row.kind === StatementRowKind.CHARGE) - statedCharges,
      ) > 0.01;
    const paymentsMismatch =
      statedPayments !== null &&
      Math.abs(
        sum((row) => row.kind !== StatementRowKind.CHARGE) - statedPayments,
      ) > 0.01;
    return chargesMismatch || paymentsMismatch;
  }

  // Installment tables have no known layout yet: flag a nonzero deferred
  // balance so the user reviews it manually instead of trusting a silent miss.
  private hasUnparsedInstallments(lines: PlataSourceLine[]) {
    const balance = this.findLabeledAmount(lines, /^SALDO CARGOS A MESES\b/);
    return balance !== null && balance > 0.01;
  }

  private markRepeatedOccurrences(rows: ParsedStatementRow[]) {
    const fingerprints = new Map<string, ParsedStatementRow[]>();
    for (const row of rows) {
      const fingerprint = [
        row.transactionDate?.toISOString(),
        foldPlataText(row.description),
        row.amount.toFixed(2),
      ].join("|");
      const matches = fingerprints.get(fingerprint) ?? [];
      matches.push(row);
      fingerprints.set(fingerprint, matches);
    }

    for (const matches of fingerprints.values()) {
      if (matches.length < 2) {
        continue;
      }
      for (const row of matches) {
        row.warningCodes = ["REPEATED_LOOKING_OCCURRENCE"];
      }
    }
  }
}
