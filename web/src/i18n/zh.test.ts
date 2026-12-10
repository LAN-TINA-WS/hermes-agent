import { describe, expect, it } from "vitest";
import { en } from "./en";
import { zh } from "./zh";

function flattenLeaves(
  node: unknown,
  prefix = "",
  out: Map<string, unknown> = new Map(),
): Map<string, unknown> {
  if (node && typeof node === "object" && !Array.isArray(node)) {
    for (const [key, value] of Object.entries(node)) {
      flattenLeaves(value, prefix ? `${prefix}.${key}` : key, out);
    }
  } else {
    out.set(prefix, node);
  }
  return out;
}

const ALLOWED_SAME_AS_EN = new Set([
  "app.brand",
  "app.brandShort",
  "app.footer.org",
  "cron.delivery.telegram",
  "cron.delivery.discord",
  "cron.delivery.slack",
  "config.configPath",
  "config.categories.discord",
  "pluginsPage.updateGit",
]);

describe("web/src/i18n/zh parity", () => {
  it("covers every key in en with matching value kind and placeholders", () => {
    const enLeaves = flattenLeaves(en);
    const zhLeaves = flattenLeaves(zh);

    expect([...zhLeaves.keys()].sort()).toEqual([...enLeaves.keys()].sort());

    const untranslated: string[] = [];
    for (const [key, enVal] of enLeaves) {
      const zhVal = zhLeaves.get(key);
      expect(typeof zhVal, key).toBe(typeof enVal);

      if (typeof enVal === "string" && typeof zhVal === "string") {
        const enPlaceholders = [...enVal.matchAll(/\{(\w+)\}/g)]
          .map((m) => m[1])
          .filter((name) => name !== "s")
          .sort();
        const zhPlaceholders = [...zhVal.matchAll(/\{(\w+)\}/g)]
          .map((m) => m[1])
          .filter((name) => name !== "s")
          .sort();
        expect(zhPlaceholders, `placeholder mismatch on ${key}`).toEqual(
          enPlaceholders,
        );

        if (
          !ALLOWED_SAME_AS_EN.has(key) &&
          enVal === zhVal &&
          /[A-Za-z]{3,}/.test(enVal)
        ) {
          untranslated.push(key);
        }
      }
    }

    expect(untranslated).toEqual([]);
  });
});
