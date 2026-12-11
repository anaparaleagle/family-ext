// The form-agnostic runner: the config registry, the "Audit page" diagnostic,
// and the navigation safety guards.

import { describe, it, expect, beforeEach } from "vitest";
import { auditPage, summarizeAudit } from "../src/runner/audit";
import {
  configForPath,
  configForFormType,
  formTypeForCaseType,
  FORM_CONFIGS,
  I539_CONFIG,
} from "../src/runner/registry";
import { findNextButton, isForbiddenAdvanceControl, onLoginPage } from "../src/runner/fill-chain";
import { I130_PAGES } from "../src/i130/form-descriptor";
import { I539_PAGES } from "../src/i539/form-descriptor";
import { FormPage } from "../src/runner/types";
import { setBody, textInput, radioGroup } from "./fixtures/dom";
import {
  EB_CASE_TYPES_WITHOUT_I485J,
  I485J_BASE,
  I485J_CASE_TYPES,
} from "./fixtures/i485j-inferred";

describe("form config registry", () => {
  it("routes an I-130 form URL to the I-130 config", () => {
    const c = configForPath("/forms/petition-for-a-relative/12993840/about-you/your-name");
    expect(c?.formType).toBe("I-130");
    expect(c?.pages).toBe(I130_PAGES);
  });

  it("routes an I-539 form URL to the I-539 config", () => {
    const c = configForPath(
      "/forms/application-to-extend-change-nonimmigrant-status/13212561/about-you/your-name",
    );
    expect(c?.formType).toBe("I-539");
    expect(c?.pages).toBe(I539_PAGES);
  });

  it("returns null off a supported form (account pages, other forms)", () => {
    expect(configForPath("/account/dashboard")).toBeNull();
    expect(configForPath("/forms/some-other-form/123/page")).toBeNull();
  });

  it("looks a config up by backend form_type", () => {
    expect(configForFormType("I-539")?.hostPath).toBe(
      "/forms/application-to-extend-change-nonimmigrant-status/",
    );
    expect(configForFormType("I-485")?.hostPath).toBe("/pdf-intake/I-485/");
    expect(configForFormType("I-131")?.hostPath).toBe("/pdf-intake/I-131/");
    // A form the IR bundle files on PAPER — no online surface of any kind.
    expect(configForFormType("I-864")).toBeNull();
  });

  it("names the form a case type is filed on", () => {
    expect(formTypeForCaseType("N-400")).toBe("N-400");
    expect(formTypeForCaseType("IR-1")).toBe("I-130");
    for (const code of [
      "I-539-STUDENT",
      "I-539-VISITOR",
      "I-539-STUDENT-DEP",
      "I-539-EXCHANGE",
      "I-539-EXCHANGE-DEP",
      "I-539-WORKER-DEP",
      "I-539-SPECIAL",
    ]) {
      expect(formTypeForCaseType(code)).toBe("I-539");
    }
  });

  it("returns null for a case type no online form covers", () => {
    // Null means "leave the picker where the caseworker put it". Guessing here
    // would swap their choice out from under them on an EB or PERM case.
    expect(formTypeForCaseType("PERM")).toBeNull();
    expect(formTypeForCaseType("EB-1A")).toBeNull();
    expect(formTypeForCaseType(undefined)).toBeNull();
  });

  it("gives every shipped form a case-type list", () => {
    // Optional on the interface so test fixtures stay small; mandatory here, or a
    // new form ships with no auto-switch and nothing says so.
    for (const config of FORM_CONFIGS) {
      expect(config.caseTypes?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("lets no two myUSCIS forms claim the same case type, except the documented IR bundle", () => {
    // The auto-switch reads the FIRST match, so an overlap silently picks one of
    // several forms for that case type. The ONE sanctioned overlap is the IR
    // family, which files the whole adjustment bundle: the I-130 petition, the
    // I-485 itself, the C9 I-765 and the advance-parole I-131 — the last three
    // via pdf-intake. The I-130 is
    // declared first so the picker keeps following the petition; the others stay
    // a manual form choice. Any OTHER overlap is still a bug.
    const ALLOWED = new Map([
      ["IR-1", ["I-130", "I-765", "I-485", "I-131"]],
      ["IR-2", ["I-130", "I-765", "I-485", "I-131"]],
      ["IR-5", ["I-130", "I-765", "I-485", "I-131"]],
      ...I539_CONFIG.caseTypes!.map((code): [string, string[]] => [code, ["I-539", "I-907"]]),
    ]);
    const claims = new Map<string, string[]>();
    for (const config of FORM_CONFIGS) {
      for (const code of config.caseTypes ?? []) {
        claims.set(code, [...(claims.get(code) ?? []), config.formType]);
      }
    }
    for (const [code, forms] of claims) {
      if (forms.length > 1) {
        expect(ALLOWED.get(code), `${code} claimed by ${forms.join(" + ")}`).toEqual(forms);
      }
    }
    // And the pair's precedence is pinned: first match must stay the petition.
    for (const code of ALLOWED.keys()) {
      expect(formTypeForCaseType(code)).toBe(code.startsWith("I-539") ? "I-539" : "I-130");
    }
  });

  it("keeps every config's host path distinct (no ambiguous routing)", () => {
    const paths = FORM_CONFIGS.map((c) => c.hostPath);
    expect(new Set(paths).size).toBe(paths.length);
    // No host path may be a substring of another, or configForPath's first-match
    // would silently pick the wrong form.
    for (const a of paths) {
      for (const b of paths) {
        if (a !== b) expect(a.includes(b)).toBe(false);
      }
    }
  });
});

describe("form config registry: the standalone I-485 Supplement J", () => {
  it("files the five EB types that take an I-485J on the I-485J", () => {
    const config = configForFormType("I-485J");
    expect(config, "no I-485J config registered").not.toBeNull();
    expect([...(config!.caseTypes ?? [])].sort()).toEqual([...I485J_CASE_TYPES].sort());
    for (const code of I485J_CASE_TYPES) expect(formTypeForCaseType(code), code).toBe("I-485J");
  });

  it("leaves the EB types that never file an I-485J on no online form", () => {
    const config = configForFormType("I-485J");
    expect(config, "no I-485J config registered").not.toBeNull();
    for (const code of EB_CASE_TYPES_WITHOUT_I485J) {
      expect(config!.caseTypes, code).not.toContain(code);
      expect(formTypeForCaseType(code), code).toBeNull();
    }
  });

  it("routes a pdf-intake I-485J URL to the I-485J and never to the I-485", () => {
    expect(configForPath(new URL(`${I485J_BASE}/select-eligibility`).pathname)?.formType).toBe(
      "I-485J",
    );
    expect(configForPath("/pdf-intake/I-485/5ab9035c/select-eligibility")?.formType).toBe("I-485");
  });
});

describe("navigation safety: never click Submit/Pay/e-sign", () => {
  beforeEach(() => setBody(""));

  it.each([
    "Submit",
    "Submit application",
    "Pay and submit",
    "Continue to payment",
    "E-Sign",
    "Sign and submit",
    "Checkout",
  ])('refuses "%s" as an advance control', (label) => {
    setBody(`<button data-testid="next-button">${label}</button>`);
    expect(findNextButton()).toBeNull();
  });

  it("still finds an ordinary Next button", () => {
    setBody('<button data-testid="next-button">Next</button>');
    expect(findNextButton()?.textContent).toBe("Next");
  });

  it("still finds an ordinary Continue button", () => {
    setBody("<button>Continue</button>");
    expect(findNextButton()?.textContent).toBe("Continue");
  });

  it("flags forbidden controls directly", () => {
    setBody("<button>Pay now</button>");
    expect(isForbiddenAdvanceControl(document.querySelector("button"))).toBe(true);
    expect(isForbiddenAdvanceControl(null)).toBe(false);
  });
});

describe("login/redirect detection", () => {
  beforeEach(() => setBody(""));

  it("treats a page with a password field as signed out", () => {
    setBody('<input type="password" name="password" />');
    expect(onLoginPage()).toBe(true);
  });

  it("does not flag an ordinary form page", () => {
    setBody(textInput("applicant.yourName.name.firstName"));
    expect(onLoginPage()).toBe(false);
  });
});

// ── Audit ───────────────────────────────────────────────────────────────────

const auditFixture: FormPage = {
  slug: "/about-you/your-name",
  title: "Your name",
  kind: "form",
  fields: [
    { name: "applicant.yourName.name.firstName", kind: "text" },
    { name: "applicant.yourName.name.lastName", kind: "text" },
    { name: "applicant.yourName.name.suffix", kind: "text", conditional: true },
  ],
};

describe("auditPage", () => {
  beforeEach(() => setBody(""));

  it("reports descriptor fields that ARE on the page as present", () => {
    setBody(
      textInput("applicant.yourName.name.firstName") + textInput("applicant.yourName.name.lastName"),
    );
    const audit = auditPage(auditFixture);
    expect(audit.present).toEqual([
      "applicant.yourName.name.firstName",
      "applicant.yourName.name.lastName",
    ]);
  });

  it("reports an unconditional descriptor field absent from the DOM as missing, and says it looks like a rename", () => {
    // This is the drift signal we built the button for: USCIS renamed lastName.
    setBody(textInput("applicant.yourName.name.firstName"));
    const audit = auditPage(auditFixture);
    expect(audit.missing).toContain("applicant.yourName.name.lastName");
    expect(audit.notes.join(" ")).toMatch(/rename/i);
  });

  it("explains a missing CONDITIONAL field instead of crying wolf", () => {
    setBody(
      textInput("applicant.yourName.name.firstName") + textInput("applicant.yourName.name.lastName"),
    );
    const audit = auditPage(auditFixture);
    expect(audit.missing).toEqual(["applicant.yourName.name.suffix"]);
    expect(audit.notes.join(" ")).toMatch(/conditional reveals/i);
    // A conditional absence must NOT be reported as a rename.
    expect(audit.notes.join(" ")).not.toMatch(/rename/i);
  });

  it("reports Formik fields the descriptor never mentions as extra", () => {
    setBody(
      textInput("applicant.yourName.name.firstName") +
        textInput("applicant.yourName.name.lastName") +
        textInput("applicant.yourName.name.newFieldUscisAdded"),
    );
    const audit = auditPage(auditFixture);
    expect(audit.extra).toEqual(["applicant.yourName.name.newFieldUscisAdded"]);
    expect(audit.notes.join(" ")).toMatch(/not in the descriptor/i);
  });

  it("ignores page chrome that is not a Formik path", () => {
    setBody(
      textInput("applicant.yourName.name.firstName") +
        textInput("applicant.yourName.name.lastName") +
        '<input type="search" name="sitesearch" />',
    );
    expect(auditPage(auditFixture).extra).toEqual([]);
  });

  it("collapses a radio group's shared name to one entry", () => {
    const page: FormPage = {
      slug: "/x",
      title: "X",
      kind: "form",
      fields: [{ name: "applicant.gender", kind: "radio", options: ["3", "1"] }],
    };
    setBody(
      radioGroup("applicant.gender", [
        { value: "3", label: "Male" },
        { value: "1", label: "Female" },
      ]),
    );
    const audit = auditPage(page);
    expect(audit.present).toEqual(["applicant.gender"]);
    expect(audit.extra).toEqual([]);
  });

  it("matches any indexed instance of a repeater template", () => {
    const page: FormPage = {
      slug: "/additional-information/additional-information",
      title: "Additional information",
      kind: "form",
      repeater: { namePrefix: "additionalInformationArray", addButtonText: "add a response" },
      fields: [{ name: "additionalInformationArray.{i}.section", kind: "text" }],
    };
    // Rows 0 and 3 exist; neither should count as "extra", and the template is present.
    setBody(
      textInput("additionalInformationArray.0.section") +
        textInput("additionalInformationArray.3.section"),
    );
    const audit = auditPage(page);
    expect(audit.present).toEqual(["additionalInformationArray.{i}.section"]);
    expect(audit.extra).toEqual([]);
  });

  it("explains that repeater rows are legitimately absent before Add is clicked", () => {
    const page: FormPage = {
      slug: "/additional-information/additional-information",
      title: "Additional information",
      kind: "form",
      repeater: { namePrefix: "additionalInformationArray", addButtonText: "add a response" },
      fields: [{ name: "additionalInformationArray.{i}.section", kind: "text" }],
    };
    setBody(""); // no rows added yet
    const audit = auditPage(page);
    expect(audit.missing).toEqual(["additionalInformationArray.{i}.section"]);
    expect(audit.notes.join(" ")).toMatch(/Add.*clicked/i);
    expect(audit.notes.join(" ")).not.toMatch(/rename/i);
  });

  it("summarizes counts for the toolbar status", () => {
    setBody(textInput("applicant.yourName.name.firstName"));
    expect(summarizeAudit(auditPage(auditFixture))).toBe("Your name: 1 present, 2 missing, 0 extra");
  });
});
