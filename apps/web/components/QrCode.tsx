import QRCode from "qrcode";

/**
 * A QR code drawn as one SVG path, so it needs no image request and no script of its own. Dark modules
 * use --qr-ink on --qr-bg (always dark on white, in both themes, so every scanner reads it).
 */
export function QrCode({ text, label, size = 168 }: { text: string; label: string; size?: number }) {
  const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
  const n = qr.modules.size;
  const quiet = 4;
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (qr.modules.get(y, x)) d += `M${x + quiet} ${y + quiet}h1v1h-1z`;
    }
  }
  const box = n + quiet * 2;
  return (
    <svg viewBox={`0 0 ${box} ${box}`} width={size} height={size} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={box} height={box} fill="var(--qr-bg)" />
      <path d={d} fill="var(--qr-ink)" />
    </svg>
  );
}
