#!/usr/bin/env bash
set -euo pipefail

# Deterministic < 5 min Floci local AWS stack bootstrap for Chronograph.
# Provisions VPC, RDS PostgreSQL 17, ElastiCache Redis, Cognito User Pool + PKCE Client,
# runs migrations & demo seeding, and deploys ECS services (Jaeger, Control Plane on :8080,
# 2x Scheduler, 2x Worker-Live, 1x Worker-Shadow).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${INFRA_DIR}/.." && pwd)"

FLOCI_IMAGE="${FLOCI_IMAGE:-floci/floci:latest}"
FLOCI_CONTAINER="${FLOCI_CONTAINER:-chronograph-floci}"
FLOCI_ENDPOINT="${FLOCI_ENDPOINT:-http://localhost:4566}"
DB_MASTER_PASSWORD="${DB_MASTER_PASSWORD:-chronograph_master_pass}"
DB_API_PASSWORD="${DB_API_PASSWORD:-chronograph_api_pass}"
DB_SYSTEM_PASSWORD="${DB_SYSTEM_PASSWORD:-chronograph_system_pass}"

START_TS=$(date +%s)

echo "==> [1/6] Checking Docker and OpenTofu tooling"
docker info >/dev/null 2>&1 || {
  echo "ERROR: Docker daemon is not running." >&2
  exit 1
}

if command -v tofu >/dev/null 2>&1; then
  TOFU_MODE="native"
elif command -v terraform >/dev/null 2>&1; then
  TOFU_MODE="terraform"
else
  TOFU_MODE="docker"
fi

run_tofu() {
  if [[ "${TOFU_MODE}" == "native" ]]; then
    tofu -chdir="${INFRA_DIR}" "$@"
  elif [[ "${TOFU_MODE}" == "terraform" ]]; then
    terraform -chdir="${INFRA_DIR}" "$@"
  else
    docker run --rm \
      --add-host=host.docker.internal:host-gateway \
      -v "${INFRA_DIR}:/workspace" \
      -w /workspace \
      -e TF_VAR_floci_internal_endpoint="${TF_VAR_floci_internal_endpoint:-}" \
      -e TF_VAR_control_plane_internal_url="${TF_VAR_control_plane_internal_url:-}" \
      -e TF_VAR_jaeger_otlp_internal_endpoint="${TF_VAR_jaeger_otlp_internal_endpoint:-}" \
      -e TF_VAR_jwt_active_key_pem="${TF_VAR_jwt_active_key_pem:-}" \
      -e TF_VAR_db_master_password="${DB_MASTER_PASSWORD}" \
      -e TF_VAR_db_api_password="${DB_API_PASSWORD}" \
      -e TF_VAR_db_system_password="${DB_SYSTEM_PASSWORD}" \
      ghcr.io/opentofu/opentofu:latest "$@"
  fi
}

echo "==> [2/6] Building Control Plane (+ Web SPA) and Demo Worker Docker images"
docker build -f "${REPO_ROOT}/infra/docker/Dockerfile.control-plane" -t chronograph-control-plane:local "${REPO_ROOT}"
docker build -f "${REPO_ROOT}/infra/docker/Dockerfile.worker" -t chronograph-worker:local "${REPO_ROOT}"

echo "==> [3/6] Starting clean Floci AWS emulator (${FLOCI_IMAGE})"
docker rm -f "${FLOCI_CONTAINER}" chronograph-pg-proxy >/dev/null 2>&1 || true
for cid in $(docker ps -aq --filter "name=floci-aws-" 2>/dev/null || true); do
  docker rm -f "${cid}" >/dev/null 2>&1 || true
done
rm -f "${INFRA_DIR}/terraform.tfstate" "${INFRA_DIR}/terraform.tfstate.backup"

docker run -d \
  --name "${FLOCI_CONTAINER}" \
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

FLOCI_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${FLOCI_CONTAINER}")"
echo "    Floci bridge IP: ${FLOCI_IP}"

# Generate a fresh Ed25519 PKCS8 private key for worker JWT signing
JWT_ACTIVE_KEY_PEM="$(node -e 'const { generateKeyPairSync } = require("node:crypto"); const { privateKey } = generateKeyPairSync("ed25519"); process.stdout.write(privateKey.export({ type: "pkcs8", format: "pem" }).toString());')"

