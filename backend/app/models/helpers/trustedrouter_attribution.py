"""TrustedRouter application attribution settings."""

TRUSTEDROUTER_APP_URL = "https://github.com/syrizelink/OpenFic"
TRUSTEDROUTER_APP_TITLE = "OpenFic"


def get_trustedrouter_attribution_headers() -> dict[str, str]:
    """Return headers used to attribute requests to OpenFic in TrustedRouter."""
    return {
        "HTTP-Referer": TRUSTEDROUTER_APP_URL,
        "X-Title": TRUSTEDROUTER_APP_TITLE,
    }
