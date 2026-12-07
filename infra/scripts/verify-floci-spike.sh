#!/usr/bin/env bash
set -euo pipefail

# Phase 0 Floci Parity Spike
# Empirically verifies Open Questions 1-3 from docs/designs/chronograph.md:
#   Q1: Floci Cognito OIDC discovery + PKCE /oauth2/authorize vs InitiateAuth fallback
#   Q2: Floci ECS StopTask replacement timing & container-to-Floci networking
#   Q3: Floci RDS Postgres 17 + ElastiCache Redis provisioning & direct Postgres TCP RTT

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
FLOCI_IMAGE="${FLOCI_IMAGE:-floci/floci:latest}"
FLOCI_CONTAINER="${FLOCI_CONTAINER:-chronograph-floci-spike}"
FLOCI_ENDPOINT="${FLOCI_ENDPOINT:-http://localhost:4566}"
FLOCI_NETWORK="${FLOCI_NETWORK:-chronograph-spike-net}"
KEEP_FLOCI="${KEEP_FLOCI:-false}"

cleanup() {
  if [[ "${KEEP_FLOCI}" != "true" ]]; then
    docker rm -f "${FLOCI_CONTAINER}" >/dev/null 2>&1 || true
    # Clean up temporary spike containers spawned by Floci (floci-aws-*)
    for cid in $(docker ps -aq --filter "name=floci-aws-" 2>/dev/null || true); do
      docker rm -f "${cid}" >/dev/null 2>&1 || true
    done
    docker network rm "${FLOCI_NETWORK}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "==> [0/4] Checking Docker & OpenTofu availability"
docker info >/dev/null 2>&1 || {
  echo "ERROR: Docker daemon is not reachable. Start Docker Desktop / Colima and retry." >&2
  exit 1
}

if command -v tofu >/dev/null 2>&1; then
  TOFU_CMD=(tofu -chdir="${INFRA_DIR}")
elif command -v terraform >/dev/null 2>&1; then
  TOFU_CMD=(terraform -chdir="${INFRA_DIR}")
else
  echo "    Local tofu/terraform not found; using ghcr.io/opentofu/opentofu:latest container"
  TOFU_CMD=(docker run --rm -v "${INFRA_DIR}:/workspace" -w /workspace ghcr.io/opentofu/opentofu:latest)
fi

echo "==> [1/4] Validating OpenTofu AWS/Floci configuration"
"${TOFU_CMD[@]}" init -backend=false -input=false
"${TOFU_CMD[@]}" validate

echo "==> [2/4] Starting Floci (${FLOCI_IMAGE}) on ${FLOCI_ENDPOINT}"
docker network create "${FLOCI_NETWORK}" >/dev/null 2>&1 || true
docker rm -f "${FLOCI_CONTAINER}" >/dev/null 2>&1 || true
docker run -d \
  --name "${FLOCI_CONTAINER}" \
  --network "${FLOCI_NETWORK}" \
  -p 4566:4566 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -u root \
  "${FLOCI_IMAGE}" >/dev/null

echo -n "    Waiting for Floci readiness"
for i in $(seq 1 40); do
  if curl -fsS "${FLOCI_ENDPOINT}/_floci/health" >/dev/null 2>&1 || curl -fsS "${FLOCI_ENDPOINT}/" >/dev/null 2>&1; then
    echo " ready (${i}s)"
    break
  fi
  echo -n "."
  sleep 1
  if [[ "${i}" -eq 40 ]]; then
    echo " FAILED" >&2
    docker logs --tail 50 "${FLOCI_CONTAINER}" >&2 || true
    exit 1
  fi
done

echo "==> [3/4] Running Open Questions 1-3 parity probes via Node.js"
FLOCI_ENDPOINT="${FLOCI_ENDPOINT}" FLOCI_NETWORK="${FLOCI_NETWORK}" FLOCI_CONTAINER="${FLOCI_CONTAINER}" node --input-type=module - <<'EOF'
import { createHash, createHmac } from "node:crypto";
import net from "node:net";
import { execSync, execFileSync } from "node:child_process";

const ENDPOINT = process.env.FLOCI_ENDPOINT || "http://localhost:4566";
const REGION = "us-east-1";
const ACCESS_KEY = "test";
const SECRET_KEY = "test";

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}
function hmac(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

async function awsJson(service, target, bodyObj) {
  const url = new URL(ENDPOINT);
  const body = JSON.stringify(bodyObj);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const canonicalHeaders = `content-type:application/x-amz-json-1.1\nhost:${url.host}\nx-amz-date:${amzDate}\nx-amz-target:${target}\n`;
  const signedHeaders = "content-type;host;x-amz-date;x-amz-target";
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const credentialScope = `${dateStamp}/${REGION}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmac(`AWS4${SECRET_KEY}`, dateStamp);
  const kRegion = hmac(kDate, REGION);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  const auth = `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-date": amzDate,
      "x-amz-target": target,
      authorization: auth,
    },
    body,
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, ok: res.ok, body: json };
}

