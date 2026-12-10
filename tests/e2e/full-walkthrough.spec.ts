import { expect, test } from "@playwright/test";

const JAEGER_URL = process.env.CHRONOGRAPH_JAEGER_URL ?? "http://localhost:16686";

test.describe("Chronograph Full-Stack Floci Walkthrough (OIDC, Passkey, Fork-from-Step-N, Kill Worker & Jaeger)", () => {
  test("executes complete end-to-end portfolio walkthrough against live Floci stack", async ({
    page,
    context,
  }) => {
    // 1. Attach Chrome DevTools Protocol (CDP) WebAuthn Virtual Authenticator (CTAP2 internal synced Passkey)
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    // 2. Open Console on http://localhost:8080 and sign in via Floci Cognito as admin@demo.local
    await page.goto("/");
    await expect(page.getByText("Chronograph Console")).toBeVisible();
    await page.getByRole("button", { name: /Sign in with Email & Password/i }).click();
    await expect(page.getByText("Workflow Run Explorer")).toBeVisible();

    // 3. Navigate to Approval Inbox and enroll a virtual Passkey
    await page.getByRole("link", { name: "Approval Inbox" }).click();
    await expect(page.getByText("Passkey Approval Inbox")).toBeVisible();
    await page.getByRole("button", { name: "Enroll Passkey" }).click();
    await expect(page.getByText(/Passkey enrolled successfully/i)).toBeVisible();

    // 4. Start a high-value vendor-payout workflow ($1,500 -> triggers Passkey Approval Gate)
    await page.getByRole("link", { name: "Run Explorer", exact: true }).click();
    await page.getByRole("button", { name: /Passkey Payout/i }).click();
    await page.getByRole("button", { name: "Run Workflow" }).click();

    // Wait for run detail page and SUSPENDED status (waiting on finance-payout-approval)
    await expect(page).toHaveURL(/\/runs\/[0-9a-f-]+/);
    const passkeyRunUrl = page.url();
    await expect(page.getByText("APPROVAL_REQUESTED")).toBeVisible({ timeout: 25_000 });

    // 5. Approve via Passkey step-up in Approval Inbox
    await page.getByRole("link", { name: "Approval Inbox" }).click();
    const approveBtn = page.getByRole("button", { name: "Approve with Passkey" }).first();
    await expect(approveBtn).toBeVisible({ timeout: 20_000 });
    await approveBtn.click();
    await expect(page.getByText(/Approval recorded: APPROVED \(WebAuthn receipt signed\)/i)).toBeVisible();

    // 6. Return to the run detail page, verify COMPLETED and inspect decoded WebAuthn receipt in Time-Travel Scrubber
    await page.goto(passkeyRunUrl);
    await expect(page.getByText("WORKFLOW_COMPLETED")).toBeVisible({ timeout: 25_000 });
    await page.getByRole("button", { name: /APPROVAL_RESOLVED/i }).first().click();
    await expect(page.getByText("WebAuthn Passkey Verified")).toBeVisible();
    await expect(page.getByText(/Bound Payload SHA-256 Digest/i)).toBeVisible();

    // 7. Start a malformed-IBAN workflow that fails deterministically on step 4 (disburse-funds)
    await page.getByRole("link", { name: "Run Explorer", exact: true }).click();
    await page.getByRole("button", { name: /Step-4 Failure/i }).click();
    await page.getByRole("button", { name: "Run Workflow" }).click();
    await expect(page).toHaveURL(/\/runs\/[0-9a-f-]+/);
    const failedRunUrl = page.url();
    const failedRunId = failedRunUrl.split("/runs/")[1]!;

    await expect(page.getByText("WORKFLOW_FAILED")).toBeVisible({ timeout: 25_000 });

    // 8. Scrub to fetch-invoice ACTIVITY_COMPLETED and Fork-from-Step-N with fixed IBAN + mocked disburse-funds
    await page.getByRole("button", { name: /ACTIVITY_COMPLETED.*fetch-invoice/i }).first().click();
    await page.getByRole("button", { name: /Fork from Step #/i }).click();

    await expect(page.getByRole("dialog", { name: "Fork Shadow Run" })).toBeVisible();
    const overrideArea = page.getByLabel("Step override JSON");
    const currentOverride = await overrideArea.inputValue();
    const fixedOverride = currentOverride.replace("MALFORMED-IBAN", "DE89370400440532013000");
    await overrideArea.fill(fixedOverride);

    await page.getByRole("button", { name: "Launch Shadow Fork" }).click();

    // 9. Assert the shadow fork completes successfully while original history remains FAILED
    await expect(page).toHaveURL(/\/runs\/[0-9a-f-]+/);
    await expect(page.getByText(/Shadow Fork/i)).toBeVisible();
    await expect(page.getByText("WORKFLOW_COMPLETED")).toBeVisible({ timeout: 25_000 });

    // Open side-by-side Diff Viewer against parent and confirm Diverged highlights
    await page.getByRole("button", { name: "Compare vs Parent" }).click();
    await expect(page.getByText("Side-by-Side Execution Diff")).toBeVisible();
    await expect(page.getByText("Diverged").first()).toBeVisible();

    // Verify original failed run is untouched (still FAILED)
    const origCheck = await page.request.get(`/v1/runs/${failedRunId}`);
    expect(origCheck.ok()).toBe(true);
    const origRun = (await origCheck.json()) as { status: string };
    expect(origRun.status).toBe("FAILED");

    // 10. Trigger ECS Kill Worker from the Workers tab (with confirmation) and confirm surviving/replacement worker takes over a fresh run
    await page.getByRole("link", { name: "Workers", exact: true }).click();
    const killBtn = page.getByRole("button", { name: "Kill Worker" }).first();
    await expect(killBtn).toBeVisible({ timeout: 20_000 });
    await killBtn.click();
    await page.getByRole("button", { name: "Confirm Kill" }).click();
    const killStatusBanner = page.locator(".banner-info", { hasText: /Sent ECS.*StopTask/i });
    await expect(killStatusBanner).toBeVisible();
    await expect(killStatusBanner.getByText(/Replacement worker|surviving worker/i)).toBeVisible({
      timeout: 20_000,
    });

    // Launch a fresh low-value payout after killing a worker and verify surviving/replacement worker completes it
    const postKillRes = await page.request.post("/v1/runs", {
      headers: {
        origin: "http://localhost:8080",
        "sec-fetch-site": "same-origin",
      },
      data: {
        workflowName: "vendor-payout",
        queueName: "payments",
        input: {
          invoiceId: `inv-postkill-${Date.now()}`,
          vendorId: "vendor-acme",
          amountCents: 25_000,
          iban: "DE89370400440532013000",
        },
      },
    });
    expect(postKillRes.status()).toBe(201);
    const { runId: postKillRunId } = (await postKillRes.json()) as { runId: string };
    await page.goto(`/runs/${postKillRunId}`);
    await expect(page.getByText("WORKFLOW_COMPLETED")).toBeVisible({ timeout: 25_000 });

    // 11. Query Jaeger HTTP API to verify linked OTel traces exported from Control Plane & Workers
    let services: string[] = [];
    let traceCount = 0;
    const jaegerDeadline = Date.now() + 25_000;
    while (Date.now() < jaegerDeadline) {
      const resp = await page.request.get(`${JAEGER_URL}/api/services`);
      if (resp.ok()) {
        const body = (await resp.json()) as { data?: string[] };
        services = body.data ?? [];
      }
      if (services.includes("chronograph-control-plane")) {
        const tracesResp = await page.request.get(
          `${JAEGER_URL}/api/traces?service=chronograph-control-plane&limit=10`,
        );
        if (tracesResp.ok()) {
          const tb = (await tracesResp.json()) as { data?: unknown[] };
          traceCount = tb.data?.length ?? 0;
          if (traceCount > 0) break;
        }
      }
      await new Promise((r) => setTimeout(r, 1_000));
    }
    expect(services).toContain("chronograph-control-plane");
    expect(traceCount).toBeGreaterThan(0);
  });
});
