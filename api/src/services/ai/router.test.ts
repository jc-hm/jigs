import { describe, it, expect } from "vitest";
import { buildRouterPrompt } from "./router.js";

const filenames = ["mri-knee.md", "ct-chest.md", "neuro/brain-mri.md"];

describe("buildRouterPrompt", () => {
  it("includes all filenames", () => {
    const prompt = buildRouterPrompt(filenames);
    expect(prompt).toContain("- mri-knee.md");
    expect(prompt).toContain("- ct-chest.md");
    expect(prompt).toContain("- neuro/brain-mri.md");
  });

  it("includes intent definitions", () => {
    const prompt = buildRouterPrompt(filenames);
    expect(prompt).toContain("NEW_FILL");
    expect(prompt).toContain("REFINE");
    expect(prompt).toContain("RE_SELECT");
    expect(prompt).toContain("UPDATE_TMPL");
  });

  it("includes session context when provided", () => {
    const prompt = buildRouterPrompt(filenames, "mri-knee.md");
    expect(prompt).toContain("Current session context: mri-knee.md");
  });

  it("shows no active session when context is absent", () => {
    const prompt = buildRouterPrompt(filenames);
    expect(prompt).toContain("No active session.");
  });
});

import { parseRouterText, routeProblem } from "./router.js";

describe("routeProblem", () => {
  it("accepts a template in the list", () => {
    const r = parseRouterText('```json\n{"intent":"NEW_FILL","templateId":"ct-chest.md"}\n```');
    expect(routeProblem(r, filenames)).toBeNull();
  });

  it("flags a made-up template", () => {
    const r = parseRouterText('{"intent":"NEW_FILL","templateId":"mri-knees.md"}');
    expect(routeProblem(r, filenames)).toBe("not_in_list");
  });

  it("flags truncated output as unparseable", () => {
    expect(routeProblem(parseRouterText('{"intent": "NEW_FILL", "templ'), filenames)).toBe("unparseable");
  });

  it("flags NEW_FILL without a template", () => {
    expect(routeProblem({ intent: "NEW_FILL" }, filenames)).toBe("missing_template");
  });

  it("lets REFINE and clarifying RE_SELECT through", () => {
    expect(routeProblem({ intent: "REFINE" }, filenames)).toBeNull();
    expect(routeProblem({ intent: "RE_SELECT", message: "Which one?" }, filenames)).toBeNull();
  });
});
