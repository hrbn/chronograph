import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { buildAwsEcsClientConfig } from "../src/routes/demo-chaos.js";

const BASE_ENV = {
  DATABASE_URL_API: "postgres://u:p@localhost:5432/db",
};

describe("demo-chaos buildAwsEcsClientConfig", () => {
  it("defers to the AWS SDK default IAM credential chain unless both static AWS keys are set", () => {
    const baseCfg = loadConfig({ ...BASE_ENV, AWS_REGION: "us-west-2" });

    const defaultChain = buildAwsEcsClientConfig(baseCfg, {});
    expect(defaultChain.region).toBe("us-west-2");
    expect("credentials" in defaultChain).toBe(false);
    expect("endpoint" in defaultChain).toBe(false);

    const partialOnly = buildAwsEcsClientConfig(baseCfg, { AWS_ACCESS_KEY_ID: "only-key" });
    expect("credentials" in partialOnly).toBe(false);

    const withEndpointCfg = loadConfig({
      ...BASE_ENV,
      AWS_REGION: "us-east-1",
      AWS_ENDPOINT_URL: "http://localhost:4566",
    });
    const explicit = buildAwsEcsClientConfig(withEndpointCfg, {
      AWS_ACCESS_KEY_ID: "test",
      AWS_SECRET_ACCESS_KEY: "test",
    });
    expect(explicit.endpoint).toBe("http://localhost:4566");
    expect(explicit.credentials).toEqual({ accessKeyId: "test", secretAccessKey: "test" });
  });
});
