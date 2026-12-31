// ISO/IEC 18004 Model 2, byte mode, error correction M. The 1024-byte
// authorization URL limit needs at most version 26. Each row is the byte
// capacity, number of Reed–Solomon blocks, and check bytes per block.
const versions = [
  [14, 1, 10], [26, 1, 16], [42, 1, 26], [62, 2, 18], [84, 2, 24],
  [106, 4, 16], [122, 4, 18], [152, 4, 22], [180, 5, 22], [213, 5, 26],
  [251, 5, 30], [287, 8, 22], [331, 9, 22], [362, 9, 24], [412, 10, 24],
  [450, 10, 28], [504, 11, 28], [560, 13, 26], [624, 14, 26], [666, 16, 26],
  [711, 17, 26], [779, 17, 28], [857, 18, 28], [911, 20, 28], [997, 21, 28],
  [1059, 23, 28],
];

// QR's error-correcting code uses GF(256) with primitive polynomial 0x11d.
function multiply(a: number, b: number) {
  let value = 0;
  while (b) {
    if (b & 1) value ^= a;
    a = (a << 1) ^ ((a & 128) ? 0x11d : 0);
    b >>>= 1;
  }
  return value;
}

function codewords(bytes: Uint8Array, version: number) {
  const [capacity, blocks, parity] = versions[version - 1];
  const countBytes = version < 10 ? 1 : 2;
  // Mode 0100, byte count (8 or 16 bits), UTF-8 bytes, terminator 0000.
  const data = new Uint8Array(capacity + countBytes + 1);
  data[0] = 0x40;
  data[countBytes - 1] |= bytes.length >>> 4;
  let at = countBytes, carry = bytes.length << 4;
  for (const byte of bytes) {
    data[at++] = carry | (byte >>> 4);
    carry = byte << 4;
  }
  data[at++] = carry;
  for (let i = at; i < data.length; i++) data[i] = (i - at) % 2 ? 0x11 : 0xec;

  const generator = new Uint8Array(parity + 1);
  generator[0] = 1;
  for (let degree = 1, root = 1; degree <= parity; degree++, root = multiply(root, 2)) {
    for (let i = degree; i > 0; i--) generator[i] ^= multiply(generator[i - 1], root);
  }

  // Short blocks precede longer blocks. Interleave data, then check bytes.
  const result = new Uint8Array(data.length + blocks * parity);
  const width = Math.floor(data.length / blocks), short = blocks - data.length % blocks;
  const work = new Uint8Array(width + 1 + parity);
  let start = 0;
  for (let b = 0; b < blocks; b++) {
    const length = b < short ? width : width + 1;
    work.fill(0);
    work.set(data.subarray(start, start + length));
    for (let i = 0; i < length; i++) {
      result[i * blocks + b - (i === width ? short : 0)] = data[start + i];
      const factor = work[i];
      for (let j = 1; j <= parity; j++) work[i + j] ^= multiply(factor, generator[j]);
    }
    start += length;
    for (let j = 0; j < parity; j++) result[data.length + j * blocks + b] = work[length + j];
  }
  return result;
}

function bch(value: number, bits: number, polynomial: number) {
  const data = value << bits;
  let remainder = data;
  for (let i = 31 - Math.clz32(value); i >= 0; i--) {
    if (remainder & (1 << (bits + i))) remainder ^= polynomial << i;
  }
  return data | remainder;
}

function format(grid: Uint8Array, size: number, mask: number) {
  const info = bch(mask, 10, 0x537) ^ 0x5412; // M has format bits 00.
  for (let i = 0; i < 15; i++) {
    const bit = (info >>> i) & 1;
    if (i < 8) {
      grid[(i < 6 ? i : i + 1) * size + 8] = bit;
      grid[8 * size + size - 1 - i] = bit;
    } else {
      grid[8 * size + (i === 8 ? 7 : 14 - i)] = bit;
      grid[(size - 15 + i) * size + 8] = bit;
    }
  }
  grid[(size - 8) * size + 8] = 1;
}

