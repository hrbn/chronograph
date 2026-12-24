variable "project_name" { type = string }
variable "aws_region" { type = string }
variable "use_floci" { type = bool }
variable "aws_access_key" {
  type      = string
  default   = null
  sensitive = true
}
variable "aws_secret_key" {
  type      = string
  default   = null
  sensitive = true
}
variable "deploy_services" { type = bool }
variable "control_plane_image" { type = string }
variable "worker_image" { type = string }
variable "jaeger_image" { type = string }
variable "rds_address" { type = string }
variable "rds_port" { type = number }
variable "rds_db_name" { type = string }
variable "db_api_password" {
  type      = string
  sensitive = true
}
variable "db_system_password" {
  type      = string
  sensitive = true
}
variable "redis_address" { type = string }
variable "redis_port" { type = number }
variable "cognito_user_pool_id" { type = string }
variable "cognito_client_id" { type = string }
variable "cognito_hosted_ui_base_url" {
  type    = string
  default = ""
}
variable "floci_external_endpoint" {
  type    = string
  default = null
}
variable "floci_internal_endpoint" {
  type    = string
  default = null
}
variable "public_origin" { type = string }
variable "webauthn_rp_id" { type = string }
variable "control_plane_internal_url" { type = string }
variable "jaeger_otlp_internal_endpoint" { type = string }
variable "jaeger_ui_url" { type = string }
variable "oidc_issuer_external" {
  type    = string
  default = ""
}
variable "oidc_jwks_internal_url" {
  type    = string
  default = ""
}
variable "oidc_authorize_url" {
  type    = string
  default = ""
}
variable "oidc_token_internal_url" {
  type    = string
  default = ""
}
variable "oidc_client_id" {
  type    = string
  default = ""
}
variable "oidc_client_secret" {
  type      = string
  default   = ""
  sensitive = true
}
variable "oidc_provider_name" {
  type    = string
  default = "SSO"
}
variable "jwt_active_key_pem" {
  type      = string
  sensitive = true
}
variable "session_secret" {
  type      = string
  sensitive = true
}
variable "worker_queue_name" { type = string }
variable "worker_build_id" { type = string }
variable "worker_live_client_id" { type = string }
variable "worker_live_client_secret" {
  type      = string
  sensitive = true
}
variable "worker_shadow_client_id" { type = string }
variable "worker_shadow_client_secret" {
  type      = string
  sensitive = true
}
variable "enable_demo_mode" { type = bool }
variable "enable_demo_chaos" { type = bool }

