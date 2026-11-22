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
  description = "Floci emulator base endpoint URL (e.g. http://localhost:4566)."
  type        = string
  default     = null
}
