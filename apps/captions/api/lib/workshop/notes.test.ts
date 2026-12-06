import { describe, expect, it } from "vitest";
import { exportFile, parseExports } from "./notes";

describe("workshop notes export path validation", () => {
  it("rejects backslash traversal, drive prefixes, and NUL bytes in export folders", () => {
    for (const folder of ["..\\..\\etc", "a\\..\\b", "a\\b\\..", "C:\\Windows", "D:/vault", "a\0b", "a:b"]) {
      expect(() => parseExports([{ name: "Bad", target: "plugin", folder }]), folder).toThrow(/stays inside the vault/i);
    }
    expect(() => parseExports([{ name: "BadFile", target: "plugin", filename: ".." }])).toThrow(/folder/i);
    expect(() => parseExports([{ name: "BadDot", target: "plugin", filename: "." }])).toThrow(/folder/i);
    expect(() => parseExports([{ name: "BadNul", target: "plugin", filename: "ok\0.md" }])).toThrow(/folder/i);

    const ok = parseExports([{ name: "Nested", target: "plugin", folder: "\\Scripts\\Reels\\", filename: "{{title}}.md" }]);
    expect(ok[0]!.folder).toBe("Scripts/Reels");
  });

  it("sanitizes malicious vars.title fallback when template variable renders empty", () => {
    const file1 = exportFile({ filename: "{{custom}}" }, { custom: "", title: "../../etc/passwd" });
    expect(file1).not.toMatch(/[/\\:]|\.\./);
    expect(file1.endsWith(".md")).toBe(true);

    const file2 = exportFile({ filename: "{{custom}}" }, { custom: "   ", title: "..\\..\\evil" });
    expect(file2).not.toMatch(/[/\\:]|\.\./);
    expect(file2.endsWith(".md")).toBe(true);

    const file3 = exportFile({ filename: "{{title}}" }, { title: ".." });
    expect(file3).toBe("Untitled.md");

    const file4 = exportFile({ filename: "{{custom}}" }, { custom: "", title: "..." });
    expect(file4).toBe("Untitled.md");
  });
});