export TF_VAR_floci_internal_endpoint="http://${FLOCI_IP}:4566"
export TF_VAR_control_plane_internal_url="http://host.docker.internal:8080"
export TF_VAR_jaeger_otlp_internal_endpoint="http://host.docker.internal:4317"
export TF_VAR_jwt_active_key_pem="${JWT_ACTIVE_KEY_PEM}"
export TF_VAR_db_master_password="${DB_MASTER_PASSWORD}"
export TF_VAR_db_api_password="${DB_API_PASSWORD}"
export TF_VAR_db_system_password="${DB_SYSTEM_PASSWORD}"
if [[ "${TOFU_MODE}" == "docker" ]]; then
  TOFU_ENDPOINT_VAR="http://${FLOCI_IP}:4566"
else
  TOFU_ENDPOINT_VAR="${FLOCI_ENDPOINT}"
fi

TOFU_COMMON_VARS=(
  -var="floci_endpoint=${TOFU_ENDPOINT_VAR}"
  -var="floci_internal_endpoint=${TF_VAR_floci_internal_endpoint}"
  -var="control_plane_internal_url=${TF_VAR_control_plane_internal_url}"
  -var="jaeger_otlp_internal_endpoint=${TF_VAR_jaeger_otlp_internal_endpoint}"
  -var="db_master_password=${DB_MASTER_PASSWORD}"
  -var="db_api_password=${DB_API_PASSWORD}"
  -var="db_system_password=${DB_SYSTEM_PASSWORD}"
)

echo "==> [4/6] Stage 1 OpenTofu apply: VPC, RDS PostgreSQL 17, ElastiCache Redis, Cognito & ECS Cluster"
run_tofu init -input=false
run_tofu apply -auto-approve -input=false \
  "${TOFU_COMMON_VARS[@]}" \
  -var="deploy_services=false"

RDS_ADDRESS="$(run_tofu output -raw rds_address)"
RDS_PORT="$(run_tofu output -raw rds_port)"
RDS_DB_NAME="$(run_tofu output -raw rds_db_name)"
COGNITO_USER_POOL_ID="$(run_tofu output -raw cognito_user_pool_id)"
COGNITO_CLIENT_ID="$(run_tofu output -raw cognito_client_id)"

# Resolve real container bridge IPs for Floci-managed RDS PostgreSQL 17 and ElastiCache Valkey/Redis
RDS_CONTAINER="$(docker ps --format '{{.Names}}' --filter 'name=floci-aws-rds' | head -n 1 || true)"
REDIS_CONTAINER="$(docker ps --format '{{.Names}}' --filter 'name=floci-aws-valkey' | head -n 1 || true)"
RDS_BRIDGE_IP="${RDS_ADDRESS}"
REDIS_BRIDGE_IP=""
if [[ -n "${RDS_CONTAINER}" ]]; then
  IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${RDS_CONTAINER}" 2>/dev/null || true)"
  if [[ -n "${IP}" ]]; then RDS_BRIDGE_IP="${IP}"; fi
fi
if [[ -n "${REDIS_CONTAINER}" ]]; then
  IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "${REDIS_CONTAINER}" 2>/dev/null || true)"
  if [[ -n "${IP}" ]]; then REDIS_BRIDGE_IP="${IP}"; fi
fi

# Expose Floci RDS PostgreSQL 17 to host via a lightweight local TCP forwarder on port 15432
# (works identically on macOS OrbStack, macOS Docker Desktop, and Linux CI for seeding & benchmarks)
HOST_PG_HOST="127.0.0.1"
HOST_PG_PORT="15432"
docker rm -f chronograph-pg-proxy >/dev/null 2>&1 || true
docker run -d \
  --name chronograph-pg-proxy \
  --network bridge \
  -p 127.0.0.1:15432:5432 \
  -e RDS_IP="${RDS_BRIDGE_IP}" \
  node:22-alpine \
  node -e 'const net=require("net");net.createServer(s=>{const u=net.connect(5432,process.env.RDS_IP);s.pipe(u);u.pipe(s);s.on("error",()=>u.destroy());u.on("error",()=>s.destroy());}).listen(5432,"0.0.0.0");' >/dev/null

