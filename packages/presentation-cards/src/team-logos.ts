import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  admittedUrl,
  ART_DEPLOYMENT_SCOPE,
  parseRightsPolicy,
  type RightsPolicy,
} from './art-rights.js';
import { sha256 } from './asset.js';
/** One checked row of assets/teams/team-logos.json, keyed by the team's `participants.external_id`. */
export interface TeamListEntry {
  league: string;
  name: string;
  city: string;
  nickname: string;
  code: string;
  color: string;
  source: string;
  file: string;
  bytes: number;
  sha256: string;
}
export interface BrandedTeam {
  league: string;
  name: string;
  city: string;
  nickname: string;
  code: string;
  /** The team's color, darkened until white text and bright logos stay easy to see. */
  color: string;
  /** Absent when the file is missing, altered or not admitted: the code is drawn instead. */
  logo?: string;
}
const DIRECTORY = fileURLToPath(new URL('../assets/teams/', import.meta.url));
export async function loadTeamList(
  directory = DIRECTORY,
): Promise<Readonly<Record<string, TeamListEntry>>> {
  return JSON.parse(
    await readFile(join(directory, 'team-logos.json'), 'utf8'),
  ) as Record<string, TeamListEntry>;
}
export function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
export function darkened(hex: string): string {
  let color = hex;
  let parts = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  while (luminance(color) > 0.11) {
    parts = parts.map((v) => v * 0.96);
    color = `#${parts.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
  }
  return color;
}
/** Null only when the team is not in the checked list. */
export async function loadTeam(
  externalId: string,
  rightsPolicy: RightsPolicy,
  scope: string = ART_DEPLOYMENT_SCOPE,
  directory = DIRECTORY,
): Promise<BrandedTeam | null> {
  parseRightsPolicy(rightsPolicy);
  const list = await loadTeamList(directory);
  if (!Object.hasOwn(list, externalId)) return null;
  const entry = list[externalId]!;
  const team: BrandedTeam = {
    league: entry.league,
    name: entry.name,
    city: entry.city,
    nickname: entry.nickname,
    code: entry.code,
    color: darkened(entry.color),
  };
  if (!admittedUrl(entry.source, rightsPolicy, scope)) return team;
  try {
    const bytes = await readFile(join(directory, entry.file));
    if (sha256(bytes) === entry.sha256)
      team.logo = `data:image/png;base64,${bytes.toString('base64')}`;
  } catch {
    /* A missing file is drawn as the team's code. */
  }
  return team;
}
