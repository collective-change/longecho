// Zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, Error Correction Level L, Versions 1-15).
// Keeps TOTP secrets strictly client-side without external image requests or third-party packages.

// Level L capacity (bytes) and Reed-Solomon block layouts for Versions 1..15
// [maxDataBytes, ecCodewordsPerBlock, group1Blocks, group1DataBytes, group2Blocks, group2DataBytes]
const VERSION_L_SPECS = [
  null,
  [17, 7, 1, 19, 0, 0], // V1 (max byte-mode payload = 17; total data cw = 19)
  [32, 10, 1, 34, 0, 0], // V2
  [53, 15, 1, 55, 0, 0], // V3
  [78, 20, 1, 80, 0, 0], // V4
  [106, 26, 1, 108, 0, 0], // V5
  [134, 18, 2, 68, 0, 0], // V6
  [154, 20, 2, 78, 0, 0], // V7
  [192, 24, 2, 97, 0, 0], // V8
  [230, 30, 2, 116, 0, 0], // V9
  [271, 18, 2, 68, 2, 69], // V10
  [321, 20, 4, 81, 0, 0], // V11
  [367, 24, 2, 92, 2, 93], // V12
  [425, 26, 4, 107, 0, 0], // V13
  [458, 30, 3, 115, 1, 116], // V14
  [520, 22, 5, 87, 1, 88] // V15
];

// Alignment pattern center coordinates for Versions 1..15
const ALIGNMENT_POSITIONS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70]
];

// GF(256) lookup tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

function utf8Bytes(text) {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text);
  }
  const encoded = unescape(encodeURIComponent(text));
  const out = new Uint8Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) out[i] = encoded.charCodeAt(i);
  return out;
}

function chooseVersion(byteLength) {
  for (let v = 1; v < VERSION_L_SPECS.length; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const totalDataBytes = VERSION_L_SPECS[v][2] * VERSION_L_SPECS[v][3] + VERSION_L_SPECS[v][4] * VERSION_L_SPECS[v][5];
    const headerBits = 4 + countBits;
    if (headerBits + byteLength * 8 <= totalDataBytes * 8) {
      return v;
    }
  }
  throw new Error(`QR payload exceeds maximum capacity (${VERSION_L_SPECS[15][0]} bytes).`);
}

function appendBits(buffer, value, bitCount) {
  for (let i = bitCount - 1; i >= 0; i--) {
    buffer.push((value >>> i) & 1);
  }
}

function buildCodewords(bytes, version) {
  const [, ecPerBlock, g1Blocks, g1DataBytes, g2Blocks, g2DataBytes] = VERSION_L_SPECS[version];
  const totalDataBytes = g1Blocks * g1DataBytes + g2Blocks * g2DataBytes;
  const totalBitsCapacity = totalDataBytes * 8;

  const bits = [];
  // Byte mode indicator (0100)
  appendBits(bits, 0b0100, 4);
  // Character count indicator (8 bits for V1-9, 16 bits for V10+)
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) {
    appendBits(bits, bytes[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, totalBitsCapacity - bits.length);
  for (let i = 0; i < terminatorLen; i++) bits.push(0);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCodewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCodewords.push(b);
  }

  // Pad with alternating 0xEC, 0x11
  let padToggle = 0;
  while (dataCodewords.length < totalDataBytes) {
    dataCodewords.push(padToggle === 0 ? 0xec : 0x11);
    padToggle ^= 1;
  }

  // Split into blocks & compute ECC
  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const block = Uint8Array.from(dataCodewords.slice(offset, offset + g1DataBytes));
    offset += g1DataBytes;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, ecPerBlock));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const block = Uint8Array.from(dataCodewords.slice(offset, offset + g2DataBytes));
    offset += g2DataBytes;
    dataBlocks.push(block);
    eccBlocks.push(rsComputeEcc(block, ecPerBlock));
  }

  // Interleave data codewords, then ECC codewords
  const interleaved = [];
  const maxDataLen = Math.max(g1DataBytes, g2DataBytes);
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (i < dataBlocks[b].length) interleaved.push(dataBlocks[b][i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < eccBlocks.length; b++) {
      interleaved.push(eccBlocks[b][i]);
    }
  }

  return interleaved;
}