DATABASE_URL_ADMIN="postgres://chronograph:${DB_MASTER_PASSWORD}@${HOST_PG_HOST}:${HOST_PG_PORT}/${RDS_DB_NAME}"
echo "    RDS endpoint: ${RDS_BRIDGE_IP}:${RDS_PORT}/${RDS_DB_NAME} (host proxy ${HOST_PG_HOST}:${HOST_PG_PORT})"
echo "    Redis endpoint: ${REDIS_BRIDGE_IP:-localhost}:6379"

echo -n "    Waiting for PostgreSQL 17 readiness"
for i in $(seq 1 40); do
  if (cd "${REPO_ROOT}" && DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN}" node --input-type=module -e '
    import pg from "pg";
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL_ADMIN, connectionTimeoutMillis: 2000 });
    await c.connect();
    await c.query("SELECT 1");
    await c.end();
  ') >/dev/null 2>&1; then
    echo " ready (${i}s)"
    break
  fi
  echo -n "."
  sleep 1
  if [[ "${i}" -eq 40 ]]; then
    echo " FAILED" >&2
    exit 1
  fi
done

echo "==> [5/6] Running SQL migrations and deterministic demo seeding (seed-demo.ts)"
DATABASE_URL_ADMIN="${DATABASE_URL_ADMIN}" \
DB_API_PASSWORD="${DB_API_PASSWORD}" \
DB_SYSTEM_PASSWORD="${DB_SYSTEM_PASSWORD}" \
FLOCI_ENDPOINT="${FLOCI_ENDPOINT}" \
COGNITO_USER_POOL_ID="${COGNITO_USER_POOL_ID}" \
COGNITO_CLIENT_ID="${COGNITO_CLIENT_ID}" \
pnpm -C "${REPO_ROOT}" exec tsx infra/scripts/seed-demo.ts

echo "==> [6/6] Stage 2 OpenTofu apply: Deploying ECS services (Jaeger, Control Plane, 2x Scheduler, 2x Worker-Live, 1x Worker-Shadow)"
run_tofu apply -auto-approve -input=false \
  "${TOFU_COMMON_VARS[@]}" \
  -var="rds_host_override=${RDS_BRIDGE_IP}" \
  -var="redis_host_override=${REDIS_BRIDGE_IP}" \
  -var="deploy_services=true"

echo -n "    Waiting for Control Plane (http://localhost:8080/readyz)"
for i in $(seq 1 60); do
  if curl -fsS http://localhost:8080/readyz >/dev/null 2>&1; then
    echo " ready (${i}s)"
    break
  fi
  echo -n "."
  sleep 1
  if [[ "${i}" -eq 60 ]]; then
    echo " FAILED" >&2
    for c in $(docker ps -a --format '{{.Names}}' --filter 'name=floci-aws-ecs' 2>/dev/null || true); do
      echo "--- logs(${c}) ---" >&2
      docker logs --tail 30 "${c}" >&2 || true
    done
    exit 1
  fi
done

echo -n "    Waiting for Jaeger UI (http://localhost:16686)"
for i in $(seq 1 30); do
  if curl -fsS http://localhost:16686/ >/dev/null 2>&1; then
    echo " ready (${i}s)"
    break
  fi
  echo -n "."
  sleep 1
done

ELAPSED=$(( $(date +%s) - START_TS ))
echo ""
echo "================================================================"
echo "Chronograph Floci Stack Ready in ${ELAPSED}s"
echo "  Console & API : http://localhost:8080"
echo "  Jaeger UI     : http://localhost:16686"
echo "  Floci AWS API : ${FLOCI_ENDPOINT}"
echo "  Cognito Pool  : ${COGNITO_USER_POOL_ID} (Client: ${COGNITO_CLIENT_ID})"
echo "  Demo Logins   : admin@demo.local / approver@demo.local / operator@demo.local / viewer@demo.local"
echo "  Password      : DemoPassword123!"
echo "================================================================"