locals {
  database_url_api    = "postgres://chronograph_api:${urlencode(var.db_api_password)}@${var.rds_address}:${var.rds_port}/${urlencode(var.rds_db_name)}"
  database_url_system = "postgres://chronograph_system:${urlencode(var.db_system_password)}@${var.rds_address}:${var.rds_port}/${urlencode(var.rds_db_name)}"
  redis_url           = "redis://${var.redis_address}:${var.redis_port}"
  origin_trimmed      = trimsuffix(var.public_origin, "/")
  cognito_aws_issuer  = "https://cognito-idp.${var.aws_region}.amazonaws.com/${var.cognito_user_pool_id}"

  oidc_defaults = var.use_floci ? {
    issuer    = "${var.floci_external_endpoint}/${var.cognito_user_pool_id}"
    jwks      = "${var.floci_internal_endpoint}/${var.cognito_user_pool_id}/.well-known/jwks.json"
    authorize = "${var.floci_external_endpoint}/cognito-idp/oauth2/authorize"
    token     = "${var.floci_internal_endpoint}/cognito-idp/oauth2/token"
  } : {
    issuer    = local.cognito_aws_issuer
    jwks      = "${local.cognito_aws_issuer}/.well-known/jwks.json"
    authorize = var.cognito_hosted_ui_base_url != "" ? "${var.cognito_hosted_ui_base_url}/oauth2/authorize" : ""
    token     = var.cognito_hosted_ui_base_url != "" ? "${var.cognito_hosted_ui_base_url}/oauth2/token" : ""
  }

  oidc_issuer_ext          = coalesce(var.oidc_issuer_external, local.oidc_defaults.issuer)
  oidc_jwks_int            = coalesce(var.oidc_jwks_internal_url, local.oidc_defaults.jwks)
  oidc_authorize_ext       = try(coalesce(var.oidc_authorize_url, local.oidc_defaults.authorize), "")
  oidc_token_int           = try(coalesce(var.oidc_token_internal_url, local.oidc_defaults.token), "")
  effective_oidc_client_id = coalesce(var.oidc_client_id, var.cognito_client_id)

  control_plane_base_env = [
    { name = "PORT", value = "8080" },
    { name = "HOST", value = "0.0.0.0" },
    { name = "DATABASE_URL_API", value = local.database_url_api },
    { name = "REDIS_URL", value = local.redis_url },
    { name = "CHRONOGRAPH_AUTH_MODE", value = "oidc" },
    { name = "CHRONOGRAPH_JWT_ACTIVE_KEY", value = var.jwt_active_key_pem },
    { name = "CHRONOGRAPH_JWT_ACTIVE_KID", value = "ed25519-active-1" },
    { name = "CHRONOGRAPH_SESSION_SECRET", value = var.session_secret },
    { name = "OIDC_ISSUER_EXTERNAL", value = local.oidc_issuer_ext },
    { name = "OIDC_JWKS_INTERNAL_URL", value = local.oidc_jwks_int },
    { name = "OIDC_CLIENT_ID", value = local.effective_oidc_client_id },
    { name = "OIDC_PROVIDER_NAME", value = var.oidc_provider_name },
    { name = "OIDC_REDIRECT_URI", value = "${local.origin_trimmed}/v1/auth/callback" },
    { name = "WEBAUTHN_RP_ID", value = var.webauthn_rp_id },
    { name = "WEBAUTHN_ORIGIN", value = local.origin_trimmed },
    { name = "ENABLE_DEMO_MODE", value = tostring(var.enable_demo_mode) },
    { name = "ENABLE_DEMO_CHAOS", value = tostring(var.enable_demo_chaos) },
    { name = "AWS_REGION", value = var.aws_region },
    { name = "ECS_CLUSTER_NAME", value = aws_ecs_cluster.main.name },
    { name = "ECS_WORKER_SERVICE_NAME", value = "worker-live" },
    { name = "OTEL_EXPORTER_OTLP_ENDPOINT", value = var.jaeger_otlp_internal_endpoint },
    { name = "JAEGER_UI_URL", value = var.jaeger_ui_url },
    { name = "LOG_LEVEL", value = "info" },
  ]

  control_plane_optional_env = concat(
    local.oidc_authorize_ext != "" ? [{ name = "OIDC_AUTHORIZE_URL", value = local.oidc_authorize_ext }] : [],
    local.oidc_token_int != "" ? [{ name = "OIDC_TOKEN_INTERNAL_URL", value = local.oidc_token_int }] : [],
    var.oidc_client_secret != "" ? [{ name = "OIDC_CLIENT_SECRET", value = var.oidc_client_secret }] : [],
    var.use_floci ? [
      { name = "COGNITO_ENDPOINT_INTERNAL_URL", value = var.floci_internal_endpoint },
      { name = "AWS_ENDPOINT_URL", value = var.floci_internal_endpoint },
      { name = "AWS_ACCESS_KEY_ID", value = var.aws_access_key },
      { name = "AWS_SECRET_ACCESS_KEY", value = var.aws_secret_key },
    ] : [],
  )
}

resource "aws_ecs_cluster" "main" {
  name = "${var.project_name}-cluster"
}

resource "aws_ecs_task_definition" "jaeger" {
  family       = "${var.project_name}-jaeger"
  network_mode = "bridge"

  container_definitions = jsonencode([
    {
      name      = "jaeger"
      image     = var.jaeger_image
      essential = true
      memory    = 256
      cpu       = 128
      environment = [
        { name = "COLLECTOR_OTLP_ENABLED", value = "true" },
      ]
      portMappings = [
        { containerPort = 16686, hostPort = 16686, protocol = "tcp" },
        { containerPort = 4317, hostPort = 4317, protocol = "tcp" },
        { containerPort = 4318, hostPort = 4318, protocol = "tcp" },
      ]
    }
  ])
}

resource "aws_ecs_service" "jaeger" {
  count           = var.deploy_services ? 1 : 0
  name            = "jaeger"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.jaeger.arn
  desired_count   = 1
}

resource "aws_ecs_task_definition" "control_plane" {
  family       = "${var.project_name}-control-plane"
  network_mode = "bridge"

  lifecycle {
    precondition {
      condition     = local.oidc_authorize_ext != "" && local.oidc_token_int != ""
      error_message = "OIDC authorize and token endpoints must be configured: set cognito_domain_prefix (for the provisioned Cognito Hosted UI) or provide explicit oidc_authorize_url and oidc_token_internal_url."
    }
  }

  container_definitions = jsonencode([
    {
      name      = "control-plane"
      image     = var.control_plane_image
      essential = true
      memory    = 512
      cpu       = 256
      portMappings = [
        { containerPort = 8080, hostPort = 8080, protocol = "tcp" },
      ]
      environment = concat(local.control_plane_base_env, local.control_plane_optional_env)
    }
  ])
}

