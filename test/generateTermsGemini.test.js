import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  generateTermsFromModels,
  mergeTermHistory,
  MODEL_RESPONSE_TIMEOUT_MS,
  ModelTimeoutError,
  parseAndFilterTerms,
  requestModelContent,
  resolveTermCount,
} from "../src/generateTermsGemini.js";

await describe("resolveTermCount", async () => {
  await it("uses maxSearches when positive and falls back to defaultTermCount when unlimited (0)", () => {
    assert.equal(resolveTermCount(20, 30), 20);
    assert.equal(resolveTermCount(0, 30), 30);
  });
});

await describe("parseAndFilterTerms", async () => {
  await it("parses valid JSON, trims terms, and filters internal and historical duplicates", () => {
    const raw = JSON.stringify([
      "  como fazer pão de queijo  ",
      "Como Fazer Pão de Queijo",
      "receita de bolo de cenoura",
      "praias do nordeste",
    ]);

    const result = parseAndFilterTerms(raw, ["PRAIAS DO NORDESTE"]);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.deepEqual(result.terms, ["como fazer pão de queijo", "receita de bolo de cenoura"]);
    }
  });

  await it("rejects malformed JSON", () => {
    const result = parseAndFilterTerms("{not valid json");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /Invalid JSON response/);
    }
  });

  await it("rejects empty arrays and empty strings", () => {
    assert.equal(parseAndFilterTerms("[]").ok, false);
    assert.equal(parseAndFilterTerms(JSON.stringify(["", "   "])).ok, false);
  });

  await it("fails when every returned term duplicates previous terms", () => {
    const result = parseAndFilterTerms(JSON.stringify(["termo antigo"]), ["Termo Antigo"]);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /duplicates/i);
    }
  });
});

await describe("mergeTermHistory", async () => {
  await it("deduplicates case-insensitively, keeps most recent order, and enforces the cap", () => {
    const merged = mergeTermHistory(["alpha", "beta", "gamma"], ["BETA", "delta", "epsilon"], 4);
    assert.deepEqual(merged, ["gamma", "BETA", "delta", "epsilon"]);
  });

  await it("returns an empty array when limit is 0", () => {
    assert.deepEqual(mergeTermHistory(["alpha"], ["beta"], 0), []);
  });
});

await describe("requestModelContent", async () => {
  await it("defaults to a 3-minute timeout", () => {
    assert.equal(MODEL_RESPONSE_TIMEOUT_MS, 3 * 60 * 1000);
    const error = new ModelTimeoutError("gemini-4-hydrogen", MODEL_RESPONSE_TIMEOUT_MS);
    assert.equal(error.message, "Model gemini-4-hydrogen timed out after 3 minutes");
  });

  await it("passes abortSignal and httpOptions.timeout and returns response on time", async () => {
    /** @type {import("@google/genai").GenerateContentParameters | undefined} */
    let capturedParams;

    const ai = {
      models: {
        /** @param {import("@google/genai").GenerateContentParameters} params */
        generateContent: (params) => {
          capturedParams = params;
          return Promise.resolve({ text: '["receita de pão de queijo"]' });
        },
      },
    };

    const response = await requestModelContent(ai, "gemini-4-hydrogen", "prompt", { type: "array" }, 500);

    assert.equal(response.text, '["receita de pão de queijo"]');
    assert.equal(capturedParams?.config?.httpOptions?.timeout, 500);
    assert.ok(capturedParams?.config?.abortSignal instanceof AbortSignal);
    assert.equal(capturedParams?.config?.abortSignal?.aborted, false);
  });

  await it("aborts and throws ModelTimeoutError when the model does not respond in time", async () => {
    /** @type {AbortSignal | undefined} */
    let capturedSignal;

    const ai = {
      models: {
        /** @param {import("@google/genai").GenerateContentParameters} params */
        generateContent: (params) => {
          capturedSignal = params.config?.abortSignal;
          return new Promise((_resolve, reject) => {
            capturedSignal?.addEventListener(
              "abort",
              () => {
                const abortError = new Error("This operation was aborted");
                abortError.name = "AbortError";
                reject(abortError);
              },
              { once: true }
            );
          });
        },
      },
    };

    await assert.rejects(
      () => requestModelContent(ai, "gemini-4-hydrogen", "prompt", { type: "array" }, 25),
      (error) => {
        assert.ok(error instanceof ModelTimeoutError);
        assert.equal(error.model, "gemini-4-hydrogen");
        assert.equal(error.timeoutMs, 25);
        return true;
      }
    );

    assert.equal(capturedSignal?.aborted, true);
  });

  await it("times out even if the underlying client ignores abortSignal", async () => {
    const ai = {
      models: {
        generateContent: () => new Promise(() => {}),
      },
    };

    await assert.rejects(
      () => requestModelContent(ai, "gemini-4-hydrogen", "prompt", { type: "array" }, 25),
      ModelTimeoutError
    );
  });
});

await describe("generateTermsFromModels", async () => {
  await it("treats a model timeout as an error and tries the next model", async () => {
    /** @type {string[]} */
    const attemptedModels = [];
    /** @type {AbortSignal | undefined} */
    let timedOutSignal;

    const ai = {
      models: {
        /** @param {import("@google/genai").GenerateContentParameters} params */
        generateContent: (params) => {
          attemptedModels.push(params.model);

          if (params.model === "gemini-4-hydrogen") {
            timedOutSignal = params.config?.abortSignal;
            return new Promise(() => {});
          }

          return Promise.resolve({
            text: JSON.stringify(["como plantar manjericão", "melhores filmes de ficção científica"]),
          });
        },
      },
    };

    const terms = await generateTermsFromModels({
      ai,
      models: ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash"],
      prompt: "Generate terms",
      jsonSchema: { type: "array" },
      timeoutMs: 25,
    });

    assert.deepEqual(attemptedModels, ["gemini-4-hydrogen", "gemini-3.8-flash"]);
    assert.equal(timedOutSignal?.aborted, true);
    assert.deepEqual(terms, ["como plantar manjericão", "melhores filmes de ficção científica"]);
  });

  await it("returns null when all models time out", async () => {
    /** @type {string[]} */
    const attemptedModels = [];

    const ai = {
      models: {
        /** @param {import("@google/genai").GenerateContentParameters} params */
        generateContent: (params) => {
          attemptedModels.push(params.model);
          return new Promise(() => {});
        },
      },
    };

    const terms = await generateTermsFromModels({
      ai,
      models: ["gemini-4-hydrogen", "gemini-3.8-flash"],
      prompt: "Generate terms",
      jsonSchema: { type: "array" },
      timeoutMs: 20,
    });

    assert.deepEqual(attemptedModels, ["gemini-4-hydrogen", "gemini-3.8-flash"]);
    assert.equal(terms, null);
  });
});
