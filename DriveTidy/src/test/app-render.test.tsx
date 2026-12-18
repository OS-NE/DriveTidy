import "fake-indexeddb/auto";
import { render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/index";

// The routing test only matches URLs. This renders the real page, so a provider that a component
// needs but the page never mounts fails here instead of crashing the installed app on launch.
describe("App page", () => {
  beforeEach(() => {
    // The page looks for a local Ollama when it loads; there is none in tests.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("offline");
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders with every provider its components need", () => {
    const Page = Route.options.component as ComponentType;
    render(<Page />);
    expect(screen.getAllByText("DriveTidy").length).toBeGreaterThan(0);
  });
});