function layout(version: number, size: number) {
  const grid = new Uint8Array(size * size).fill(2); // 2 reserves a cell for data.
  function target(cx: number, cy: number, finder: boolean) {
    const radius = finder ? 4 : 2;
    for (let y = Math.max(0, cy - radius); y <= Math.min(size - 1, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(size - 1, cx + radius); x++) {
        const d = Math.max(Math.abs(x - cx), Math.abs(y - cy));
        grid[y * size + x] = Number(finder ? d !== 2 && d !== 4 : d !== 1);
      }
    }
  }
  target(3, 3, true);
  target(size - 4, 3, true);
  target(3, size - 4, true);
  for (let i = 8; i < size - 8; i++) grid[6 * size + i] = grid[i * size + 6] = 1 - i % 2;
  if (version > 1) {
    const gaps = 1 + Math.floor(version / 7), step = Math.ceil((size - 13) / (2 * gaps)) * 2;
    const centers = [6];
    for (let i = gaps - 1; i >= 0; i--) centers.push(size - 7 - i * step);
    for (const y of centers) for (const x of centers) {
      if ((y === 6 && (x === 6 || x === size - 7)) || (x === 6 && y === size - 7)) continue;
      target(x, y, false);
    }
  }
  if (version >= 7) {
    const info = bch(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + i % 3, y = Math.floor(i / 3);
      grid[y * size + x] = grid[x * size + y] = (info >>> i) & 1;
    }
  }
  format(grid, size, 0);
  return grid;
}

// Bit m is set if mask m flips this cell. Function cells keep all bits clear.
function flips(x: number, y: number) {
  const product = x * y;
  return Number((x + y) % 2 === 0)
    | Number(y % 2 === 0) << 1
    | Number(x % 3 === 0) << 2
    | Number((x + y) % 3 === 0) << 3
    | Number((Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0) << 4
    | Number(product % 6 === 0) << 5
    | Number((product % 2 + product % 3) % 2 === 0) << 6
    | Number(((x + y) % 2 + product % 3) % 2 === 0) << 7;
}

function penalty(grid: Uint8Array, size: number) {
  let dark = 0, score = 0;
  for (let i = 0; i < grid.length; i++) {
    const c = grid[i];
    dark += c;
    if (i >= size && i % size && c === grid[i - 1] && c === grid[i - size] && c === grid[i - size - 1]) score += 3;
  }
  score += 10 * Math.floor((Math.abs(20 * dark - 10 * grid.length) - 1) / grid.length);

  // Both directions penalize long runs and 1:1:3:1:1 finder-like ratios.
  const runs = new Uint8Array(size + 2);
  for (let line = 0; line < size * 2; line++) {
    const step = line < size ? 1 : size;
    let i = line < size ? line * size : line - size;
    let k = 0;
    runs[0] = 0;
    for (let j = 0; j < size; j++, i += step) {
      if (grid[i] !== (k & 1)) runs[++k] = 0;
      const length = ++runs[k];
      if (length >= 5) score += length === 5 ? 3 : 1;
    }
    if (k & 1) runs[++k] = 0;
    runs[0] += size;
    runs[k] += size;
    for (let j = 1; j + 5 <= k; j += 2) {
      const unit = runs[j];
      if (runs[j + 1] !== unit || runs[j + 2] !== 3 * unit || runs[j + 3] !== unit || runs[j + 4] !== unit) continue;
      const before = runs[j - 1], after = runs[j + 5];
      if (before >= 4 * unit && after >= unit) score += 40;
      if (before >= unit && after >= 4 * unit) score += 40;
    }
  }
  return score;
}

/** Return rows of black (1) and white (0) modules. The caller adds the quiet zone. */
export function qr(text: string): string {
  if (!text || text.length > 1024 || text.trim() !== text || /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u.test(text))
    throw new Error("Invalid QR input");
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 1024) throw new Error("Invalid QR input");
  const version = 1 + versions.findIndex(([capacity]) => bytes.length <= capacity);
  const size = 17 + 4 * version, stream = codewords(bytes, version);
  const base = layout(version, size), masks = new Uint8Array(base.length);
  let bit = 0, up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--; // Skip the vertical timing pattern.
    for (let row = 0; row < size; row++) {
      const y = up ? size - row - 1 : row;
      for (let x = right; x >= right - 1; x--) {
        const i = y * size + x;
        if (base[i] !== 2) continue;
        base[i] = ((stream[bit >>> 3] ?? 0) >>> (7 - bit % 8)) & 1;
        masks[i] = flips(x, y);
        bit++;
      }
    }
    up = !up;
  }

  let best = Infinity, chosen = 0;
  const candidate = new Uint8Array(base.length);
  function apply(mask: number) {
    for (let i = 0; i < base.length; i++) candidate[i] = base[i] ^ ((masks[i] >>> mask) & 1);
    format(candidate, size, mask);
  }
  for (let mask = 0; mask < 8; mask++) {
    apply(mask);
    const score = penalty(candidate, size);
    if (score < best) { best = score; chosen = mask; }
  }
  apply(chosen);
  const rows: string[] = [];
  for (let i = 0; i < candidate.length; i += size) rows.push(candidate.subarray(i, i + size).join(""));
  return rows.join("\n");
}
