// High-detail multi-color SVG icon atlases (mask: false) for LEO spacecraft
// and altitude-coded worldwide ADS-B aircraft.

const SPACE_ATLAS_SVG = encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="128" viewBox="0 0 512 128">
  <!-- Slot 0 (x=0): Space Station (ISS / Tiangong) -->
  <g transform="translate(0,0)">
    <circle cx="64" cy="64" r="56" fill="none" stroke="#22d3ee" stroke-opacity="0.24" stroke-width="2" stroke-dasharray="6 5"/>
    <!-- Quad Left Solar Wings -->
    <g fill="#0284c7" stroke="#bae6fd" stroke-width="1.5">
      <rect x="10" y="16" width="16" height="40" rx="2"/>
      <rect x="29" y="16" width="16" height="40" rx="2"/>
      <rect x="10" y="72" width="16" height="40" rx="2"/>
      <rect x="29" y="72" width="16" height="40" rx="2"/>
    </g>
    <!-- Quad Right Solar Wings -->
    <g fill="#0284c7" stroke="#bae6fd" stroke-width="1.5">
      <rect x="83" y="16" width="16" height="40" rx="2"/>
      <rect x="102" y="16" width="16" height="40" rx="2"/>
      <rect x="83" y="72" width="16" height="40" rx="2"/>
      <rect x="102" y="72" width="16" height="40" rx="2"/>
    </g>
    <!-- Solar Grid Ribs -->
    <g stroke="#38bdf8" stroke-opacity="0.6" stroke-width="1">
      <line x1="18" y1="18" x2="18" y2="54"/><line x1="37" y1="18" x2="37" y2="54"/>
      <line x1="18" y1="74" x2="18" y2="110"/><line x1="37" y1="74" x2="37" y2="110"/>
      <line x1="91" y1="18" x2="91" y2="54"/><line x1="110" y1="18" x2="110" y2="54"/>
      <line x1="91" y1="74" x2="91" y2="110"/><line x1="110" y1="74" x2="110" y2="110"/>
    </g>
    <!-- Main Integrated Truss Beam -->
    <rect x="8" y="61" width="112" height="6" rx="2" fill="#94a3b8" stroke="#0f172a" stroke-width="1.5"/>
    <!-- Radiator Panels -->
    <rect x="52" y="24" width="6" height="22" rx="1.5" fill="#e2e8f0" stroke="#334155" stroke-width="1"/>
    <rect x="70" y="24" width="6" height="22" rx="1.5" fill="#e2e8f0" stroke="#334155" stroke-width="1"/>
    <!-- Pressurized Habitat Spine -->
    <rect x="56" y="40" width="16" height="48" rx="6" fill="#f8fafc" stroke="#0f172a" stroke-width="2"/>
    <rect x="50" y="57" width="28" height="14" rx="4" fill="#e0f2fe" stroke="#0284c7" stroke-width="1.6"/>
    <!-- Gold Docking Ring & Cupola Glow -->
    <circle cx="64" cy="64" r="5" fill="#fbbf24" stroke="#78350f" stroke-width="1.5"/>
    <circle cx="64" cy="88" r="3" fill="#22d3ee"/>
  </g>

  <!-- Slot 1 (x=128): Flagship Satellite (Hubble / Sentinel / NOAA) -->
  <g transform="translate(128,0)">
    <circle cx="64" cy="64" r="46" fill="none" stroke="#38bdf8" stroke-opacity="0.28" stroke-width="2"/>
    <!-- Twin Sapphire Solar Array Wings -->
    <g fill="#0369a1" stroke="#bae6fd" stroke-width="1.6">
      <rect x="8" y="50" width="38" height="28" rx="3"/>
      <rect x="82" y="50" width="38" height="28" rx="3"/>
    </g>
    <g stroke="#7dd3fc" stroke-opacity="0.65" stroke-width="1">
      <line x1="21" y1="51" x2="21" y2="77"/><line x1="34" y1="51" x2="34" y2="77"/>
      <line x1="94" y1="51" x2="94" y2="77"/><line x1="107" y1="51" x2="107" y2="77"/>
      <line x1="10" y1="64" x2="45" y2="64"/><line x1="83" y1="64" x2="118" y2="64"/>
    </g>
    <!-- Support Struts -->
    <line x1="46" y1="64" x2="52" y2="64" stroke="#e2e8f0" stroke-width="3"/>
    <line x1="76" y1="64" x2="82" y2="64" stroke="#e2e8f0" stroke-width="3"/>
    <!-- Optical Barrel & Gold-Foil Bus -->
    <rect x="52" y="34" width="24" height="54" rx="5" fill="#f8fafc" stroke="#0f172a" stroke-width="2"/>
    <rect x="54" y="48" width="20" height="24" rx="3" fill="#f59e0b" stroke="#78350f" stroke-width="1.5"/>
    <!-- High-Gain Dish & Optical Aperture -->
    <ellipse cx="64" cy="31" rx="11" ry="5" fill="#bae6fd" stroke="#0284c7" stroke-width="1.5"/>
    <path d="M52 92 Q64 104 76 92" fill="none" stroke="#e2e8f0" stroke-width="3" stroke-linecap="round"/>
    <line x1="64" y1="88" x2="64" y2="99" stroke="#38bdf8" stroke-width="2"/>
  </g>

  <!-- Slot 2 (x=256): LEO Constellation Craft (Upward oriented along heading) -->
  <g transform="translate(256,0)">
    <!-- Swept Single Solar Wing -->
    <rect x="26" y="48" width="76" height="26" rx="4" fill="#0284c7" stroke="#bae6fd" stroke-width="2"/>
    <g stroke="#7dd3fc" stroke-opacity="0.7" stroke-width="1.2">
      <line x1="45" y1="49" x2="45" y2="73"/>
      <line x1="64" y1="49" x2="64" y2="73"/>
      <line x1="83" y1="49" x2="83" y2="73"/>
    </g>
    <!-- Flat Bus Chassis -->
    <polygon points="64,22 76,56 72,88 56,88 52,56" fill="#f8fafc" stroke="#0f172a" stroke-width="2.5"/>
    <circle cx="64" cy="38" r="5" fill="#22d3ee"/>
    <circle cx="64" cy="76" r="4" fill="#38bdf8"/>
  </g>

  <!-- Slot 3 (x=384): Tracked Orbital Debris + Conjunction Diamond -->
  <g transform="translate(384,0)">
    <!-- Warning Reticle Diamond -->
    <polygon points="64,14 114,64 64,114 14,64" fill="#4c0519" fill-opacity="0.35" stroke="#fb7185" stroke-width="3" stroke-dasharray="10 6"/>
    <!-- Jagged Metallic Fragment -->
    <polygon points="44,44 74,34 88,58 76,84 48,88 38,66" fill="#fda4af" stroke="#0f172a" stroke-width="2.5"/>
    <polygon points="56,50 74,46 78,66 56,74" fill="#fbbf24"/>
    <circle cx="64" cy="64" r="4" fill="#ffffff"/>
  </g>
