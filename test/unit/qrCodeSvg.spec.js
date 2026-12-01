import { describe, it, expect } from "vitest";
import { encodeQrMatrix, renderQrCodeSvg } from "@/utils/qrCodeSvg";

function hasFinderPatternAt(modules, top, left) {
  for (let dr = 0; dr < 7; dr++) {
    for (let dc = 0; dc < 7; dc++) {
      const expected =
        dr === 0 ||
        dr === 6 ||
        dc === 0 ||
        dc === 6 ||
        (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
      if (modules[top + dr][left + dc] !== expected) {
        return false;
      }
    }
  }
  return true;
}

describe("qrCodeSvg (todo516)", () => {
  it("encodes a standard otpauth URI with valid dimensions and all three finder patterns", () => {
    const uri =
      "otpauth://totp/Longecho:member%40tzuchi.org.tw?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Longecho&algorithm=SHA1&digits=6&period=30";
    const matrix = encodeQrMatrix(uri);

    expect(matrix.version).toBeGreaterThanOrEqual(4);
    expect(matrix.version).toBeLessThanOrEqual(15);
    expect(matrix.size).toBe(matrix.version * 4 + 17);
    expect(matrix.modules.length).toBe(matrix.size);
    expect(matrix.modules[0].length).toBe(matrix.size);

    // Top-left, top-right, bottom-left 7x7 finder patterns
    expect(hasFinderPatternAt(matrix.modules, 0, 0)).toBe(true);
    expect(hasFinderPatternAt(matrix.modules, 0, matrix.size - 7)).toBe(true);
    expect(hasFinderPatternAt(matrix.modules, matrix.size - 7, 0)).toBe(true);
    // Mandatory ISO dark module at (size - 8, 8)
    expect(matrix.modules[matrix.size - 8][8]).toBe(true);

    // Both ISO/IEC 18004 format-information copies must match bit-for-bit across all 15 positions
    const copy1 = [
      matrix.modules[8][0],
      matrix.modules[8][1],
      matrix.modules[8][2],
      matrix.modules[8][3],
      matrix.modules[8][4],
      matrix.modules[8][5],
      matrix.modules[8][7],
      matrix.modules[8][8],
      matrix.modules[7][8],
      matrix.modules[5][8],
      matrix.modules[4][8],
      matrix.modules[3][8],
      matrix.modules[2][8],
      matrix.modules[1][8],
      matrix.modules[0][8]
    ];
    const copy2 = [
      matrix.modules[matrix.size - 1][8],
      matrix.modules[matrix.size - 2][8],
      matrix.modules[matrix.size - 3][8],
      matrix.modules[matrix.size - 4][8],
      matrix.modules[matrix.size - 5][8],
      matrix.modules[matrix.size - 6][8],
      matrix.modules[matrix.size - 7][8],
      matrix.modules[8][matrix.size - 8],
      matrix.modules[8][matrix.size - 7],
      matrix.modules[8][matrix.size - 6],
      matrix.modules[8][matrix.size - 5],
      matrix.modules[8][matrix.size - 4],
      matrix.modules[8][matrix.size - 3],
      matrix.modules[8][matrix.size - 2],
      matrix.modules[8][matrix.size - 1]
    ];
    expect(copy1).toEqual(copy2);
  });

  it("supports long otpauth URIs up to version 15 and multi-byte UTF-8 account labels", () => {
    const longUri =
      "otpauth://totp/Longecho:%E6%B8%AC%E8%A9%A6%E5%B8%B3%E8%99%9F@collective-change.org?secret=ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ234567&issuer=Longecho&algorithm=SHA1&digits=6&period=30&extra=" +
      "x".repeat(120);
    const matrix = encodeQrMatrix(longUri);
    expect(matrix.version).toBeGreaterThanOrEqual(7);
    expect(matrix.size).toBe(matrix.version * 4 + 17);
  });

  it("renders a self-contained inline SVG string without external requests", () => {
    const svg = renderQrCodeSvg(
      "otpauth://totp/Longecho:alice@example.org?secret=JBSWY3DPEHPK3PXP&issuer=Longecho",
      { size: 200, margin: 3, ariaLabel: "2FA QR" }
    );
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('width="200"');
    expect(svg).toContain('height="200"');
    expect(svg).toContain('aria-label="2FA QR"');
    expect(svg).toContain("<path d=\"M");
    expect(svg).not.toContain("<image");
    expect(svg).not.toContain("https://");
  });

  it("throws on empty or oversized payloads", () => {
    expect(() => encodeQrMatrix("")).toThrow();
    expect(() => encodeQrMatrix(null)).toThrow();
    expect(() => encodeQrMatrix("a".repeat(600))).toThrow();
  });
});
