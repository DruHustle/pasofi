# shellcheck shell=bash disable=SC2034
# Read by both scripts. The names are those of vercel-config.mjs and a test keeps them equal.
# Never a wildcard, and never auth.onesa.eu or cdn.auth0.com: those keep their own certificates.
app_names=(pasofi.mobile.onesa.eu)
others_names=(
  onesa.eu www.onesa.eu portal.onesa.eu account.onesa.eu docs.onesa.eu mobile.onesa.eu
  farmer.onesa.eu factory.onesa.eu drone.onesa.eu robot.onesa.eu logistics.onesa.eu platform.onesa.eu
  security.onesa.eu mobile-api.onesa.eu farmer-api.onesa.eu factory-api.onesa.eu drone-api.onesa.eu
  robot-api.onesa.eu logistics-api.onesa.eu platform-api.onesa.eu portal-api.onesa.eu security-api.onesa.eu
)
root=/home/ubuntu/pamofi/production
secrets=$root/secrets/onesa-sites

# The names of one group, in "names".
choose() {
  case "$1" in app) names=("${app_names[@]}");; others) names=("${others_names[@]}");; *) return 1;; esac
}
