import { describe, expect, test } from "vitest";
import { formatContents, formatSize, numbered, ReceivePaths, safePath } from "./paths";

describe("safePath", () => {
  test.each([
    ["photos/2024/a.jpg", "photos/2024/a.jpg"],
    ["notes.txt", "notes.txt"],
    // Escapes from the chosen folder
    ["../../etc/passwd", "_/_/etc/passwd"],
    ["photos/../../secret", "photos/_/_/secret"],
    ["/etc/passwd", "etc/passwd"],
    ["C:\\Windows\\system32", "C_/Windows/system32"],
    ["..", "_"],
    ["a/./b//c", "a/b/c"],
    // Names a filesystem refuses or silently changes
    ['a<b>:"c|d?e*.txt', "a_b___c_d_e_.txt"],
    ["line\nbreak\u0000.txt", "line_break_.txt"],
    ["trailing. ", "trailing"],
    ["dir./file", "dir/file"],
    // Nothing usable left
    ["", "unnamed"],
    ["///", "unnamed"],
    // Ordinary names are left alone
    ["Résumé (final) v2.pdf", "Résumé (final) v2.pdf"],
    [".gitignore", ".gitignore"],
    ["日本語/ファイル.txt", "日本語/ファイル.txt"],
  ])("%j -> %j", (input, want) => {
    expect(safePath(input)).toBe(want);
  });

  test("never yields a segment that climbs or is empty", () => {
    for (const input of ["../x", "a/../../b", "..\\..\\x", "a/ .. /b", "./..", ".. ./x"]) {
      for (const segment of safePath(input).split("/")) {
        expect(segment).not.toBe("..");
        expect(segment).not.toBe(".");
        expect(segment).not.toBe("");
      }
    }
  });
});

test("numbered keeps the extension", () => {
  expect(numbered("photo.jpg", 2)).toBe("photo (2).jpg");
  expect(numbered("archive.tar.gz", 3)).toBe("archive.tar (3).gz");
  expect(numbered("photos", 2)).toBe("photos (2)");
  expect(numbered(".gitignore", 2)).toBe(".gitignore (2)");
});

test.each([
  ["a".repeat(251), "A".repeat(247)],
  ["a".repeat(245) + "😀ab", "A".repeat(245)],
])("keeps case-only collisions within the component limit", (stem, shortened) => {
  const paths = new ReceivePaths();
  const source = `${stem}.jpg`;
  expect(new TextEncoder().encode(source)).toHaveLength(255);
  expect(paths.allocate(`photos/${source}`, false)).toBe(`photos/${source}`);
  expect(paths.allocate(`photos/${stem.toUpperCase()}.jpg`, false)).toBe(`photos/${shortened} (2).jpg`);
});

test("formatSize", () => {
  expect(formatSize(0)).toBe("0 B");
  expect(formatSize(1023)).toBe("1023 B");
  expect(formatSize(1536)).toBe("1.5 KB");
  expect(formatSize(150 * 1024 * 1024)).toBe("150 MB");
  expect(formatSize(1.4 * 1024 ** 3)).toBe("1.4 GB");
});

test("formatContents", () => {
  expect(formatContents(1, 1536)).toBe("1 file · 1.5 KB");
  expect(formatContents(12000, 0)).toBe("12,000 files · 0 B");
  expect(formatContents(0, 0)).toBe("Empty folders only");
});
