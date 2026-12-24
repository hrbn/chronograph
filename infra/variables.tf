variable "project_name" {
  description = "Prefix for provisioned Chronograph AWS resources."
  type        = string
  default     = "chronograph"
}

variable "aws_region" {
  description = "AWS region for Chronograph infrastructure."
  type        = string
  default     = "us-east-1"
}

variable "aws_access_key" {
  description = "Static access key used only when targeting Floci locally."
  type        = string
  default     = null
  sensitive   = true
}

variable "aws_secret_key" {
  description = "Static secret key used only when targeting Floci locally."
  type        = string
  default     = null
  sensitive   = true
}

variable "use_floci" {
  description = "Enable local Floci AWS emulator overrides (isolated in floci.auto.tfvars)."
  type        = bool
  default     = false
}

variable "floci_endpoint" {
  description = "Endpoint URL OpenTofu uses to reach the Floci AWS emulator."
  type        = string
  default     = null
}

variable "floci_external_endpoint" {
  description = "Browser-reachable Floci endpoint URL for OIDC issuer and authorize URLs."
  type        = string
  default     = null
}

variable "floci_internal_endpoint" {
  description = "Container-reachable Floci emulator endpoint URL (e.g. http://172.17.0.2:4566)."
  type        = string
  default     = null
}

variable "public_origin" {
  description = "Public HTTPS origin of the Chronograph console & API (e.g. https://chronograph.example.com)."
  type        = string
}

variable "webauthn_rp_id" {
  description = "WebAuthn Relying Party ID matching the public origin host (e.g. chronograph.example.com)."
  type        = string
}

variable "control_plane_internal_url" {
  description = "Container-reachable Control Plane HTTP URL for ECS worker services."
  type        = string
}

variable "jaeger_otlp_internal_endpoint" {
  description = "Container-reachable OTLP gRPC endpoint for tracing backend."
  type        = string
  default     = ""
}

variable "jaeger_ui_url" {
  description = "Browser-reachable tracing UI URL for Time-Travel Scrubber links."
  type        = string
}

variable "oidc_issuer_external" {
  description = "Optional external OIDC issuer URL (defaults to Cognito pool issuer when blank)."
  type        = string
  default     = ""
}

variable "oidc_jwks_internal_url" {
  description = "Optional internal OIDC JWKS URL (defaults to Cognito JWKS URL when blank)."
  type        = string
  default     = ""
}

variable "oidc_authorize_url" {
  description = "Optional browser-reachable OIDC authorization endpoint URL."
  type        = string
  default     = ""
}

variable "oidc_token_internal_url" {
  description = "Optional internal OIDC token endpoint URL."
  type        = string
  default     = ""
}

variable "oidc_client_id" {
  description = "Optional external OIDC client ID (defaults to provisioned Cognito client ID when blank)."
  type        = string
  default     = ""
}

variable "oidc_client_secret" {
  description = "Optional confidential OIDC client secret for authorization-code exchange."
  type        = string
  default     = ""
  sensitive   = true
}

variable "oidc_provider_name" {
  description = "Display name shown on the console SSO button."
  type        = string
  default     = "SSO"
}

variable "cognito_domain_prefix" {
  description = "Cognito Hosted UI domain prefix for real AWS deployments (required when use_floci=false and explicit oidc_authorize_url/oidc_token_internal_url are not provided)."
  type        = string
  default     = ""
}

variable "db_master_password" {
  description = "Master password for the PostgreSQL 17 RDS instance."
  type        = string
  sensitive   = true
}

variable "db_api_password" {
  description = "Password for the least-privilege chronograph_api PostgreSQL role."
  type        = string
  sensitive   = true
}

variable "db_system_password" {
  description = "Password for the chronograph_system PostgreSQL role."
  type        = string
  sensitive   = true
}

variable "control_plane_image" {
  description = "Docker image for Control Plane and Scheduler ECS services."
  type        = string
  default     = "chronograph-control-plane:local"
}

variable "worker_image" {
  description = "Docker image for Live and Shadow Worker ECS services."
  type        = string
  default     = "chronograph-worker:local"
}

variable "jaeger_image" {
  description = "Docker image for Jaeger all-in-one tracing backend."
  type        = string
  default     = "jaegertracing/all-in-one:latest"
}

variable "jwt_active_key_pem" {
  description = "PKCS8 PEM-encoded Ed25519 private key for signing worker and OAuth2 JWTs."
  type        = string
  default     = ""
  sensitive   = true
}

variable "session_secret" {
  description = "HS256 secret (>=16 chars; 64 hex chars from chronograph-admin keygen recommended) for signing HttpOnly console session cookies."
  type        = string
  sensitive   = true
}

variable "worker_queue_name" {
  description = "Queue name polled by ECS worker services."
  type        = string
  default     = "default"
}

variable "worker_build_id" {
  description = "Build ID advertised by ECS worker services."
  type        = string
  default     = "v1"
}

variable "worker_live_client_id" {
  description = "Provisioned worker client ID for live ECS workers."
  type        = string
}

variable "worker_live_client_secret" {
  description = "Provisioned worker client secret for live ECS workers."
  type        = string
  sensitive   = true
}

variable "worker_shadow_client_id" {
  description = "Provisioned worker client ID for shadow ECS workers."
  type        = string
}

variable "worker_shadow_client_secret" {
  description = "Provisioned worker client secret for shadow ECS workers."
  type        = string
  sensitive   = true
}

variable "enable_demo_mode" {
  description = "Enable demo console presets and pre-filled demo login credentials."
  type        = bool
  default     = false
}

variable "enable_demo_chaos" {
  description = "Enable the scoped ECS Kill-Worker demo endpoint."
  type        = bool
  default     = false
}

variable "deploy_services" {
  description = "Whether to deploy ECS application services (set false during initial DB/Cognito seeding pass)."
  type        = bool
  default     = true
}

variable "rds_host_override" {
  description = "Optional container-reachable RDS host IP override for local Floci Docker bridge networking."
  type        = string
  default     = ""
}

variable "redis_host_override" {
  description = "Optional container-reachable Redis host IP override for local Floci Docker bridge networking."
  type        = string
  default     = ""
}