async function awsQuery(service, paramsObj) {
  const url = new URL(ENDPOINT);
  const params = new URLSearchParams(paramsObj);
  const body = params.toString();
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);
  const canonicalHeaders = `content-type:application/x-www-form-urlencoded\nhost:${url.host}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "content-type;host;x-amz-date";
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const credentialScope = `${dateStamp}/${REGION}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const kDate = hmac(`AWS4${SECRET_KEY}`, dateStamp);
  const kRegion = hmac(kDate, REGION);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  const auth = `AWS4-HMAC-SHA256 Credential=${ACCESS_KEY}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-amz-date": amzDate,
      authorization: auth,
    },
    body,
  });
  return { status: res.status, ok: res.ok, text: await res.text() };
}

const report = { q1_cognito: {}, q2_ecs: {}, q3_rds_redis: {} };

// --- Q1: Cognito OIDC Discovery, JWKS, Hosted UI PKCE vs InitiateAuth ---
console.log("\n--- [Q1] Probing Floci Cognito OIDC & PKCE ---");
const poolRes = await awsJson("cognito-idp", "AWSCognitoIdentityProviderService.CreateUserPool", {
  PoolName: "chronograph-spike-pool",
});
if (!poolRes.ok) throw new Error(`Cognito CreateUserPool failed (${poolRes.status}): ${JSON.stringify(poolRes.body)}`);
const poolId = poolRes.body.UserPool?.Id;
report.q1_cognito.poolId = poolId;

const clientRes = await awsJson("cognito-idp", "AWSCognitoIdentityProviderService.CreateUserPoolClient", {
  UserPoolId: poolId,
  ClientName: "chronograph-spike-client",
  ExplicitAuthFlows: ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
  AllowedOAuthFlows: ["code"],
  AllowedOAuthScopes: ["openid", "email", "profile"],
  AllowedOAuthFlowsUserPoolClient: true,
  CallbackURLs: ["http://localhost:8080/v1/auth/callback"],
});
const clientId = clientRes.body.UserPoolClient?.ClientId;
report.q1_cognito.clientId = clientId;

await awsJson("cognito-idp", "AWSCognitoIdentityProviderService.AdminCreateUser", {
  UserPoolId: poolId,
  Username: "approver@demo.local",
  UserAttributes: [{ Name: "email", Value: "approver@demo.local" }],
});
await awsJson("cognito-idp", "AWSCognitoIdentityProviderService.AdminSetUserPassword", {
  UserPoolId: poolId,
  Username: "approver@demo.local",
  Password: "DemoPassword123!",
  Permanent: true,
});

const oidcUrl = `${ENDPOINT}/${poolId}/.well-known/openid-configuration`;
const oidcRes = await fetch(oidcUrl);
report.q1_cognito.oidcDiscoveryStatus = oidcRes.status;
if (oidcRes.ok) {
  const doc = await oidcRes.json();
  report.q1_cognito.issuer = doc.issuer;
  report.q1_cognito.jwksUri = doc.jwks_uri;
  report.q1_cognito.authorizationEndpoint = doc.authorization_endpoint;
  if (doc.jwks_uri) {
    const jwksRes = await fetch(doc.jwks_uri);
    const jwks = jwksRes.ok ? await jwksRes.json() : null;
    report.q1_cognito.jwksKeyCount = jwks?.keys?.length ?? 0;
  }
  if (doc.authorization_endpoint) {
    const challenge = createHash("sha256").update("chronograph-spike-verifier-1234567890").digest("base64url");
    const authzRes = await fetch(`${doc.authorization_endpoint}?client_id=${clientId}&response_type=code&scope=openid&redirect_uri=http://localhost:8080/v1/auth/callback&code_challenge=${challenge}&code_challenge_method=S256&state=spike123`, { redirect: "manual" });
    report.q1_cognito.authorizeEndpointStatus = authzRes.status;
    report.q1_cognito.authorizeLocation = authzRes.headers.get("location");
    report.q1_cognito.authorizeContentType = authzRes.headers.get("content-type");
    report.q1_cognito.authorizeBodySnippet = (await authzRes.text()).slice(0, 200);
  }
}

const initAuthRes = await awsJson("cognito-idp", "AWSCognitoIdentityProviderService.InitiateAuth", {
  AuthFlow: "USER_PASSWORD_AUTH",
  ClientId: clientId,
  AuthParameters: { USERNAME: "approver@demo.local", PASSWORD: "DemoPassword123!" },
});
report.q1_cognito.initiateAuthOk = initAuthRes.ok && Boolean(initAuthRes.body.AuthenticationResult?.IdToken);
console.log("Q1 Result:", JSON.stringify(report.q1_cognito, null, 2));
if (!report.q1_cognito.initiateAuthOk) {
  throw new Error(`Q1 failed: Cognito InitiateAuth did not return IdToken: ${JSON.stringify(initAuthRes.body)}`);
}

