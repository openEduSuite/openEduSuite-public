// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Eingebetteter Campus-Raumplan (iframe, Maßstab wie die 3D-Ansicht): der
 * INA-Gebäudeplan der Informatik (H04). Die URL kommt aus dem Runtime-Config
 * (`indoorMapUrl`, config.json des Portal-ConfigMaps) mit hartem Fallback —
 * operators können das Ziel ohne Image-Rebuild ändern.
 */
import { getConfig } from '../../config';

export const INDOOR_MAP_FALLBACK =
  'https://www.informatik.example.com/indoor/index.html?source=H04#17/50.809873/8.810725/51.4/56';

export default function IndoorMapFrame({ className = '' }: { className?: string }) {
  const src = getConfig().indoorMapUrl || INDOOR_MAP_FALLBACK;
  return (
    <section data-testid="indoor-map" className={className}>
      {/* Kein `loading="lazy"`: OpenIndoor/Maplibre initialisiert einmalig ohne
          Resize-Listener — ein verspätetes/ungüstiges Laden ergibt einen falsch
          dimensionierten Canvas (Karte „zusammengestaucht“), der erst ein Reload heilt. */}
      <iframe
        title="Raumplan Informatik (INA, H04)"
        data-testid="indoor-map-frame"
        src={src}
        referrerPolicy="no-referrer-when-downgrade"
        allow="geolocation"
        className="w-full h-[70vh] rounded-xl border border-gray-200 dark:border-gray-700 bg-white"
      />
    </section>
  );
}