</svg>
`);

export const SPACE_ICON_ATLAS_URL = `data:image/svg+xml;utf8,${SPACE_ATLAS_SVG}`;

export const SPACE_ICON_MAPPING = {
  station: { x: 0, y: 0, width: 128, height: 128, mask: false },
  satellite: { x: 128, y: 0, width: 128, height: 128, mask: false },
  constellation: { x: 256, y: 0, width: 128, height: 128, mask: false },
  debris: { x: 384, y: 0, width: 128, height: 128, mask: false },
};

// Outlined multi-color commercial jet atlas keyed by flight altitude band:
// high (>= FL350), mid (FL200-FL350), low (< FL200).
const GLOBAL_PLANE_SVG = encodeURIComponent(`
<svg xmlns="http://www.w3.org/2000/svg" width="192" height="64" viewBox="0 0 192 64">
  <!-- High Altitude >= FL350: Cyan-White -->
  <g transform="translate(0,0)">
    <path d="M32 4 L37 22 L59 35 L59 41 L37 33 L36 49 L45 55 L45 60 L32 56 L19 60 L19 55 L28 49 L27 33 L5 41 L5 35 L27 22 Z"
      fill="#bae6fd" stroke="#040a18" stroke-width="2.8" stroke-linejoin="round"/>
    <path d="M32 7 L34.5 23 L34 48 L32 53 L30 48 L29.5 23 Z" fill="#f8fafc"/>
    <circle cx="32" cy="14" r="1.8" fill="#0284c7"/>
  </g>
  <!-- Mid Altitude FL200-350: Emerald -->
  <g transform="translate(64,0)">
    <path d="M32 4 L37 22 L59 35 L59 41 L37 33 L36 49 L45 55 L45 60 L32 56 L19 60 L19 55 L28 49 L27 33 L5 41 L5 35 L27 22 Z"
      fill="#6ee7b7" stroke="#040a18" stroke-width="2.8" stroke-linejoin="round"/>
    <path d="M32 7 L34.5 23 L34 48 L32 53 L30 48 L29.5 23 Z" fill="#ecfdf5"/>
    <circle cx="32" cy="14" r="1.8" fill="#059669"/>
  </g>
  <!-- Low Altitude < FL200: Amber Gold -->
  <g transform="translate(128,0)">
    <path d="M32 4 L37 22 L59 35 L59 41 L37 33 L36 49 L45 55 L45 60 L32 56 L19 60 L19 55 L28 49 L27 33 L5 41 L5 35 L27 22 Z"
      fill="#fde68a" stroke="#040a18" stroke-width="2.8" stroke-linejoin="round"/>
    <path d="M32 7 L34.5 23 L34 48 L32 53 L30 48 L29.5 23 Z" fill="#fffbeb"/>
    <circle cx="32" cy="14" r="1.8" fill="#d97706"/>
  </g>
</svg>
`);

export const GLOBAL_PLANE_ATLAS_URL = `data:image/svg+xml;utf8,${GLOBAL_PLANE_SVG}`;

export const GLOBAL_PLANE_MAPPING = {
  high: { x: 0, y: 0, width: 64, height: 64, mask: false },
  mid: { x: 64, y: 0, width: 64, height: 64, mask: false },
  low: { x: 128, y: 0, width: 64, height: 64, mask: false },
};
