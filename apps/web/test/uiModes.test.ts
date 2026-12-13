import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { UiConfigResponse } from "../src/api/client";
import { LoginGate } from "../src/components/LoginGate";
import { StartWorkflowPanel } from "../src/components/StartWorkflowPanel";

function makeUiConfig(overrides: Partial<UiConfigResponse> = {}): UiConfigResponse {
  return {
    authMode: "oidc",
    demoMode: false,
    oidcEnabled: true,
    oidcProviderName: "SSO",
    passwordLoginEnabled: false,
    demoChaosEnabled: false,
    jaegerUiUrl: "http://localhost:16686",
    ...overrides,
  };
}

describe("console UI modes (default generic OIDC vs opt-in demo mode)", () => {
  it("renders generic 'Sign in with SSO' with zero demo/Cognito/Floci strings when demoMode and passwordLoginEnabled are false", () => {
    const html = renderToStaticMarkup(
      createElement(LoginGate, {
        uiConfig: makeUiConfig(),
        onLoggedIn: () => undefined,
      }),
    );
    expect(html).toContain("Sign in with SSO");
    expect(html).not.toContain("Sign in with Email &amp; Password");
    expect(html).not.toContain("admin@demo.local");
    expect(html).not.toContain("DemoPassword123!");
    expect(html).not.toMatch(/cognito|floci/i);
  });

  it("renders custom OIDC provider name and hides demo credentials when password login is enabled without demoMode", () => {
    const html = renderToStaticMarkup(
      createElement(LoginGate, {
        uiConfig: makeUiConfig({
          oidcProviderName: "Dex",
          passwordLoginEnabled: true,
          demoMode: false,
        }),
        onLoggedIn: () => undefined,
      }),
    );
    expect(html).toContain("Sign in with Dex");
    expect(html).toContain("Sign in with Email &amp; Password");
    expect(html).not.toContain("admin@demo.local");
    expect(html).not.toContain("DemoPassword123!");
  });

  it("pre-fills demo credentials when demoMode and passwordLoginEnabled are true", () => {
    const html = renderToStaticMarkup(
      createElement(LoginGate, {
        uiConfig: makeUiConfig({
          demoMode: true,
          passwordLoginEnabled: true,
          demoChaosEnabled: true,
        }),
        onLoggedIn: () => undefined,
      }),
    );
    expect(html).toContain("Sign in with Email &amp; Password");
    expect(html).toContain("admin@demo.local");
    expect(html).toContain("DemoPassword123!");
  });

  it("renders a clean not-configured message when neither OIDC nor password login is enabled", () => {
    const html = renderToStaticMarkup(
      createElement(LoginGate, {
        uiConfig: makeUiConfig({
          oidcEnabled: false,
          passwordLoginEnabled: false,
        }),
        onLoggedIn: () => undefined,
      }),
    );
    expect(html).toContain("Authentication is not configured");
    expect(html).not.toContain("Sign in with SSO");
    expect(html).not.toContain("OIDC_ISSUER_EXTERNAL");
  });

  it("renders StartWorkflowPanel without demo presets when demoMode=false and with presets when demoMode=true", () => {
    const qc = new QueryClient();

    const genericHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(StartWorkflowPanel, { demoMode: false, onStarted: () => undefined }),
      ),
    );
    expect(genericHtml).toContain("Start Workflow Run");
    expect(genericHtml).toContain("Workflow Name");
    expect(genericHtml).toContain("Queue Name");
    expect(genericHtml).toContain("Input (JSON)");
    expect(genericHtml).toContain("Run Workflow");
    expect(genericHtml).not.toMatch(/vendor-payout|Passkey Payout|Step-4 Failure|IBAN/i);

    const demoHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(StartWorkflowPanel, { demoMode: true, onStarted: () => undefined }),
      ),
    );
    expect(demoHtml).toContain("Passkey Payout");
    expect(demoHtml).toContain("Step-4 Failure");
    expect(demoHtml).toContain("Run Workflow");
  });
});
