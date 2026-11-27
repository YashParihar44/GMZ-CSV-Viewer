import Papa from "papaparse";
import { boundsOf, horizontalBeamMesh, verticalColumnMesh, type DrawElement } from "@/lib/geometry";

export const RECOMMENDED_TYPE = "Predicted column";
export const RECOMMENDED_BEAM_TYPE = "Predicted beam";
export const RECOMMENDED_COLOR = "#e08a12";
export const RECOMMENDED_BEAM_COLOR = "#2f6f8f";
export const RECOMMENDED_OUTLINE = "#7c4a0b";

/** Recommendation plan coordinates are metres. The viewer draws Revit feet. */
const METRES_TO_FEET = 1 / 0.3048;
/** Display size only. The recommendation does not design the column section. */
const MARKER_METRES = 0.3;
/**
 * Several walls predict a column at the same corner. Predictions closer than
 * this in plan are drawn once, keeping the higher probability.
 * Matches prediction_column_separation_m in the training config.
 */
const COLUMN_SEPARATION_M = 0.8;

export type ColumnRecommendation = {
  projectId: string;
  wallId: string;
  wallLengthM: number;
  slot: string;
  elementKind: "column" | "beam";
  dirX: number;
  dirY: number;
  xM: number;
  yM: number;
  alongParam: number;
  lateralM: number;
  probability: number;
  reason: string;
  errorM: number | null;
};

export type RecommendationMode = "off" | "show" | "only";

export function parseColumnRecommendations(csvText: string): ColumnRecommendation[] {
  const text = csvText.replace(/^\uFEFF/, "");
  const result = Papa.parse<Record<string, string | undefined>>(text, {
    header: true,
    skipEmptyLines: "greedy",
    transformHeader: (header) => header.replace(/^\uFEFF/, "").trim(),
  });
  const rows: ColumnRecommendation[] = [];
  for (const raw of result.data) {
    const projectId = (raw.project_id ?? "").trim();
    const wallId = (raw.demolished_element_id ?? "").trim();
    const xM = finite(raw.x_m);
    const yM = finite(raw.y_m);
    if (!projectId || !wallId || xM == null || yM == null) continue;
    rows.push({
      projectId,
      wallId,
      wallLengthM: finite(raw.wall_length_m) ?? 0,
      slot: (raw.slot ?? "").trim() || "mid",
      elementKind: (raw.element_kind ?? "").trim() === "beam" || (raw.slot ?? "").trim() === "beam" ? "beam" : "column",
      dirX: finite(raw.dir_x) ?? 1,
      dirY: finite(raw.dir_y) ?? 0,
      xM,
      yM,
      alongParam: finite(raw.along_param) ?? 0,
      lateralM: finite(raw.lateral_m) ?? 0,
      probability: finite(raw.probability) ?? 0,
      reason: (raw.reason ?? "").trim(),
      errorM: finite(raw.error_m),
    });
  }
  return rows;
}

export function recommendationsFor(
  catalog: ColumnRecommendation[],
  documentName: string,
  filename: string,
): ColumnRecommendation[] {
  const ids = [...new Set(catalog.map((row) => row.projectId))];
  if (documentName && documentName !== "Several documents" && ids.includes(documentName)) {
    return separateClusteredColumns(catalog.filter((row) => row.projectId === documentName));
  }
  const haystack = `${filename} ${documentName}`;
  const hit = ids.sort((a, b) => b.length - a.length).find((id) => haystack.includes(id));
  if (!hit) return [];
  return separateClusteredColumns(catalog.filter((row) => row.projectId === hit));
}

export function buildRecommendedColumns(
  rows: ColumnRecommendation[],
  elements: DrawElement[],
): DrawElement[] {
  const seen = new Map<string, number>();
  const columns: DrawElement[] = [];
  const sizeFeet = MARKER_METRES * METRES_TO_FEET;

  for (const row of separateClusteredColumns(rows)) {
    const xFeet = row.xM * METRES_TO_FEET;
    const yFeet = row.yM * METRES_TO_FEET;
    const host = findHost(elements, row.wallId);
    const span = columnSpan(host, elements, xFeet, yFeet);
    const beam = row.elementKind === "beam";
    const positions = beam
      ? horizontalBeamMesh(
          ...beamCenterFeet(row, xFeet, yFeet),
          span.z0,
          span.z1,
          row.dirX,
          row.dirY,
          row.wallLengthM * METRES_TO_FEET,
          sizeFeet,
        )
      : verticalColumnMesh(xFeet, yFeet, span.z0, span.z1, sizeFeet);
    if (!positions) continue;

    const key = `${row.wallId}:${row.slot}`;
    const count = seen.get(key) ?? 0;
    seen.set(key, count + 1);
    const id = count === 0 ? `rec-${row.wallId}-${row.slot}` : `rec-${row.wallId}-${row.slot}-${count + 1}`;
    const height = span.z1 - span.z0;
    const slotLabel = slotName(row.slot);
    const bounds = boundsOf(positions);

    columns.push({
      id,
      elementType: beam ? RECOMMENDED_BEAM_TYPE : RECOMMENDED_TYPE,
      categoryId: "",
      family: "",
      typeName: `${slotLabel} · ${Math.round(row.probability * 100)}%`,
      mark: "",
      levelName: host?.levelName ?? "",
      phaseField: null,
      phaseValue: "",
      demolishedField: null,
      demolishedValue: "",
      structuralField: null,
      structuralValue: "",
      positions,
      color: beam ? RECOMMENDED_BEAM_COLOR : RECOMMENDED_COLOR,
      opacity: 1,
      metalness: 0.08,
      roughness: 0.42,
      measurements: [
        {
          label: "Height",
          kind: "length",
          value: height,
          source: span.placedOnWall ? "Demolished wall" : "Nearby storey height",
        },
        {
          label: "Marker width",
          kind: "length",
          value: sizeFeet,
          source: "300 mm display size. The prediction does not size the column.",
        },
      ],
      dimensions: [],
      properties: recommendationProperties(row, span.placedOnWall),
      ...bounds,
      recommendation: {
        projectId: row.projectId,
        wallId: row.wallId,
        slot: row.slot,
        probability: row.probability,
        alongParam: row.alongParam,
        lateralM: row.lateralM,
        wallLengthM: row.wallLengthM,
        reason: row.reason,
        errorM: row.errorM,
        placedOnWall: span.placedOnWall,
      },
    });
  }

  return columns;
}