function createGrid(size) {
  return Array.from({ length: size }, () => new Array(size).fill(false));
}

function setFunctionModule(modules, isFunction, r, c, dark) {
  modules[r][c] = dark;
  isFunction[r][c] = true;
}

function drawFinderPattern(modules, isFunction, top, left) {
  const size = modules.length;
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setFunctionModule(modules, isFunction, r, c, inOuter && (onBorder || inInner));
    }
  }
}

function drawAlignmentPattern(modules, isFunction, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dist = Math.max(Math.abs(dr), Math.abs(dc));
      setFunctionModule(modules, isFunction, centerR + dr, centerC + dc, dist !== 1);
    }
  }
}

function computeBchFormatBits(mask) {
  // Error correction level L = 01 (bits: 01xxx)
  const data = (0b01 << 3) | (mask & 0x7);
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if ((rem >>> (i + 10)) & 1) {
      rem ^= 0x537 << i;
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeBchVersionBits(version) {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if ((rem >>> (i + 12)) & 1) {
      rem ^= 0x1f25 << i;
    }
  }
  return (version << 12) | rem;
}

function drawFormatBits(modules, isFunction, mask) {
  const size = modules.length;
  const bits = computeBchFormatBits(mask);

  // First copy (top-left): bit 14 -> (8,0) .. bit 0 -> (0,8)
  for (let i = 0; i <= 5; i++) {
    setFunctionModule(modules, isFunction, 8, i, ((bits >>> (14 - i)) & 1) !== 0);
  }
  setFunctionModule(modules, isFunction, 8, 7, ((bits >>> 8) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 8, ((bits >>> 7) & 1) !== 0);
  setFunctionModule(modules, isFunction, 7, 8, ((bits >>> 6) & 1) !== 0);
  for (let i = 0; i <= 5; i++) {
    setFunctionModule(modules, isFunction, 5 - i, 8, ((bits >>> (5 - i)) & 1) !== 0);
  }

  // Second copy (bottom-left & top-right): bit 14 -> (size-1,8)..bit 8 -> (size-7,8); dark module; bit 7 -> (8,size-8)..bit 0 -> (8,size-1)
  for (let i = 0; i < 7; i++) {
    setFunctionModule(modules, isFunction, size - 1 - i, 8, ((bits >>> (14 - i)) & 1) !== 0);
  }
  setFunctionModule(modules, isFunction, size - 8, 8, true);
  for (let i = 0; i < 8; i++) {
    setFunctionModule(modules, isFunction, 8, size - 8 + i, ((bits >>> (7 - i)) & 1) !== 0);
  }
}

function drawVersionBits(modules, isFunction, version) {
  if (version < 7) return;
  const size = modules.length;
  const bits = computeBchVersionBits(version);
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) !== 0;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunctionModule(modules, isFunction, a, b, dark);
    setFunctionModule(modules, isFunction, b, a, dark);
  }
}

function drawFunctionPatterns(version) {
  const size = version * 4 + 17;
  const modules = createGrid(size);
  const isFunction = createGrid(size);

  // Timing patterns
  for (let i = 0; i < size; i++) {
    const dark = i % 2 === 0;
    setFunctionModule(modules, isFunction, 6, i, dark);
    setFunctionModule(modules, isFunction, i, 6, dark);
  }

  // Three finder patterns + separators
  drawFinderPattern(modules, isFunction, 0, 0);
  drawFinderPattern(modules, isFunction, 0, size - 7);
  drawFinderPattern(modules, isFunction, size - 7, 0);

  // Alignment patterns
  const pos = ALIGNMENT_POSITIONS[version];
  for (let i = 0; i < pos.length; i++) {
    for (let j = 0; j < pos.length; j++) {
      const isCorner =
        (i === 0 && j === 0) ||
        (i === 0 && j === pos.length - 1) ||
        (i === pos.length - 1 && j === 0);
      if (!isCorner) {
        drawAlignmentPattern(modules, isFunction, pos[i], pos[j]);
      }
    }
  }

  drawFormatBits(modules, isFunction, 0);
  drawVersionBits(modules, isFunction, version);

  return { modules, isFunction };
}

