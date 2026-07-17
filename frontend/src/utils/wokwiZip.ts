/**
 * Wokwi zip import/export
 *
 * Converts between Wokwi's diagram.json format and Velxio's internal
 * component/wire format, bundling everything into a .zip file.
 *
 * Wokwi zip structure:
 *   diagram.json     — parts + connections
 *   sketch.ino       — main sketch (or projectname.ino)
 *   *.h / *.cpp      — additional files
 *   libraries.txt    — optional library list
 *   wokwi-project.txt — optional metadata
 */

import JSZip from 'jszip';
import type { Wire } from '../types/wire';
import type { BoardKind } from '../types/board';

// ── Type definitions ──────────────────────────────────────────────────────────

interface WokwiPart {
  type: string;
  id: string;
  top: number;
  left: number;
  rotate?: number;
  attrs: Record<string, unknown>;
}

interface WokwiDiagram {
  version: number;
  author: string;
  editor: string;
  parts: WokwiPart[];
  connections: [string, string, string, string[]][];
}

export interface VelxioComponent {
  id: string;
  metadataId: string;
  x: number;
  y: number;
  properties: Record<string, unknown>;
}

export interface ImportResult {
  boardType: BoardKind;
  boardPosition: { x: number; y: number };
  components: VelxioComponent[];
  wires: Wire[];
  files: Array<{ name: string; content: string }>;
  /** Library names parsed from libraries.txt. Includes both standard Arduino Library Manager names and Wokwi-hosted entries in the form "LibName@wokwi:hash". */
  libraries: string[];
}

// ── Board mappings ────────────────────────────────────────────────────────────

// Wokwi board type → Velxio boardType
//
// This only lists boards that have an actual upstream Wokwi part: Uno,
// Nano, Mega, and the RP2040-based Pico (all in the open-source
// `@wokwi/elements` package), the generic ESP32 DevKit V1 (also in
// `@wokwi/elements`, as 'wokwi-esp32-devkit-v1'), and the ESP32-S3 DevKit
// C-1 (a proprietary part in Wokwi's closed-source product, not in the npm
// package, but confirmed to use the type string 'board-esp32-s3-devkitc-1'
// in real wokwi.com diagram.json exports). Exporting one of these produces
// a file that also opens correctly on wokwi.com.
//
// Every other Velxio board (ESP32-C3, the XIAO variants, ATtiny, Pi 3/4/5,
// STM32 variants, etc.) has no upstream Wokwi part at all, so there's no
// way to represent it that's compatible with real Wokwi. Since Velxio only
// needs this format to round-trip through itself, exportToWokwiZip() below
// falls back to a synthesized `velxio-<boardType>` part type for anything
// not in this table, and importFromWokwiZip() recognizes that prefix
// symmetrically. Such a file just won't open correctly on wokwi.com itself
// (an unrecognized custom element, rather than silently rendering as the
// wrong board) -- but every board Velxio itself supports round-trips.
//
// Previously, exportToWokwiZip() instead silently substituted
// 'wokwi-arduino-uno' / 'uno' for any boardType missing from
// BOARD_TO_WOKWI_TYPE/BOARD_TO_WOKWI_ID. That meant swapping a project's
// board to (say) an ESP32-S3 and exporting produced a diagram.json whose
// `parts` array still described an Arduino Uno, while `connections`
// (which resolve the board's id from the raw wire componentId) correctly
// referenced "esp32-s3:...". Two halves of the same file disagreeing
// about what board it was.
const WOKWI_TYPE_TO_BOARD: Record<string, BoardKind> = {
  'wokwi-arduino-uno': 'arduino-uno',
  'wokwi-arduino-nano': 'arduino-nano',
  'wokwi-arduino-mega': 'arduino-mega',
  'wokwi-raspberry-pi-pico': 'raspberry-pi-pico',
  'wokwi-esp32-devkit-v1': 'esp32',
  'board-esp32-s3-devkitc-1': 'esp32-s3',
};

// Velxio boardType → Wokwi type (only for boards with a real upstream part)
const BOARD_TO_WOKWI_TYPE: Record<string, string> = {
  'arduino-uno': 'wokwi-arduino-uno',
  'arduino-nano': 'wokwi-arduino-nano',
  'arduino-mega': 'wokwi-arduino-mega',
  'raspberry-pi-pico': 'wokwi-raspberry-pi-pico',
  esp32: 'wokwi-esp32-devkit-v1',
  'esp32-s3': 'board-esp32-s3-devkitc-1',
};

