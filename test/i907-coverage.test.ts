import { beforeAll, describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "fs";
import { resolve } from "path";
import { I907_PAGES, I907_SKIP } from "../src/i907/form-descriptor";
import { configForPath, formTypeForCaseType } from "../src/runner/registry";
import { pageForUrl } from "../src/runner/section-detector";
import { fieldNamesOf } from "../src/runner/types";

const DUMP_DIR = resolve(__dirname, "fixtures/i907-online-field-dump");

interface Screen {
  page: string;
  url: string;
  fields: { name: string; type: string }[];
}

const screens: Screen[] = readdirSync(DUMP_DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(resolve(DUMP_DIR, f), "utf-8")));

const dumpNames = [...new Set(screens.flatMap((s) => s.fields.filter((f) => f.type !== "file").map((f) => f.name)))];

describe("I-907 descriptor <-> live field dump", () => {
  const driven = new Set(fieldNamesOf(I907_PAGES));
  const skipped = new Set(I907_SKIP);

  it("drives or skips every captured field", () => {
    const loose = dumpNames.filter((n) => !driven.has(n) && !skipped.has(n));
    expect(loose).toEqual([]);
  });

  it("drives and skips only fields the form renders", () => {
    const live = new Set(dumpNames);
    expect([...driven, ...skipped].filter((n) => !live.has(n))).toEqual([]);
  });

  it("never both drives and skips a field", () => {
    expect([...skipped].filter((n) => driven.has(n))).toEqual([]);
  });

  it("resolves every captured page URL to its own descriptor page", () => {
    const wrong = screens
      .map((s) => ({ want: `/${s.page}`, got: pageForUrl(I907_PAGES, s.url.replace("<draftId>", "14676518"))?.slug }))
      .filter(({ want, got }) => want !== got);
    expect(wrong).toEqual([]);
  });

  it("ends on the review page and fills nothing there", () => {
    const last = I907_PAGES[I907_PAGES.length - 1];
    expect(last.kind).toBe("review");
    expect(last.fields).toEqual([]);
  });
});

describe("I-907 routing", () => {
  it("routes the premium processing form path to the I-907 config", () => {
    const c = configForPath("/forms/request-for-premium-processing-service/14676518/about-you/your-name");
    expect(c?.formType).toBe("I-907");
  });

  it("keeps the I-539 as the form an I-539 case opens on", () => {
    expect(formTypeForCaseType("I-539-STUDENT")).toBe("I-539");
  });
});

const BACKEND_MAP = resolve(
  __dirname,
  "../../paraleagle-family-backend/family_visa/visa_config/bundles/form_myuscis_definitions.json",
);

describe.skipIf(!existsSync(BACKEND_MAP))("I-907 descriptor <-> backend value map", () => {
  let mapped: string[] = [];
  beforeAll(() => {
    const json = JSON.parse(readFileSync(BACKEND_MAP, "utf-8"));
    mapped = Object.keys(json["I-539-STUDENT"].definitions["I-907"].field_to_factkey_map);
  });

  it("drives every field the backend sends", () => {
    const driven = new Set(fieldNamesOf(I907_PAGES));
    expect(mapped.filter((n) => !driven.has(n))).toEqual([]);
  });

  it("has a backend value for every field it drives", () => {
    const have = new Set(mapped);
    expect(fieldNamesOf(I907_PAGES).filter((n) => !have.has(n))).toEqual([]);
  });

  it("skips nothing the backend sends", () => {
    expect(I907_SKIP.filter((n) => mapped.includes(n))).toEqual([]);
  });
});
