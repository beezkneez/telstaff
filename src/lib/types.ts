export interface CrewMember {
  name: string;
  rank: string;
  position: string;
  positionCode?: string; // FF, JQ, SQ, C — seat code shown in Telestaff beside the name
  employeeId?: string;
  status?: string; // REG, .Vac, Rel Supp, etc.
  qualifications?: string;
}

export interface TruckAssignment {
  truck: string;
  type: "Engine" | "Ladder" | "Rescue" | "Medic" | "Hazmat" | "Tanker" | "Service" | "Salvage" | "Command" | "OffRoster" | "Other";
  phoneNumber?: string;
  crew: CrewMember[];
}

export interface StationStaffing {
  station: number;
  district: number;
  platoon: string;
  date: string;
  trucks: TruckAssignment[];
}

// Edmonton Fire Rescue has exactly two overtime codes. Both mean the same thing
// operationally — the shift was short and somebody was called in off their days off —
// so both count as call-ins everywhere. Confirmed in Telestaff 2026-08-22.
//
// Lives here rather than in otwp-scraper.ts so API routes can import it without pulling
// Playwright into the server bundle.
export const OT_CODES = ["OTWP", "OTNP"] as const;
export type OTCode = (typeof OT_CODES)[number];

export const PLATOON_ROSTER_VIEW_IDS: Record<string, string> = {
  "1": "192_1",
  "2": "193_1",
  "3": "194_1",
  "4": "195_1",
};

export const TELESTAFF_BASE_URL =
  "https://edmontonfirerescue-tsc.prd.mykronos.com";