// Velxio boardType → default Wokwi part id (only for boards with a real
// upstream part). Anything else uses the boardType string itself as the
// id -- see boardComponentId() below.
const BOARD_TO_WOKWI_ID: Record<string, string> = {
  'arduino-uno': 'uno',
  'arduino-nano': 'nano',
  'arduino-mega': 'mega',
  'raspberry-pi-pico': 'pico',
  esp32: 'esp32',
  'esp32-s3': 'esp32-s3',
};

// The Velxio-only synthesized part type prefix used for boards with no
// upstream Wokwi part (see the block comment above).
const VELXIO_TYPE_PREFIX = 'velxio-';

// Boards where the on-canvas wire componentId for "the board" doesn't
// match its boardType string 1:1. Only raspberry-pi-pico is known to
// differ today (it used to render as a wokwi-nano-rp2040-connect element
// and wires still reference that historical id -- see BoardOnCanvas.tsx).
// Every other board's wire componentId equals its boardType verbatim.
const LEGACY_BOARD_COMPONENT_ID: Record<string, string> = {
  'raspberry-pi-pico': 'nano-rp2040',
};

/** The wire componentId used on-canvas to refer to "the board" itself. */
function boardComponentId(boardType: string): string {
  return LEGACY_BOARD_COMPONENT_ID[boardType] ?? boardType;
}

/** Resolves a Wokwi part `type` string to a Velxio BoardKind, whether it's
 * a real upstream Wokwi part (WOKWI_TYPE_TO_BOARD) or one of Velxio's own
 * synthesized `velxio-<boardType>` types. Returns null if `type` doesn't
 * represent a board at all (i.e. it's a regular component). */
function wokwiTypeToBoardKind(type: string): BoardKind | null {
  if (WOKWI_TYPE_TO_BOARD[type]) return WOKWI_TYPE_TO_BOARD[type];
  if (type.startsWith(VELXIO_TYPE_PREFIX)) {
    return type.slice(VELXIO_TYPE_PREFIX.length) as BoardKind;
  }
  return null;
}

// ── Pin name aliases ─────────────────────────────────────────────────────────

// Maps Wokwi connection "signal" pin names to wokwi-element physical pin names.
// Wokwi boards (e.g. board-ssd1306) use different naming than the bare elements.
const COMPONENT_PIN_ALIASES: Record<string, Record<string, string>> = {
  ssd1306: {
    SDA: 'DATA',
    SCL: 'CLK',
    VCC: 'VIN',
  },
};

function normalizePinName(metadataId: string, pinName: string): string {
  return COMPONENT_PIN_ALIASES[metadataId]?.[pinName] ?? pinName;
}

// ── Color helpers ─────────────────────────────────────────────────────────────

const COLOR_NAME_TO_HEX: Record<string, string> = {
  red: '#ff0000',
  black: '#000000',
  green: '#00c800',
  blue: '#0000ff',
  yellow: '#ffff00',
  orange: '#ff8800',
  white: '#ffffff',
  gray: '#808080',
  grey: '#808080',
  purple: '#800080',
  pink: '#ff69b4',
  cyan: '#00ffff',
  gold: '#ffd700',
  brown: '#8b4513',
  magenta: '#ff00ff',
  lime: '#00ff00',
  violet: '#ee82ee',
  maroon: '#800000',
  navy: '#000080',
  teal: '#008080',
};

const HEX_TO_COLOR_NAME: Record<string, string> = {
  '#ff0000': 'red',
  '#000000': 'black',
  '#00ff00': 'green',
  '#00c800': 'green',
  '#0000ff': 'blue',
  '#ffff00': 'yellow',
  '#ff8800': 'orange',
  '#ffffff': 'white',
  '#808080': 'gray',
  '#800080': 'purple',
  '#00ffff': 'cyan',
  '#ffd700': 'gold',
};

function colorToHex(color: string): string {
  if (!color) return '#888888';
  if (color.startsWith('#')) return color.toLowerCase();
  return COLOR_NAME_TO_HEX[color.toLowerCase()] ?? '#888888';
}

function hexToColorName(hex: string): string {
  return HEX_TO_COLOR_NAME[hex.toLowerCase()] ?? hex;
}

// ── Type conversion ───────────────────────────────────────────────────────────

function wokwiTypeToMetadataId(type: string): string {
  if (type.startsWith('wokwi-')) return type.slice(6);
  if (type.startsWith('board-')) return type.slice(6);
  return type;
}

