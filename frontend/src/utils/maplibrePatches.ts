import maplibregl from "maplibre-gl";

interface AbortableTile {
  abortController?: AbortController;
}

interface PatchableRasterSource {
  abortTile: (tile: AbortableTile) => Promise<void>;
  __daosAbortRacePatched?: boolean;
}

/**
 * Work around a maplibre-gl 5.x race (maplibre/maplibre-gl-js#8004, fixed in 6.1.0/6.4.0).
 *
 * RasterTileSource.loadTile sets tile.abortController, then awaits transformRequest
 * before handing the controller to the shared image queue. If the tile is aborted
 * during that await, abortTile deletes the controller, the queue receives undefined
 * and throws "Cannot read properties of undefined (reading 'signal')", which also
 * stops it starting the other requests queued in that pass. Fast camera flights
 * (globe, side-on) abort tiles often enough to hit this.
 *
 * Aborting without deleting lets the queue see an aborted signal and skip the
 * request, as 6.x does. loadTile installs a fresh controller on every load and clears
 * it itself, so nothing depends on abortTile's delete. RasterDEMTileSource inherits
 * abortTile, so this covers terrain tiles too. No-op on other major versions.
 */
export function patchRasterTileAbortRace(): void {
  if (!maplibregl.getVersion().startsWith("5.")) return;
  const proto = maplibregl.RasterTileSource.prototype as unknown as PatchableRasterSource;
  if (proto.__daosAbortRacePatched) return;
  proto.abortTile = async function abortTile(tile: AbortableTile): Promise<void> {
    tile.abortController?.abort();
  };
  proto.__daosAbortRacePatched = true;
}
