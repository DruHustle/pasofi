# Pasofi site locations

Owner-provided details, recorded 3 November 2026; status updated 20 December 2026:

| Site | Display name | Address or location | Sales location ID | Status |
| --- | --- | --- | --- | --- |
| 1 | Kuwadzana | 3964, Kuwadzana 5 | `88fa7a77-c845-4f37-9f5f-35b81d7fb5a4` | Enabled. Router K0 (hEX) sells on the guest VLAN HotSpot with RADIUS (site-01) and router control; cash and card checkout are live (status 12 December 2026). |
| 2 | Lawfield Farm | Lawfield Farm; street address not supplied | `ed57e3cd-01af-4715-88c3-3a0dc2c45f13` | Enabled since 11 December 2026 (sales location) and 12 December 2026 (site-02 NAS and Goromonzi customer network). Router G0 (hAP lite, RouterOS 7.25.1) passed its bench test but is not yet installed on site and has no router-control entry; see `infra/production/ROUTER_CONTROL.md`. |

The owner intends to use Starlink at both sites and RouterOS 7.25.1 on the
second router. Confirm the second device's model, installed version and actual
uplink before applying its prepared router script.

The current sales location schema stores a display name, not a separate
address. The site 1 address above is an operations record; it is not yet
stored or displayed as a structured address by the application. Historical
sales keep their original recorded site name.
