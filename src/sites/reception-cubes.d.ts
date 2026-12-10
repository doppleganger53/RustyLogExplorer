import type { CustomLayerInterface, Map as MapLibreMap, Point } from "maplibre-gl";
import type { Cube, Grid, LngLat } from "./data";

export interface CubeFrame {
  origin: LngLat;
  cellSize: Grid;
  ground: boolean;
  zScale: 1 | 5;
  pin?: { x: number; y: number; z?: number } | null;
  layers: { cubes: Cube[]; opacity: number }[];
  color: (value: number) => string;
  colorKey: string;
  offline?: boolean;
  sourceLabel?: string;
  describe?: (cube: Cube) => string;
  onPick?: (cube: Cube) => void;
  onError?: (message: string) => void;
}

export class ReceptionCubeLayer {
  constructor(map: MapLibreMap, maplibre: Pick<typeof import("maplibre-gl"), "MercatorCoordinate">);
  readonly id: string;
  readonly type: "custom";
  readonly renderingMode: "3d";
  render: CustomLayerInterface["render"];
  onAdd: NonNullable<CustomLayerInterface["onAdd"]>;
  onRemove: NonNullable<CustomLayerInterface["onRemove"]>;
  clear(): void;
  setFrame(frame: CubeFrame): void;
  pick(point: Point): Cube | null;
  cellPoint(x: number, y: number, z: number): { x: number; y: number } | null;
  getState(): { ready: boolean; cubeCount: number; highest: number; error: string | null };
}
