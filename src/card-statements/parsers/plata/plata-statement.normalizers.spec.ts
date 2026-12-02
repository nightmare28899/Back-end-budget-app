import {
  extractPlataTrailingMoney,
  foldPlataText,
  parsePlataDate,
  parsePlataMoney,
  PLATA_TRANSACTION_PATTERN,
  toPlataSourceLines,
} from "./plata-statement.normalizers";

describe("Plata statement normalizers", () => {
  it("parses Spanish month dates and rejects impossible ones", () => {
    expect(parsePlataDate("14-dic-2026")?.toISOString()).toBe(
      "2026-12-14T12:00:00.000Z",
    );
    expect(parsePlataDate("17-NOV-2026")?.toISOString()).toBe(
      "2026-11-17T12:00:00.000Z",
    );
    expect(parsePlataDate("31-feb-2026")).toBeNull();
    expect(parsePlataDate("14-xxx-2026")).toBeNull();
  });

  it("parses signed money including the Unicode minus", () => {
    expect(parsePlataMoney("+ $1,202.84")).toBe(1202.84);
    expect(parsePlataMoney("− $909.68")).toBe(-909.68);
    expect(parsePlataMoney("abc")).toBeNull();
    expect(
      extractPlataTrailingMoney("Pagos y abonos a la tarjeta − $909.68"),
    ).toBe(-909.68);
    expect(extractPlataTrailingMoney("no money here")).toBeNull();
  });

  it("folds accents and signs", () => {
    expect(foldPlataText("Pago mínimo − $1.00")).toBe("PAGO MINIMO - $1.00");
  });

  it("matches transaction rows and ignores headers", () => {
    const row = toPlataSourceLines({
      text: "",
      pages: [
        {
          number: 1,
          text: "25-oct-2026 25-oct-2026 Pago SPEI − 909.68 MXN 1.00 − $909.68\nFecha de",
        },
      ],
    });
    expect(row).toHaveLength(2);
    expect(row[0].text.match(PLATA_TRANSACTION_PATTERN)?.[3]).toBe("Pago SPEI");
    expect(row[1].text.match(PLATA_TRANSACTION_PATTERN)).toBeNull();
  });
});