export function reasonText(reason: string): string {
  if (reason === "removal_check") {
    return "Removal check. This member was deleted from a verified model, then predicted back";
  }
  if (reason === "held_out") {
    return "Held-out building. The network did not train on this project";
  }
  if (reason === "training" || reason === "training_set") {
    return "Training building. The network saw this project";
  }
  if (reason === "trained_members_removed") {
    return "This building was in training with its beams and columns. They are removed in this file, then predicted back";
  }
  if (reason === "new_file_without_members") {
    return "New building. This file has no beams or columns, and the network did not train on it";
  }
  if (reason === "no_proposed_wall_or_column_in_handling_range") {
    return "No proposed wall or column in handling range";
  }
  if (!reason) return "Predicted column";
  return reason.replaceAll("_", " ");
}

export function slotName(slot: string): string {
  if (slot === "start") return "Start";
  if (slot === "end") return "End";
  if (slot === "mid") return "Middle";
  if (slot === "beam") return "Beam";
  return slot;
}

/** The predicted point sits near one end of the beam. The bar runs the whole wall. */
function beamCenterFeet(row: ColumnRecommendation, xFeet: number, yFeet: number): [number, number] {
  const lengthFeet = row.wallLengthM * METRES_TO_FEET;
  const norm = Math.hypot(row.dirX, row.dirY) || 1;
  const shift = lengthFeet * (0.5 - row.alongParam);
  return [xFeet + (row.dirX / norm) * shift, yFeet + (row.dirY / norm) * shift];
}

function recommendationProperties(row: ColumnRecommendation, placedOnWall: boolean): DrawElement["properties"] {
  return [
    { key: "Project", value: row.projectId },
    { key: "Demolished wall", value: row.wallId },
    { key: "Slot", value: slotName(row.slot) },
    { key: "Probability", value: `${Math.round(row.probability * 100)}%` },
    { key: "Along wall", value: alongText(row.alongParam) },
    { key: "Lateral offset", value: `${row.lateralM.toFixed(3)} m` },
    { key: "Plan position", value: `${row.xM.toFixed(3)} m, ${row.yM.toFixed(3)} m` },
    {
      key: "Distance to verified member",
      value: row.errorM == null ? "This wall has no verified member in this slot" : `${row.errorM.toFixed(3)} m`,
    },
    { key: "Wall length", value: `${row.wallLengthM.toFixed(3)} m` },
    { key: "Reason", value: reasonText(row.reason) },
    {
      key: "Height source",
      value: placedOnWall
        ? "The column stands on the demolished wall, from its base to its top."
        : "The demolished wall is not drawn in this file, so the height follows a nearby element.",
    },
  ];
}

function alongText(param: number): string {
  const value = param.toFixed(2);
  if (param < 0) return `${value} (before the wall start)`;
  if (param > 1) return `${value} (past the wall end)`;
  return `${value} from the wall start toward the end`;
}

function separateClusteredColumns(rows: ColumnRecommendation[]): ColumnRecommendation[] {
  const kept = new Map<string, ColumnRecommendation[]>();
  const ranked = rows
    .filter((row) => row.elementKind === "column")
    .sort((left, right) => right.probability - left.probability);
  const survivors = new Set<ColumnRecommendation>();
  for (const row of ranked) {
    const placed = kept.get(row.projectId) ?? [];
    const crowded = placed.some(
      (other) => Math.hypot(other.xM - row.xM, other.yM - row.yM) < COLUMN_SEPARATION_M,
    );
    if (crowded) continue;
    placed.push(row);
    kept.set(row.projectId, placed);
    survivors.add(row);
  }
  return rows.filter((row) => row.elementKind !== "column" || survivors.has(row));
}

function findHost(elements: DrawElement[], wallId: string): DrawElement | null {
  return elements.find((element) => element.id === wallId || element.id.startsWith(`${wallId}#`)) ?? null;
}

function columnSpan(
  host: DrawElement | null,
  elements: DrawElement[],
  xFeet: number,
  yFeet: number,
): { z0: number; z1: number; placedOnWall: boolean } {
  if (host) {
    const height = host.max[1] - host.min[1];
    if (height >= 0.5) return { z0: host.min[1], z1: host.max[1], placedOnWall: true };
  }

  let best: DrawElement | null = null;
  let bestDistance = Infinity;
  for (const element of elements) {
    const height = element.max[1] - element.min[1];
    if (height < 1) continue;
    const distance = Math.hypot(element.center[0] - xFeet, element.center[2] - -yFeet);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = element;
    }
  }
  if (best && bestDistance < 40) {
    return { z0: best.min[1], z1: best.max[1], placedOnWall: false };
  }
  return { z0: 0, z1: 10, placedOnWall: false };
}

function finite(value: string | undefined): number | null {
  if (value == null || value.trim() === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