function metadataIdToWokwiType(metadataId: string): string {
  return `wokwi-${metadataId}`;
}

// ── Library list parser ───────────────────────────────────────────────────────

/**
 * Parse the contents of a Wokwi libraries.txt file.
 * - Strips blank lines and # comments
 * - Includes Wokwi-hosted entries in the form  name@wokwi:hash
 *   so the backend can download and install them from wokwi.com
 */
export function parseLibrariesTxt(content: string): string[] {
  const libs: string[] = [];
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    libs.push(line);
  }
  return libs;
}

// ── Export ────────────────────────────────────────────────────────────────────

export async function exportToWokwiZip(
  files: Array<{ name: string; content: string }>,
  components: VelxioComponent[],
  wires: Wire[],
  boardType: string,
  projectName: string,
  boardPosition: { x: number; y: number } = { x: 50, y: 50 },
): Promise<void> {
  const zip = new JSZip();

  // Boards with a real upstream Wokwi part get their proper type/id (and
  // the resulting file opens correctly on wokwi.com too); everything else
  // gets a synthesized `velxio-<boardType>` type that only Velxio itself
  // understands (see the block comment above WOKWI_TYPE_TO_BOARD).
  const boardWokwiType = BOARD_TO_WOKWI_TYPE[boardType] ?? `${VELXIO_TYPE_PREFIX}${boardType}`;
  const boardId = BOARD_TO_WOKWI_ID[boardType] ?? boardType;

  // Build parts — board first, then user components
  // Subtract boardPosition so coords are relative to the board
  const parts: WokwiPart[] = [
    { type: boardWokwiType, id: boardId, top: 0, left: 0, attrs: {} },
    ...components.map((c) => ({
      type: metadataIdToWokwiType(c.metadataId),
      id: c.id,
      top: Math.round(c.y - boardPosition.y),
      left: Math.round(c.x - boardPosition.x),
      attrs: c.properties as Record<string, unknown>,
    })),
  ];

  // Build connections
  const boardCompId = boardComponentId(boardType);
  const connections: [string, string, string, string[]][] = wires.map((w) => {
    // A wire endpoint refers to "the board" itself when its componentId
    // matches the board's on-canvas id (boardCompId) -- see
    // boardComponentId() above for the one legacy exception
    // (raspberry-pi-pico). Previously this was a hardcoded list of board
    // componentIds that had fallen out of sync in two different ways:
    // 'arduino-mega' was missing entirely (Mega wires kept the raw
    // 'arduino-mega' componentId instead of being remapped to the
    // exported part id 'mega'), and every other current/future board
    // needed a manual entry added here to round-trip correctly at all.
    const isBoardStart = w.start.componentId === boardCompId;
    const isBoardEnd = w.end.componentId === boardCompId;
    const startId = isBoardStart ? boardId : w.start.componentId;
    const endId = isBoardEnd ? boardId : w.end.componentId;
    return [
      `${startId}:${w.start.pinName}`,
      `${endId}:${w.end.pinName}`,
      hexToColorName(w.color ?? '#888888'),
      [],
    ];
  });

  const diagram: WokwiDiagram = {
    version: 1,
    author: 'Velxio',
    editor: 'wokwi',
    parts,
    connections,
  };

  zip.file('diagram.json', JSON.stringify(diagram, null, 2));
  zip.file(
    'wokwi-project.txt',
    `Exported from Velxio\n\nSimulate this project on https://velxio.dev\n`,
  );

  for (const f of files) {
    zip.file(f.name, f.content);
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${(projectName || 'velxio-project').replace(/[^a-z0-9_-]/gi, '-')}.zip`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ── Import ────────────────────────────────────────────────────────────────────

export async function importFromWokwiZip(file: File): Promise<ImportResult> {
  const zip = await JSZip.loadAsync(file);

  // diagram.json is required
  const diagramEntry = zip.file('diagram.json');
  if (!diagramEntry) throw new Error('No diagram.json found in the zip file.');

  const diagramText = await diagramEntry.async('string');
  const diagram: WokwiDiagram = JSON.parse(diagramText);

  // Detect board -- recognizes both real upstream Wokwi part types
  // (WOKWI_TYPE_TO_BOARD) and Velxio's own synthesized `velxio-<boardType>`
  // types for boards with no upstream Wokwi part (see the block comment
  // above WOKWI_TYPE_TO_BOARD in the board-mappings section).
  const boardPart = diagram.parts.find((p) => wokwiTypeToBoardKind(p.type) !== null);
  const boardType: BoardKind = boardPart ? wokwiTypeToBoardKind(boardPart.type)! : 'arduino-uno';
  const boardId = boardPart?.id ?? 'uno';

  // Velxio internal component ID for the board element (must match the
  // on-canvas wire componentId) -- same helper exportToWokwiZip() uses,
  // so any board it can export, this can import back symmetrically.
  const velxioBoardId = boardComponentId(boardType);

  // Board position from diagram. Apply a minimum offset so the board is never
  // crammed against the canvas top-left corner (Wokwi diagrams often use 0,0).
  const MIN_OFFSET = 50;
  const rawBoardX = boardPart?.left ?? MIN_OFFSET;
  const rawBoardY = boardPart?.top ?? MIN_OFFSET;
  const offsetX = rawBoardX < MIN_OFFSET ? MIN_OFFSET - rawBoardX : 0;
  const offsetY = rawBoardY < MIN_OFFSET ? MIN_OFFSET - rawBoardY : 0;
  const boardPosition = {
    x: rawBoardX + offsetX,
    y: rawBoardY + offsetY,
  };

  // Convert non-board parts to Velxio components.
  // Apply the same offset so components keep their relative position to the board.
  const components: VelxioComponent[] = diagram.parts
    .filter((p) => wokwiTypeToBoardKind(p.type) === null)
    .map((p) => ({
      id: p.id,
      metadataId: wokwiTypeToMetadataId(p.type),
      x: p.left + offsetX,
      y: p.top + offsetY,
      properties: { ...p.attrs },
    }));

  // Convert connections to Velxio wires
  const wires: Wire[] = diagram.connections.map((conn, i) => {
    const [startStr, endStr, color] = conn;
    const colonA = startStr.indexOf(':');
    const colonB = endStr.indexOf(':');
    const startCompRaw = colonA >= 0 ? startStr.slice(0, colonA) : startStr;
    const startPin = colonA >= 0 ? startStr.slice(colonA + 1) : '';
    const endCompRaw = colonB >= 0 ? endStr.slice(0, colonB) : endStr;
    const endPin = colonB >= 0 ? endStr.slice(colonB + 1) : '';

    // Remap board part id → Velxio internal board id
    const startId = startCompRaw === boardId ? velxioBoardId : startCompRaw;
    const endId = endCompRaw === boardId ? velxioBoardId : endCompRaw;

    // Normalize pin names: Wokwi uses signal names (SDA, SCL, VCC) while
    // wokwi-elements use physical/board pin names (DATA, CLK, VIN).
    const startMetadataId = components.find((c) => c.id === startId)?.metadataId ?? '';
    const endMetadataId = components.find((c) => c.id === endId)?.metadataId ?? '';
    const normalizedStartPin = normalizePinName(startMetadataId, startPin);
    const normalizedEndPin = normalizePinName(endMetadataId, endPin);

    return {
      id: `wire-${i}-${Date.now()}`,
      start: { componentId: startId, pinName: normalizedStartPin, x: 0, y: 0 },
      end: { componentId: endId, pinName: normalizedEndPin, x: 0, y: 0 },
      waypoints: [],
      color: colorToHex(color),
    };
  });

  // Read code files (.ino, .h, .cpp, .c)
  const CODE_EXTS = new Set(['.ino', '.h', '.cpp', '.c']);
  const files: Array<{ name: string; content: string }> = [];

  for (const [filename, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const basename = filename.split('/').pop() ?? filename;
    const ext = '.' + basename.split('.').pop()!.toLowerCase();
    if (CODE_EXTS.has(ext)) {
      const content = await entry.async('string');
      files.push({ name: basename, content });
    }
  }

  // Sort: .ino first, then alphabetically
  files.sort((a, b) => {
    const aIno = a.name.endsWith('.ino');
    const bIno = b.name.endsWith('.ino');
    if (aIno && !bIno) return -1;
    if (!aIno && bIno) return 1;
    return a.name.localeCompare(b.name);
  });

  // Parse libraries.txt
  const libraries: string[] = [];
  const libEntry = zip.file('libraries.txt');
  if (libEntry) {
    libraries.push(...parseLibrariesTxt(await libEntry.async('string')));
  }

  return { boardType, boardPosition, components, wires, files, libraries };
}
