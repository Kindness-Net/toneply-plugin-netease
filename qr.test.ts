import { expect, test } from "nsh/test";
import { qr } from "./qr";

// Synthetic vectors independently encoded with qrcodegen 1.8.0:
// one byte segment, automatic mask, ECC M, no boosting.
test("QR returns unpadded black and white rows without a trailing newline", () => {
  expect(qr("a")).toBe(`111111100101101111111
100000101011001000001
101110101101001011101
101110101011001011101
101110100100101011101
100000100011001000001
111111101010101111111
000000001100000000000
100000101011011001110
100110000001110111001
001011100110101100000
010101011001111101010
110100111101111111111
000000001100100000101
111111100111010011110
100000100010001000111
101110100111010011100
101110100101111101000
101110100101110111011
100000100011111101000
111111101010100100110`);
});

// Compact checksums of the entire matrix, including the separators.
function checksum(matrix: string) {
  let sum = 0;
  for (let i = 0; i < matrix.length; i++) sum = (Math.imul(sum, 31) + matrix.charCodeAt(i)) >>> 0;
  return sum;
}

test("QR matches all 26 supported version boundaries and all eight masks", () => {
  const sample = "Vpy2gdOqHl-GiswTeCx_dH1IrvmP87oaSnUitqjFTaLc2QEzYbf0ZW9kuX3R6n54".repeat(16);
  const cases = [
    [14, 426373064], [26, 366150576], [42, 1957091132], [62, 972651065], [84, 3291801798],
    [106, 432897458], [122, 4112249316], [152, 3206063054], [180, 1715974157], [213, 1247948654],
    [251, 605545994], [287, 4028548839], [331, 3085479629], [362, 2125309704], [412, 4080465411],
    [450, 2805512319], [504, 3745790666], [560, 3064484176], [624, 3152003780], [666, 3849106358],
    [711, 3902793322], [779, 710783930], [857, 1098953658], [911, 3989180284], [997, 3023471128],
    [1024, 2424394362],
  ];
  for (const [index, [length, expected]] of cases.entries()) {
    const matrix = qr(sample.slice(0, length));
    const size = 21 + 4 * index;
    expect(matrix.length).toBe(size * (size + 1) - 1);
    expect(checksum(matrix)).toBe(expected);
  }
  expect(checksum(qr("id17"))).toBe(2143824724);
});

test("QR sizes the byte count using UTF-8 including supplementary characters", () => {
  expect(checksum(qr("中".repeat(4) + "xy"))).toBe(2099454274);
  expect(checksum(qr("中".repeat(5)))).toBe(717285662);
  expect(checksum(qr("😀".repeat(256)))).toBe(1378234574);
  expect(checksum(qr("😀模拟码❄"))).toBe(4121085118);
});

test("QR rejects invalid input without echoing the authorization string", () => {
  for (const value of ["", " test", "test ", "\u0085", "\u0000", "bad\ninput", "\uD800", "x\uDFFF",
    "a".repeat(1025), "界".repeat(342), "😀".repeat(256) + "a"]) {
    expect(() => qr(value)).toThrow("Invalid QR input");
  }
});
