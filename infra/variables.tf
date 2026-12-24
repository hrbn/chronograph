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
  default     = "http://localhost:4566"
}

variable "floci_internal_endpoint" {
  description = "Container-reachable Floci emulator endpoint URL (e.g. http://172.17.0.2:4566)."
  type        = string
  default     = "http://host.docker.internal:4566"
}

variable "control_plane_internal_url" {
  description = "Container-reachable Control Plane HTTP URL for ECS worker services."
  type        = string
  default     = "http://host.docker.internal:8080"
}

variable "jaeger_otlp_internal_endpoint" {
  description = "Container-reachable OTLP gRPC endpoint for Jaeger all-in-one."
  type        = string
  default     = "http://host.docker.internal:4317"
}

variable "db_master_password" {
  description = "Master password for the PostgreSQL 17 RDS instance."
  type        = string
  default     = "chronograph_master_pass"
  sensitive   = true
}

variable "db_api_password" {
  description = "Password for the least-privilege chronograph_api PostgreSQL role."
  type        = string
  default     = "chronograph_api_pass"
  sensitive   = true
}

variable "db_system_password" {
  description = "Password for the BYPASSRLS chronograph_system PostgreSQL role."
  type        = string
  default     = "chronograph_system_pass"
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
  description = "PKCS8 PEM-encoded Ed25519 private key for signing worker JWTs."
  type        = string
  default     = ""
  sensitive   = true
}

variable "session_secret" {
  description = "HS256 secret for signing HttpOnly console session cookies."
  type        = string
  default     = "chronograph-floci-demo-session-secret-0123456789"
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