resource "aws_ecs_service" "control_plane" {
  count           = var.deploy_services ? 1 : 0
  name            = "control-plane"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.control_plane.arn
  desired_count   = 1
}

resource "aws_ecs_task_definition" "scheduler" {
  family       = "${var.project_name}-scheduler"
  network_mode = "bridge"

  container_definitions = jsonencode([
    {
      name      = "scheduler"
      image     = var.control_plane_image
      command   = ["node", "dist/scheduler.js"]
      essential = true
      memory    = 256
      cpu       = 128
      environment = [
        { name = "DATABASE_URL_SYSTEM", value = local.database_url_system },
        { name = "REDIS_URL", value = local.redis_url },
        { name = "SCHEDULER_METRICS_PORT", value = "9091" },
        { name = "LOG_LEVEL", value = "info" },
        { name = "OTEL_EXPORTER_OTLP_ENDPOINT", value = var.jaeger_otlp_internal_endpoint },
      ]
    }
  ])
}

resource "aws_ecs_service" "scheduler" {
  count           = var.deploy_services ? 1 : 0
  name            = "scheduler"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.scheduler.arn
  desired_count   = 2
}

resource "aws_ecs_task_definition" "worker_live" {
  family       = "${var.project_name}-worker-live"
  network_mode = "bridge"

  container_definitions = jsonencode([
    {
      name      = "worker-live"
      image     = var.worker_image
      essential = true
      memory    = 256
      cpu       = 128
      environment = [
        { name = "CHRONOGRAPH_CONTROL_PLANE_URL", value = var.control_plane_internal_url },
        { name = "CHRONOGRAPH_QUEUE_NAME", value = var.worker_queue_name },
        { name = "CHRONOGRAPH_QUEUE_MODE", value = "live" },
        { name = "CHRONOGRAPH_WORKER_CLIENT_ID", value = var.worker_live_client_id },
        { name = "CHRONOGRAPH_WORKER_CLIENT_SECRET", value = var.worker_live_client_secret },
        { name = "CHRONOGRAPH_WORKER_BUILD_ID", value = var.worker_build_id },
        { name = "CHRONOGRAPH_LEASE_DURATION_MS", value = "5000" },
        { name = "CHRONOGRAPH_POLL_WAIT_MS", value = "2000" },
        { name = "CHRONOGRAPH_CONCURRENCY", value = "4" },
        { name = "OTEL_EXPORTER_OTLP_ENDPOINT", value = var.jaeger_otlp_internal_endpoint },
      ]
    }
  ])
}

resource "aws_ecs_service" "worker_live" {
  count           = var.deploy_services ? 1 : 0
  name            = "worker-live"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker_live.arn
  desired_count   = 2
}

resource "aws_ecs_task_definition" "worker_shadow" {
  family       = "${var.project_name}-worker-shadow"
  network_mode = "bridge"

  container_definitions = jsonencode([
    {
      name      = "worker-shadow"
      image     = var.worker_image
      essential = true
      memory    = 256
      cpu       = 128
      environment = [
        { name = "CHRONOGRAPH_CONTROL_PLANE_URL", value = var.control_plane_internal_url },
        { name = "CHRONOGRAPH_QUEUE_NAME", value = var.worker_queue_name },
        { name = "CHRONOGRAPH_QUEUE_MODE", value = "shadow" },
        { name = "CHRONOGRAPH_WORKER_CLIENT_ID", value = var.worker_shadow_client_id },
        { name = "CHRONOGRAPH_WORKER_CLIENT_SECRET", value = var.worker_shadow_client_secret },
        { name = "CHRONOGRAPH_WORKER_BUILD_ID", value = var.worker_build_id },
        { name = "CHRONOGRAPH_LEASE_DURATION_MS", value = "5000" },
        { name = "CHRONOGRAPH_POLL_WAIT_MS", value = "2000" },
        { name = "CHRONOGRAPH_CONCURRENCY", value = "4" },
        { name = "OTEL_EXPORTER_OTLP_ENDPOINT", value = var.jaeger_otlp_internal_endpoint },
      ]
    }
  ])
}

resource "aws_ecs_service" "worker_shadow" {
  count           = var.deploy_services ? 1 : 0
  name            = "worker-shadow"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker_shadow.arn
  desired_count   = 1
}

output "cluster_name" {
  value = aws_ecs_cluster.main.name
}

output "worker_live_service_name" {
  value = "worker-live"
}
