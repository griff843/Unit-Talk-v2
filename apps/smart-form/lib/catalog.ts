/**
 * Type definitions for the reference-data catalog.
 * Live data is fetched from GET /api/reference-data/catalog — do not add static data here.
 */
import type { MarketTypeId } from './market-types';

export type { MarketTypeId };

export interface SportDefinition {
  id: string;
  name: string;
  marketTypes: MarketTypeId[];
  statTypes: string[];
  teams: string[];
}

export interface SportsbookDefinition {
  id: string;
  name: string;
}

export interface TicketTypeDefinition {
  id: string;
  name: string;
  enabled: boolean;
}

export interface CapperDefinition {
  id: string;
  displayName: string;
}

export interface CatalogData {
  sports: SportDefinition[];
  sportsbooks: SportsbookDefinition[];
  ticketTypes: TicketTypeDefinition[];
  cappers: CapperDefinition[];
  /** Sports whose picks may be official. Absent when the API didn't say. */
  officialPickSports?: string[];
}