// --- Q2: ECS Cluster / Service / StopTask replacement ---
console.log("\n--- [Q2] Probing Floci ECS Cluster, Service & StopTask ---");
const clusterRes = await awsJson("ecs", "AmazonEC2ContainerServiceV20141113.CreateCluster", {
  clusterName: "chronograph-spike-cluster",
});
report.q2_ecs.createClusterStatus = clusterRes.status;
if (!clusterRes.ok) {
  throw new Error(`Q2 failed: ECS CreateCluster returned ${clusterRes.status}: ${JSON.stringify(clusterRes.body)}`);
}

const tdRes = await awsJson("ecs", "AmazonEC2ContainerServiceV20141113.RegisterTaskDefinition", {
  family: "chronograph-spike-worker",
  networkMode: "bridge",
  containerDefinitions: [
    {
      name: "worker",
      image: "alpine:3.21",
      command: ["sh", "-c", "sleep 300"],
      memory: 128,
      cpu: 64,
    },
  ],
});
report.q2_ecs.registerTaskDefStatus = tdRes.status;

const svcRes = await awsJson("ecs", "AmazonEC2ContainerServiceV20141113.CreateService", {
  cluster: "chronograph-spike-cluster",
  serviceName: "spike-worker",
  taskDefinition: "chronograph-spike-worker",
  desiredCount: 1,
});
report.q2_ecs.createServiceStatus = svcRes.status;

let initialTaskArn = null;
for (let i = 0; i < 15; i++) {
  const listRes = await awsJson("ecs", "AmazonEC2ContainerServiceV20141113.ListTasks", {
    cluster: "chronograph-spike-cluster",
    serviceName: "spike-worker",
  });
  if (listRes.body.taskArns?.length > 0) {
    initialTaskArn = listRes.body.taskArns[0];
    break;
  }
  await new Promise((r) => setTimeout(r, 1000));
}
report.q2_ecs.initialTaskArn = initialTaskArn;

if (initialTaskArn) {
  const t0 = Date.now();
  const stopRes = await awsJson("ecs", "AmazonEC2ContainerServiceV20141113.StopTask", {
    cluster: "chronograph-spike-cluster",
    task: initialTaskArn,
    reason: "Phase 0 spike failover test",
  });
  report.q2_ecs.stopTaskStatus = stopRes.status;
  let replacedTaskArn = null;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const listRes = await awsJson("ecs", "AmazonEC2ContainerServiceV20141113.ListTasks", {
      cluster: "chronograph-spike-cluster",
      serviceName: "spike-worker",
    });
    const other = (listRes.body.taskArns || []).find((a) => a !== initialTaskArn);
    if (other) {
      replacedTaskArn = other;
      break;
    }
  }
  report.q2_ecs.autoReplaced = Boolean(replacedTaskArn);
  report.q2_ecs.replacementMs = replacedTaskArn ? Date.now() - t0 : null;
}
console.log("Q2 Result:", JSON.stringify(report.q2_ecs, null, 2));

// --- Q3: RDS Postgres 17 + ElastiCache Redis + Direct TCP RTT ---
console.log("\n--- [Q3] Probing Floci RDS Postgres 17 & ElastiCache Redis ---");
const rdsRes = await awsQuery("rds", {
  Action: "CreateDBInstance",
  Version: "2014-10-31",
  DBInstanceIdentifier: "chronograph-spike-pg",
  DBInstanceClass: "db.t3.micro",
  Engine: "postgres",
  EngineVersion: "17",
  MasterUsername: "postgres",
  MasterUserPassword: "SpikePassword123!",
  AllocatedStorage: "20",
});
report.q3_rds_redis.createRdsStatus = rdsRes.status;

let pgHost = null;
let pgPort = null;
for (let i = 0; i < 30; i++) {
  const desc = await awsQuery("rds", {
    Action: "DescribeDBInstances",
    Version: "2014-10-31",
    DBInstanceIdentifier: "chronograph-spike-pg",
  });
  const addrMatch = desc.text.match(/<Address>([^<]+)<\/Address>/);
  const portMatch = desc.text.match(/<Port>(\d+)<\/Port>/);
  const statusMatch = desc.text.match(/<DBInstanceStatus>([^<]+)<\/DBInstanceStatus>/);
  if (addrMatch && portMatch && statusMatch?.[1] === "available") {
    pgHost = addrMatch[1];
    pgPort = Number(portMatch[1]);
    break;
  }
  await new Promise((r) => setTimeout(r, 1000));
}
report.q3_rds_redis.rdsEndpoint = pgHost ? `${pgHost}:${pgPort}` : null;
try {
  const psBefore = execSync("docker ps -a --format '{{.Names}} | {{.Image}} | {{.Status}} | {{.Ports}}'", { encoding: "utf8" });
  report.q3_rds_redis.dockerContainersAfterRds = psBefore.trim().split("\n");
} catch {
  // ignore
}

