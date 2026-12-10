import { act, type ReactNode } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setToken } from "../lib/api";
import { useToken } from "../lib/use-token";

// The console is delivered as a prerendered shell. That shell has no storage,
// so it always renders the "no token" state. A returning user has a token in
// sessionStorage; if the first client render disagreed with the shell, React
// would report a hydration mismatch (#418) and replace the whole descendant
// tree. This is the regression test for that.

function Probe() {
  const token = useToken();
  return <span>{token ? "has-token" : "no-token"}</span>;
}

const mounted: Root[] = [];

function mount(element: ReactNode, container: HTMLElement) {
  const root = createRoot(container);
  mounted.push(root);
  return act(async () => {
    root.render(element);
  });
}

function hydrate(element: ReactNode, container: HTMLElement) {
  const root = hydrateRoot(container, element);
  mounted.push(root);
  return act(async () => {});
}

function fresh(): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  return container;
}

describe("useToken hydration", () => {
  beforeEach(async () => {
    await act(async () => setToken(""));
  });

  afterEach(async () => {
    await act(async () => {
      while (mounted.length) mounted.pop()?.unmount();
    });
    await act(async () => setToken(""));
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("renders the server snapshot first, then the stored token", async () => {
    await act(async () => setToken("stored-token"));

    const html = renderToString(<Probe />);
    expect(html).toContain("no-token");

    const container = fresh();
    container.innerHTML = html;

    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });

    await hydrate(<Probe />, container);

    expect(errors.join("\n")).not.toMatch(/hydrat|did not match|#418/i);
    expect(container.textContent).toBe("has-token");
  });

  it("follows a token written after mount", async () => {
    const container = fresh();
    await mount(<Probe />, container);
    expect(container.textContent).toBe("no-token");

    await act(async () => setToken("later-token"));
    expect(container.textContent).toBe("has-token");
  });
});
