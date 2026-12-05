import type { AIRouter, RouterResult } from "./types.js";
import type { TrackedBedrock } from "../billing/tracked-bedrock.js";

import type { Message } from "@aws-sdk/client-bedrock-runtime";
import { config } from "../../env.js";
import { log } from "../../lib/log.js";
const MODEL_ID = config.bedrockModelHaiku;

export function buildRouterPrompt(
  filenames: string[],
  sessionContext?: string,
): string {
  const fileList = filenames.map((f) => `- ${f}`).join("\n");

  return `You are a routing assistant. Classify the user's message into one of these intents:

NEW_FILL — The user wants to fill a new document. Select the best matching template.
REFINE — The user wants to modify the current document (change content, fix wording, etc).
RE_SELECT — The user wants a different template for the current task.
UPDATE_TMPL — The user wants to modify the template itself (add/remove sections).
CLARIFY — You cannot confidently pick a single template (no good match, or multiple templates are too similar). Ask the user a short question to disambiguate.

Available templates:
${fileList}

${sessionContext ? `Current session context: ${sessionContext}` : "No active session."}

Respond with JSON only.
- NEW_FILL: {"intent": "NEW_FILL", "templateId": "exact-filename.md"}  (templateId required)
- REFINE/RE_SELECT/UPDATE_TMPL: {"intent": "REFINE"}  (templateId optional)
- CLARIFY: {"intent": "CLARIFY", "message": "Short question for the user — do not mention filenames"}

Use CLARIFY only when genuinely unsure. When in doubt between two similar templates, pick the closest one (NEW_FILL).`;
}

/**
 * Parse the router's raw text into a RouterResult. Returns null when no JSON
 * object can be extracted (e.g. output truncated by max_tokens) so the caller
 * can retry instead of silently defaulting to NEW_FILL without a template.
 */
export function parseRouterText(text: string): RouterResult | null {
  // Model may wrap the JSON in markdown code fences or add trailing notes.
  const jsonMatch = text.match(/\{[^}]+\}/);
  if (!jsonMatch) return null;
  try {
    const parsed = JSON.parse(jsonMatch[0]);
    return {
      intent: parsed.intent || "NEW_FILL",
      templateId: parsed.templateId,
      message: parsed.message,
    };
  } catch {
    return null;
  }
}

/** Why a route can't be acted on, or null if it's usable. */
export function routeProblem(
  route: RouterResult | null,
  filenames: string[],
): "unparseable" | "missing_template" | "not_in_list" | null {
  if (!route) return "unparseable";
  const needsTemplate = route.intent === "NEW_FILL" || route.intent === "RE_SELECT";
  if (route.templateId) {
    return needsTemplate && !filenames.includes(route.templateId) ? "not_in_list" : null;
  }
  // RE_SELECT without a template but with a message is a clarifying question.
  if (route.intent === "NEW_FILL") return "missing_template";
  return null;
}

function correctionPrompt(problem: string, rejected?: string): string {
  const what =
    problem === "not_in_list"
      ? `"${rejected}" is not in the list of available templates.`
      : "Your reply was not a complete JSON object with a templateId.";
  return `${what} Reply again with JSON only: set templateId to one path copied exactly from the Available templates list, or use CLARIFY if none fits.`;
}

export function makeBedrockRouter(tracker: TrackedBedrock): AIRouter {
  async function call(system: string, messages: Message[]) {
    const response = await tracker.converse(
      {
        modelId: MODEL_ID,
        messages,
        system: [{ text: system }],
        // The JSON answer is ~50 tokens; headroom avoids truncation when the
        // model adds a trailing note (24 max_tokens hits at 100 in prod).
        inferenceConfig: { maxTokens: 512, temperature: 0 },
      },
      { action: "router" },
    );
    const text =
      response.output?.message?.content?.[0]?.text || '{"intent": "NEW_FILL"}';
    return { text, route: parseRouterText(text) };
  }

  return {
    async classifyIntent(
      filenames: string[],
      userMessage: string,
      sessionContext?: string,
    ): Promise<RouterResult> {
      const system = buildRouterPrompt(filenames, sessionContext);
      const messages: Message[] = [{ role: "user", content: [{ text: userMessage }] }];

      const first = await call(system, messages);
      const problem = routeProblem(first.route, filenames);
      if (!problem) return first.route!;

      // One corrective turn: show the model its own bad answer.
      const second = await call(system, [
        ...messages,
        { role: "assistant", content: [{ text: first.text }] },
        {
          role: "user",
          content: [{ text: correctionPrompt(problem, first.route?.templateId) }],
        },
      ]);
      const stillBad = routeProblem(second.route, filenames);
      // Stable event name: a CloudWatch metric filter keys on this.
      log.warn("router.invalid_template", {
        requestId: tracker.requestId,
        userId: tracker.userId,
        reason: problem,
        rejected: first.route?.templateId,
        recovered: !stillBad,
        retryTemplateId: second.route?.templateId,
      });
      // Unrecoverable: ask the user rather than 404/400.
      return stillBad ? { intent: "CLARIFY" } : second.route!;
    },
  };
}
