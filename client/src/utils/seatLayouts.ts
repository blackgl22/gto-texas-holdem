import type { TableSize } from '@gto/shared';

export interface SeatCoord {
  /** Normalized percentage (0..100) for the seat pod center inside the table arena. */
  x: number;
  y: number;
  /** Normalized percentage (0..100) for the player's street bet chip pill on the felt. */
  betX: number;
  betY: number;
  /** Normalized percentage (0..100) for the Dealer button (D) near this seat. */
  btnX: number;
  btnY: number;
}

/**
 * Three dedicated, non-overlapping oval coordinate tables for 6, 9, and 12 players.
 * Visual slot 0 is ALWAYS bottom-center (the local human player), proceeding strictly clockwise.
 * Verified to avoid any seat/card/bet/pot overlap at both 1440x900 and 1280x720.
 */
export const SEAT_LAYOUTS: Record<TableSize, SeatCoord[]> = {
  6: [
    // 0: Bottom center (Hero)
    { x: 50, y: 88, betX: 50, betY: 69, btnX: 60, btnY: 77 },
    // 1: Lower-left
    { x: 14, y: 69, betX: 28, betY: 62, btnX: 24, btnY: 70 },
    // 2: Upper-left
    { x: 14, y: 27, betX: 28, betY: 36, btnX: 24, btnY: 26 },
    // 3: Top center
    { x: 50, y: 9.5, betX: 50, betY: 25, btnX: 41, btnY: 19 },
    // 4: Upper-right
    { x: 86, y: 27, betX: 72, betY: 36, btnX: 76, btnY: 26 },
    // 5: Lower-right
    { x: 86, y: 69, betX: 72, betY: 62, btnX: 76, btnY: 70 },
  ],
  9: [
    // 0: Bottom center (Hero)
    { x: 50, y: 88.5, betX: 50, betY: 69, btnX: 60, btnY: 79 },
    // 1: Bottom-left
    { x: 22, y: 84, betX: 33, betY: 70, btnX: 29, btnY: 75 },
    // 2: Mid-left lower
    { x: 8, y: 58, betX: 22, betY: 56, btnX: 19, btnY: 63 },
    // 3: Upper-left
    { x: 11, y: 26, betX: 25, betY: 34, btnX: 22, btnY: 26 },
    // 4: Top-left
    { x: 35, y: 9.5, betX: 40, betY: 24, btnX: 29, btnY: 19 },
    // 5: Top-right
    { x: 65, y: 9.5, betX: 60, betY: 24, btnX: 71, btnY: 19 },
    // 6: Upper-right
    { x: 89, y: 26, betX: 75, betY: 34, btnX: 78, btnY: 26 },
    // 7: Mid-right lower
    { x: 92, y: 58, betX: 78, betY: 56, btnX: 81, btnY: 63 },
    // 8: Bottom-right
    { x: 78, y: 84, betX: 67, betY: 70, btnX: 71, btnY: 75 },
  ],
  12: [
    // 0: Bottom center (Hero — cards stacked cleanly above pod)
    { x: 50, y: 88.5, betX: 50, betY: 69, btnX: 59, btnY: 78 },
    // 1: Bottom-left
    { x: 24, y: 86, betX: 34, betY: 70, btnX: 31, btnY: 76 },
    // 2: Lower-left
    { x: 11, y: 69, betX: 24, betY: 61, btnX: 21, btnY: 68 },
    // 3: Mid-left
    { x: 9, y: 46, betX: 22, betY: 46, btnX: 19, btnY: 53 },
    // 4: Upper-left
    { x: 14, y: 23, betX: 26, betY: 32, btnX: 23, btnY: 26 },
    // 5: Top-left
    { x: 31, y: 11, betX: 36, betY: 25, btnX: 28, btnY: 20 },
    // 6: Top center
    { x: 50, y: 8.5, betX: 50, betY: 24, btnX: 43, btnY: 19 },
    // 7: Top-right
    { x: 69, y: 11, betX: 64, betY: 25, btnX: 72, btnY: 20 },
    // 8: Upper-right
    { x: 86, y: 23, betX: 74, betY: 32, btnX: 77, btnY: 26 },
    // 9: Mid-right
    { x: 91, y: 46, betX: 78, betY: 46, btnX: 81, btnY: 53 },
    // 10: Lower-right
    { x: 89, y: 69, betX: 76, betY: 61, btnX: 79, btnY: 68 },
    // 11: Bottom-right
    { x: 76, y: 86, betX: 66, betY: 70, btnX: 69, btnY: 76 },
  ],
};

/**
 * Rotates true seatIndex into visual slot 0..tableSize-1 so that viewerSeat sits at slot 0 (bottom-center)
 * while strictly preserving clockwise seat order for every other player.
 */
export function seatToVisualSlot(seatIndex: number, viewerSeat: number, tableSize: TableSize): number {
  return (seatIndex - viewerSeat + tableSize) % tableSize;
}
