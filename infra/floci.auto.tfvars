# Local Floci AWS emulator overrides (all non-AWS/demo overrides stay strictly in this file).
# Dynamic runtime values (floci_internal_endpoint, control_plane_internal_url,
# jaeger_otlp_internal_endpoint, and db_*_password) are passed by bootstrap-floci.sh via
# TF_VAR_* / -var so custom environment overrides are never clobbered by auto.tfvars precedence.
use_floci                   = true
floci_endpoint              = "http://localhost:4566"
floci_external_endpoint     = "http://localhost:4566"
aws_region                  = "us-east-1"
aws_access_key              = "test"
aws_secret_key              = "test"
public_origin               = "http://localhost:8080"
webauthn_rp_id              = "localhost"
jaeger_ui_url               = "http://localhost:16686"
session_secret              = "chronograph-floci-demo-session-secret-0123456789"
worker_queue_name           = "payments"
worker_build_id             = "demo-v1"
worker_live_client_id       = "demo-worker-live"
worker_live_client_secret   = "demo-worker-live-secret"
worker_shadow_client_id     = "demo-worker-shadow"
worker_shadow_client_secret = "demo-worker-shadow-secret"
enable_demo_mode            = true
enable_demo_chaos           = true