function placeCodewords(modules, isFunction, codewords) {
  const size = modules.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (!isFunction[r][c] && bitIndex < totalBits) {
          const byteVal = codewords[bitIndex >>> 3];
          const bit = (byteVal >>> (7 - (bitIndex & 7))) & 1;
          modules[r][c] = bit !== 0;
          bitIndex++;
        }
      }
    }
  }
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function applyMask(modules, isFunction, mask) {
  const size = modules.length;
  const out = modules.map((row) => row.slice());
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!isFunction[r][c] && maskCondition(mask, r, c)) {
        out[r][c] = !out[r][c];
      }
    }
  }
  drawFormatBits(out, isFunction, mask);
  return out;
}

function penaltyScore(modules) {
  const size = modules.length;
  let score = 0;

  // Rule 1: 5+ consecutive same-color modules in row/col
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r][c];
      if (modules[r][c + 1] === color && modules[r + 1][c] === color && modules[r + 1][c + 1] === color) {
        score += 3;
      }
    }
  }

  // Rule 3: 1:1:3:1:1 finder-like ratio patterns
  const matchPattern = (arr) => {
    for (let i = 0; i <= arr.length - 11; i++) {
      const p1 =
        arr[i] &&
        !arr[i + 1] &&
        arr[i + 2] &&
        arr[i + 3] &&
        arr[i + 4] &&
        !arr[i + 5] &&
        arr[i + 6] &&
        !arr[i + 7] &&
        !arr[i + 8] &&
        !arr[i + 9] &&
        !arr[i + 10];
      const p2 =
        !arr[i] &&
        !arr[i + 1] &&
        !arr[i + 2] &&
        !arr[i + 3] &&
        arr[i + 4] &&
        !arr[i + 5] &&
        arr[i + 6] &&
        arr[i + 7] &&
        arr[i + 8] &&
        !arr[i + 9] &&
        arr[i + 10];
      if (p1 || p2) score += 40;
    }
  };
  for (let r = 0; r < size; r++) matchPattern(modules[r]);
  for (let c = 0; c < size; c++) {
    const col = new Array(size);
    for (let r = 0; r < size; r++) col[r] = modules[r][c];
    matchPattern(col);
  }

  // Rule 4: balance of dark modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const percent = (darkCount * 100) / (size * size);
  const steps = Math.floor(Math.abs(percent - 50) / 5);
  score += steps * 10;

  return score;
}

/**
 * Encodes a string into a QR matrix (`{ version, size, modules }`).
 */
export function encodeQrMatrix(text) {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("QR code text must be a non-empty string.");
  }
  const bytes = utf8Bytes(text);
  const version = chooseVersion(bytes.length);
  const codewords = buildCodewords(bytes, version);
  const { modules, isFunction } = drawFunctionPatterns(version);
  placeCodewords(modules, isFunction, codewords);

  let bestModules = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(modules, isFunction, mask);
    const s = penaltyScore(candidate);
    if (s < bestScore) {
      bestScore = s;
      bestModules = candidate;
    }
  }

  return {
    version,
    size: bestModules.length,
    modules: bestModules
  };
}

function escapeXmlAttr(val) {
  return String(val)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Renders an inline SVG string for the given QR payload without external network requests.
 */
export function renderQrCodeSvg(text, options = {}) {
  const {
    size = 220,
    margin = 4,
    darkColor = "#111827",
    lightColor = "#ffffff",
    ariaLabel = "QR Code"
  } = options;

  const { size: matrixSize, modules } = encodeQrMatrix(text);
  const viewBoxSize = matrixSize + margin * 2;
  const parts = [];
  for (let r = 0; r < matrixSize; r++) {
    for (let c = 0; c < matrixSize; c++) {
      if (modules[r][c]) {
        parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }
  const d = parts.join("");
  const safeSize = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : 220;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewBoxSize} ${viewBoxSize}" width="${safeSize}" height="${safeSize}" shape-rendering="crispEdges" role="img" aria-label="${escapeXmlAttr(ariaLabel)}"><rect width="100%" height="100%" fill="${escapeXmlAttr(lightColor)}"/><path d="${d}" fill="${escapeXmlAttr(darkColor)}"/></svg>`;
}