// Measure direct TCP RTT from inside the Floci Docker network to the spawned RDS Postgres container (:5432)
// and also check whether the Floci RDS endpoint is reachable inside the Docker network.
const rdsContainerName = (report.q3_rds_redis.dockerContainersAfterRds || [])
  .map((line) => line.split(" | ")[0]?.trim())
  .find((name) => name && name.startsWith("floci-aws-rds-db-"));

if (rdsContainerName) {
  const inspectNet = execSync(
    `docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}={{$v.IPAddress}} {{end}}' ${rdsContainerName}`,
    { encoding: "utf8" },
  ).trim();
  report.q3_rds_redis.rdsContainer = rdsContainerName;
  report.q3_rds_redis.rdsContainerNetworks = inspectNet;
  const firstEntry = inspectNet.split(/\s+/)[0] || "";
  const [netName, containerIp] = firstEntry.split("=");
  if (netName && containerIp) {
    const probeScript = `
      const net = require("node:net");
      (async () => {
        const rtts = [];
        for (let attempt = 0; attempt < 20 && rtts.length === 0; attempt++) {
          try {
            await new Promise((res, rej) => {
              const t0 = performance.now();
              const s = net.createConnection({ host: "${containerIp}", port: 5432 }, () => {
                rtts.push(Number((performance.now() - t0).toFixed(2)));
                s.end();
                res();
              });
              s.on("error", rej);
              s.setTimeout(1500, () => { s.destroy(); rej(new Error("timeout")); });
            });
          } catch { await new Promise((r) => setTimeout(r, 500)); }
        }
        for (let i = 0; i < 4 && rtts.length > 0; i++) {
          await new Promise((res, rej) => {
            const t0 = performance.now();
            const s = net.createConnection({ host: "${containerIp}", port: 5432 }, () => {
              rtts.push(Number((performance.now() - t0).toFixed(2)));
              s.end();
              res();
            });
            s.on("error", rej);
          });
        }
        const flociRes = await fetch("http://${process.env.FLOCI_CONTAINER}:4566/${poolId}/.well-known/jwks.json");
        console.log(JSON.stringify({ containerIp: "${containerIp}", port: 5432, rtts, internalJwksStatus: flociRes.status }));
      })();
    `;
    const probeOut = execFileSync(
      "docker",
      ["run", "--rm", "--network", netName, "node:22-alpine", "node", "-e", probeScript],
      { encoding: "utf8" },
    ).trim();
    const parsed = JSON.parse(probeOut);
    report.q3_rds_redis.rdsDirectContainerIp = `${parsed.containerIp}:${parsed.port}`;
    report.q3_rds_redis.rdsTcpRttMs = parsed.rtts;
    report.q2_ecs.containerToFlociInternalJwksStatus = parsed.internalJwksStatus;
  }
}

const redisRes = await awsQuery("elasticache", {
  Action: "CreateCacheCluster",
  Version: "2015-02-02",
  CacheClusterId: "chronograph-spike-redis",
  Engine: "redis",
  CacheNodeType: "cache.t3.micro",
  NumCacheNodes: "1",
});
report.q3_rds_redis.createRedisStatus = redisRes.status;
const redisDesc = await awsQuery("elasticache", {
  Action: "DescribeCacheClusters",
  Version: "2015-02-02",
  CacheClusterId: "chronograph-spike-redis",
  ShowCacheNodeInfo: "true",
});
const redisPortMatch = redisDesc.text.match(/<Port>(\d+)<\/Port>/);
const redisAddrMatch = redisDesc.text.match(/<Address>([^<]+)<\/Address>/);
report.q3_rds_redis.redisEndpoint = redisAddrMatch ? `${redisAddrMatch[1]}:${redisPortMatch?.[1]}` : null;

try {
  const psOut = execSync("docker ps --format '{{.Names}} | {{.Image}} | {{.Ports}}'", { encoding: "utf8" });
  report.q3_rds_redis.runningContainers = psOut.trim().split("\n");
} catch {
  // ignore
}

console.log("Q3 Result:", JSON.stringify(report.q3_rds_redis, null, 2));
if (!report.q3_rds_redis.rdsTcpRttMs?.length) {
  throw new Error(`Q3 failed: Could not connect to Floci RDS Postgres endpoint ${report.q3_rds_redis.rdsEndpoint}`);
}
console.log("\n==> [4/4] Phase 0 Floci parity spike completed.");
EOF
