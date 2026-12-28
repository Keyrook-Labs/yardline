/** The two demo shifts the header switcher offers. Unit data and vendors come from the server. */
import { SESSION_STORAGE_KEY } from '../relayClient';
import type { LanguageCode } from '../types';

export type ShiftId = 'UNIT-418' | 'UNIT-205';

export interface Shift {
  id: ShiftId;
  unit: string;
  driver: string;
  /** Demo PIN, shown in the driver keypad hint. */
  pin: string;
  language: LanguageCode;
  slaMinutes: number;
  /** Where telematics last placed the truck; picks the map segment before a call verifies. */
  milepost: number;
  /** The `?demo=` value that plays this shift's replay. */
  demo: '1' | '2';
}

export const SHIFTS: Record<ShiftId, Shift> = {
  'UNIT-418': {
    id: 'UNIT-418', unit: 'Unit 418', driver: 'Marco Ruiz', pin: '4812', language: 'en-US', slaMinutes: 60,
    milepost: 142, demo: '1',
  },
  'UNIT-205': {
    id: 'UNIT-205', unit: 'Unit 205', driver: 'Elena Morales', pin: '7390', language: 'es-US', slaMinutes: 45,
    milepost: 184, demo: '2',
  },
};

export const DEFAULT_SHIFT: ShiftId = 'UNIT-418';

export function isShiftId(value: unknown): value is ShiftId {
  return value === 'UNIT-418' || value === 'UNIT-205';
}

/** Each shift keeps its own stable session, so switching back finds its ticket. */
export function shiftStorageKey(shift: ShiftId): string {
  return shift === DEFAULT_SHIFT ? SESSION_STORAGE_KEY : `${SESSION_STORAGE_KEY}.${shift}`;
}

/** A verified call names its own unit; until then the operator's choice stands. */
export function shiftOnLine(selected: ShiftId, call: { verified: boolean; unitId: string | null } | null | undefined): ShiftId {
  return call?.verified && isShiftId(call.unitId) ? call.unitId : selected;
}
