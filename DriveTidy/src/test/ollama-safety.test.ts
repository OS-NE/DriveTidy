import { describe, expect, it } from "vitest";
import { folderSuggestionBatchSize, isLoopbackOllamaUrl } from "@/lib/ollama";

describe("local Ollama safety and batching", () => {
  it("accepts only unauthenticated HTTP loopback endpoints", () => {
    expect(isLoopbackOllamaUrl("http://localhost:11434")).toBe(true);
    expect(isLoopbackOllamaUrl("http://127.0.0.1:11434/" )).toBe(true);
    expect(isLoopbackOllamaUrl("http://[::1]:11434")).toBe(true);
    expect(isLoopbackOllamaUrl("https://localhost:11434")).toBe(false);
    expect(isLoopbackOllamaUrl("http://192.168.1.2:11434")).toBe(false);
    expect(isLoopbackOllamaUrl("http://user:pass@localhost:11434")).toBe(false);
  });

  it("bounds prompt batches for small local models", () => {
    expect(folderSuggestionBatchSize("moondream:latest")).toBe(5);
    expect(folderSuggestionBatchSize("llava-phi3:latest")).toBe(10);
    expect(folderSuggestionBatchSize("gemma3:e2b")).toBe(16);
    expect(folderSuggestionBatchSize("gemma3:12b")).toBe(12);
    expect(folderSuggestionBatchSize("custom-model")).toBe(20);
  });
});
