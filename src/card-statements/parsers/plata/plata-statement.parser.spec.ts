import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  StatementPaymentTargetKind,
  StatementReconciliationStatus,
  StatementRowDecision,
  StatementRowKind,
  StatementSection,
} from "@prisma/client";
import type { ExtractedStatementText } from "../statement-parser.interface";
import { PlataStatementParser } from "./plata-statement.parser";

function asExtractedStatement(text: string): ExtractedStatementText {
  const pages = text.split(/=== PAGE \d+ ===/).slice(1);
  return {
    text,
    pages: pages.map((pageText, index) => ({
      number: index + 1,
      text: pageText.trim(),
    })),
  };
}

function errorWithCode(code: string) {
  return expect.objectContaining({ code }) as unknown as Error;
}

describe("PlataStatementParser", () => {
  const parser = new PlataStatementParser();
  const fixture = readFileSync(
    join(__dirname, "__fixtures__", "plata-statement.sanitized.txt"),
    "utf8",
  );
  const extractedFixture = asExtractedStatement(fixture);

  it("admits Plata statements and rejects other issuers", () => {
    expect(parser.canParse(extractedFixture)).toBe(true);
    expect(
      parser.canParse({ text: "BANAMEX ESTADO DE CUENTA", pages: [] }),
    ).toBe(false);
    expect(
      parser.canParse({ text: "RappiCard ESTADO DE CUENTA", pages: [] }),
    ).toBe(false);
    expect(
      parser.canParse({
        text: "BBVA MEXICO TU PAGO REQUERIDO ESTE PERIODO DESGLOSE DE MOVIMIENTOS",
        pages: [],
      }),
    ).toBe(false);
  });

  it("extracts period, cutoff and the three payment targets with the due date", () => {
    const result = parser.parse(extractedFixture);

    expect(result.parserVersion).toBe("plata-text-v1");
    expect(result.periodStart.toISOString()).toBe("2026-10-15T12:00:00.000Z");
    expect(result.periodEnd.toISOString()).toBe("2026-11-17T12:00:00.000Z");
    expect(result.paymentTargets.map((target) => target.kind)).toEqual([
      StatementPaymentTargetKind.NO_INTEREST,
      StatementPaymentTargetKind.MINIMUM_PLUS_INSTALLMENTS,
      StatementPaymentTargetKind.MINIMUM,
    ]);
    expect(result.paymentTargets.map((target) => target.amount)).toEqual([
      1202.84, 550, 550,
    ]);
    expect(
      result.paymentTargets.every(
        (target) =>
          target.dueDate?.toISOString() === "2026-12-14T12:00:00.000Z" &&
          target.currency === "MXN",
      ),
    ).toBe(true);
  });

  it("reads the minimum-plus-installments target on one line as well", () => {
    const result = parser.parse(
      asExtractedStatement(
        fixture.replace(
          "Pago mínimo + compras y cargos\ndiferidos a meses 3\n$550.00",
          "Pago mínimo + compras y cargos diferidos a meses 3 $551.00",
        ),
      ),
    );

    expect(
      result.paymentTargets.find(
        (target) =>
          target.kind === StatementPaymentTargetKind.MINIMUM_PLUS_INSTALLMENTS,
      )?.amount,
    ).toBe(551);
  });

  it("parses signed rows for the holder and the additional card", () => {
    const result = parser.parse(extractedFixture);

    expect(result.rows).toHaveLength(14);
    expect(result.rows.every((row) => row.currency === "MXN")).toBe(true);
    expect(
      result.rows.every(
        (row) => row.section === StatementSection.CURRENT_CHARGES,
      ),
    ).toBe(true);
    expect(result.rows[0]).toMatchObject({
      description: "Pago por transferencia SPEI",
      amount: 909.68,
      kind: StatementRowKind.PAYMENT,
      decision: StatementRowDecision.INFO_ONLY,
    });
    expect(result.rows[0].transactionDate?.toISOString()).toBe(
      "2026-10-25T12:00:00.000Z",
    );
    expect(result.rows[1]).toMatchObject({
      description: "STARBUCKS VEN PUENT",
      amount: 168,
      kind: StatementRowKind.CHARGE,
      decision: StatementRowDecision.PENDING,
    });
    expect(result.rows[2]).toMatchObject({
      description: "Suscripción Plata+ con IVA",
      amount: 114.84,
      kind: StatementRowKind.CHARGE,
    });
    const additional = result.rows.find((row) =>
      row.description.startsWith("CAFE EUROPA"),
    );
    expect(additional).toMatchObject({
      amount: 119,
      kind: StatementRowKind.CHARGE,
    });
    expect(additional?.rawText).toContain("+ 119.00 MXN");
    expect(new Set(result.rows.map((row) => row.occurrenceKey)).size).toBe(14);
  });

  it("records the holder and additional card as instruments", () => {
    const result = parser.parse(extractedFixture);

    expect(result.instruments).toEqual([
      expect.objectContaining({ position: 0, last4: "1234" }),
      expect.objectContaining({ position: 1, last4: "9876" }),
    ]);
  });

  it("flags repeated-looking rows without counting them twice per row", () => {
    const result = parser.parse(extractedFixture);
    const repeated = result.rows.filter((row) =>
      row.warningCodes?.includes("REPEATED_LOOKING_OCCURRENCE"),
    );

    expect(repeated).toHaveLength(2);
    expect(result.warningCount).toBe(2);
  });

  it("reconciles from the summary and does not double count the Plata+ fee row", () => {
    const result = parser.parse(extractedFixture);

    // 909.68 + 1,088.00 + 0 + 0 + 99.00 + 15.84 - 909.68 = 1,202.84. The
    // Plata+ subscription row (99.00 + 15.84 IVA = 114.84) is also a movement,
    // so reconciliation uses only the summary lines, never the row sum.
    expect(result.reconciliation).toMatchObject({
      currency: "MXN",
      openingBalance: 909.68,
      chargesTotal: 1202.84,
      paymentsTotal: 909.68,
      creditsTotal: 0,
      closingBalance: 1202.84,
      difference: 0,
      status: StatementReconciliationStatus.PASSED,
    });
    const rowCharges = result.rows
      .filter((row) => row.kind === StatementRowKind.CHARGE)
      .reduce((total, row) => total + row.amount, 0);
    expect(Math.round(rowCharges * 100) / 100).toBe(1202.84);
    expect(result.financingPlans).toEqual([]);
  });

  it("fails reconciliation and warns when the summary does not balance", () => {
    const result = parser.parse(
      asExtractedStatement(
        fixture.replace(
          "Monto de comisiones + $99.00",
          "Monto de comisiones + $100.00",
        ),
      ),
    );

    expect(result.reconciliation.status).toBe(
      StatementReconciliationStatus.FAILED,
    );
    expect(result.reconciliation.difference).toBe(1);
    expect(result.warningCount).toBe(3);
  });

  it("warns instead of crashing when summary labels are missing", () => {
    const result = parser.parse(
      asExtractedStatement(
        fixture.replace(/^Adeudo del periodo anterior.*$/m, ""),
      ),
    );

    expect(result.reconciliation.status).toBe(
      StatementReconciliationStatus.FAILED,
    );
    expect(result.reconciliation.message).toMatch(
      /could not be safely aligned/,
    );
  });

  it("warns when row totals differ from the printed total", () => {
    const result = parser.parse(
      asExtractedStatement(
        fixture.replace("Total cargos + $1,202.84", "Total cargos + $1,300.00"),
      ),
    );

    expect(result.warningCount).toBe(3);
  });

  it("warns when installment balances exist but no plan table is parsed", () => {
    const result = parser.parse(
      asExtractedStatement(
        fixture.replace(
          "Saldo cargos a meses $0.00",
          "Saldo cargos a meses $500.00",
        ),
      ),
    );

    expect(result.financingPlans).toEqual([]);
    expect(result.warningCount).toBe(3);
  });

  it("warns when the cutoff differs from the period end", () => {
    const result = parser.parse(
      asExtractedStatement(
        fixture.replace(
          "Fecha de corte 17-nov-2026",
          "Fecha de corte 18-nov-2026",
        ),
      ),
    );

    expect(result.periodEnd.toISOString()).toBe("2026-11-17T12:00:00.000Z");
    expect(result.warningCount).toBe(3);
  });

  it("handles a statement with no installment or restructure movements", () => {
    const result = parser.parse(extractedFixture);

    expect(
      result.rows.some(
        (row) => row.section === StatementSection.FINANCING_PLAN,
      ),
    ).toBe(false);
  });

  describe("malformed input", () => {
    it("rejects non-Plata text with the unsupported issuer code", () => {
      expect(() =>
        parser.parse({ text: "BANAMEX ESTADO DE CUENTA", pages: [] }),
      ).toThrow(errorWithCode("UNSUPPORTED_STATEMENT_ISSUER"));
    });

    it("throws a clear error when the period is missing", () => {
      expect(() =>
        parser.parse(
          asExtractedStatement(fixture.replace(/^Periodo .*$/m, "")),
        ),
      ).toThrow(errorWithCode("PLATA_PERIOD_NOT_FOUND"));
    });

    it("throws a clear error when no transactions are found", () => {
      expect(() =>
        parser.parse(
          asExtractedStatement(
            fixture.replace(/^\d{2}-[a-z]{3}-\d{4} \d{2}-.*$/gm, ""),
          ),
        ),
      ).toThrow(errorWithCode("PLATA_TRANSACTIONS_NOT_FOUND"));
    });

    it("warns instead of crashing when payment targets and due date are missing", () => {
      const result = parser.parse(
        asExtractedStatement(
          fixture
            .replace(/^Fecha límite de pago.*$/m, "")
            .replace(/^Pago para no generar intereses 2 .*$/m, "")
            .replace(/^Pago mínimo 4 .*$/m, "")
            .replace(
              "Pago mínimo + compras y cargos\ndiferidos a meses 3\n$550.00",
              "",
            ),
        ),
      );

      expect(result.paymentTargets).toEqual([]);
      expect(result.warningCount).toBeGreaterThanOrEqual(3);
    });

    it("skips malformed rows without throwing", () => {
      const result = parser.parse(
        asExtractedStatement(
          fixture.replace(
            "31-oct-2026 01-nov-2026 STARBUCKS VEN PUENT + 168.00 MXN 1.00 + $168.00",
            "31-oct-2026 01-nov-2026 STARBUCKS garbled",
          ),
        ),
      );

      expect(result.rows).toHaveLength(13);
    });
  });
});
