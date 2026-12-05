/**
 * PB-047: offline resolvers over the PB-046 Sanger bundle, so the merged lookup
 * stages run unmodified on real Fresno County records. Nothing here touches the
 * network. See docs/sanger-resolvers.md.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { DocumentExtraction } from '../documents/extraction.js';
import type {
  CodeStatuteResolver,
  LawProvision,
  LawResolverOutput,
  LawSourceSpec,
} from '../orchestration/code-statute-search.js';
import type {
  AssessorResolver,
  AssessorResolverOutput,
  AssessorSourceSpec,
} from '../orchestration/parcel-assessor.js';
import type {
  GisLayerResult,
  GisResolver,
  GisResolverOutput,
  GisSourceSpec,
} from '../orchestration/site-gis.js';
import type {
  JurisdictionResolver,
  ResolverOutcome,
  ResolverSource,
} from '../orchestration/subject-location.js';
import type {
  ZoningFieldCandidate,
  ZoningPlanningResolver,
  ZoningResolverOutput,
  ZoningSourceSpec,
} from '../orchestration/zoning-planning.js';
import { documentRef } from '../schemas/document-research.js';
import { sameJurisdiction } from '../schemas/place-identity.js';
import type { SavedRecordDerivation, SavedRecordReader } from '../evidence/verify-claims.js';
import {
  loadUseTable,
  parseUseTableLocator,
  useTableItem,
  type LoadedUseTable,
  type UseTableSpec,
} from '../documents/use-table.js';
import { ALLOWED_USES_FIELD } from '../orchestration/allowed-uses.js';

export const SANGER_APNS = ['332-080-39', '332-100-04', '332-100-22', '332-100-23'] as const;

const COUNTY = 'Fresno County';
const SQUARE_FEET_PER_ACRE = 43_560;
const ORDINANCE_ID = 'county-zoning-ordinance-article-2';

// ─── Saved sources ───────────────────────────────────────────────────────────

/** A saved source that is absent, changed, or unreadable: reported, never worked around. */
class SavedSourceError extends Error {}

const ManifestEntry = z.looseObject({
  id: z.string(),
  file: z.string(),
  title: z.string(),
  publisher: z.string(),
  url: z.string(),
  sha256: z.string(),
  asOf: z.looseObject({ value: z.string().nullable() }),
});
type ManifestEntry = z.infer<typeof ManifestEntry>;
const Manifest = z.looseObject({ sources: z.array(ManifestEntry) });

function manifestEntry(bundleDir: string, id: string): ManifestEntry {
  let entries: ManifestEntry[];
  try {
    const text = readFileSync(join(bundleDir, 'sources.manifest.json'), 'utf8');
    entries = Manifest.parse(JSON.parse(text)).sources;
  } catch (error) {
    throw new SavedSourceError(`sources.manifest.json could not be read: ${String(error)}`);
  }
  const entry = entries.find((candidate) => candidate.id === id);
  if (entry === undefined) throw new SavedSourceError(`${id} is not in sources.manifest.json`);
  return entry;
}

/** Parse a saved file, refusing bytes that differ from what the manifest recorded. */
function readSavedJson<T>(bundleDir: string, id: string, schema: z.ZodType<T>): T {
  const { entry, bytes } = readSavedBytes(bundleDir, id);
  try {
    return schema.parse(JSON.parse(bytes.toString('utf8')));
  } catch (error) {
    throw new SavedSourceError(`${entry.file} is not in the expected shape: ${String(error)}`);
  }
}

function readSavedBytes(bundleDir: string, id: string): { entry: ManifestEntry; bytes: Buffer } {
  const entry = manifestEntry(bundleDir, id);
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(bundleDir, entry.file));
  } catch {
    throw new SavedSourceError(
      `${entry.file} is not in this checkout; it is kept out of git, so run ` +
        '`node scripts/sanger-bundle.mjs fetch` or restore it',
    );
  }
  if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
    throw new SavedSourceError(`${entry.file} no longer matches its recorded SHA-256`);
  }
  return { entry, bytes };
}

function orUnavailable<T>(work: () => T, unavailable: (reason: string) => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof SavedSourceError) return unavailable(error.message);
    throw error;
  }
}

/** The layer's own last-edit date, cut to a day; a partial date such as "2026-03" is not one. */
function statedDate(entry: ManifestEntry): { asOf: string } | Record<string, never> {
  const day = entry.asOf.value?.slice(0, 10) ?? '';
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? { asOf: day } : {};
}

const outputSource = (entry: ManifestEntry, sourceType: string) => ({
  sourceType,
  title: entry.title,
  locator: entry.url,
  primary: true,
});

const digitsOf = (apn: string): string => apn.replace(/\D/g, '');

const siteApn = (apn: string | null) =>
  apn === null ? undefined : SANGER_APNS.find((known) => digitsOf(known) === digitsOf(apn));

// The shared rule, so "Fresno Co." and "fresno county, ca" are Fresno County
// here too (code review fix). The query names a county, so a bare "Fresno"
// counts as one.
function isFresnoCounty(name: string | null): boolean {
  if (name === null) return true;
  return sameJurisdiction({ name, level: 'county' }, { name: 'Fresno', level: 'county' });
}

// ─── Arithmetic ──────────────────────────────────────────────────────────────

/** Acres from the County layer's `Shape__Area`, in square feet, to two decimal places. */
export function acresFromSquareFeet(squareFeet: number): number {
  if (!Number.isFinite(squareFeet) || squareFeet <= 0) {
    throw new RangeError(`not a parcel area: ${squareFeet}`);
  }
  return Math.round((squareFeet / SQUARE_FEET_PER_ACRE) * 100) / 100;
}

// ─── Value rules ─────────────────────────────────────────────────────────────
// Each lookup value is built by one of these, both when a resolver proposes it
// and when the saved-record reader re-derives it for verification (PB-058).

const boundaryValue = (objectId: number, apn: string): string =>
  `County parcel layer REGIONAL_PARCELS_VW, OBJECTID ${objectId}, APN ${apn}`;

const floodZoneValue = (zone: { FLD_ZONE: string; ZONE_SUBTY: string | null }): string =>
  `Zone ${zone.FLD_ZONE}${zone.ZONE_SUBTY ? ` (${zone.ZONE_SUBTY})` : ''}`;

/** The County is the permitting jurisdiction when the export carries its own (CY) polygon. */
const hasCountyArea = (agencies: readonly { AGENCY_CODE: string }[]): boolean =>
  agencies.some((agency) => agency.AGENCY_CODE === 'CY');

// ─── Layer shapes ────────────────────────────────────────────────────────────

const ParcelExport = z.looseObject({
  features: z.array(
    z.looseObject({
      properties: z.looseObject({
        OBJECTID: z.number(),
        APN: z.string(),
        Shape__Area: z.number(),
      }),
    }),
  ),
});
const attributes = <T extends z.ZodRawShape>(shape: T) =>
  z.looseObject({ features: z.array(z.looseObject({ attributes: z.looseObject(shape) })) });
const CityLimitsExport = attributes({ AGENCY_CODE: z.string(), AGENCY_NAME: z.string() });
const ZoningExport = attributes({ OBJECTID: z.number(), ZONE_BASE: z.string() });
const FloodExport = attributes({
  FLD_AR_ID: z.string(),
  FLD_ZONE: z.string(),
  ZONE_SUBTY: z.string().nullable(),
  SFHA_TF: z.string().nullable(),
});
const PanelExport = attributes({ FIRM_PAN: z.string(), EFF_DATE: z.number() });

// ─── PB-024 ──────────────────────────────────────────────────────────────────

/**
 * Answers from the per-parcel city-limit exports. Those exports carry no
 * geometry, so a parcel that also intersects a city can't be told apart from
 * one that only touches its boundary: that stays a caveat at lower confidence.
 */
export function sangerJurisdictionResolver(bundleDir: string): JurisdictionResolver {
  return {
    name: 'sanger-saved-jurisdiction',
    version: '1',
    async resolve(query): Promise<z.input<typeof ResolverOutcome>> {
      const apn = siteApn(query.apn);
      const notFound = {
        status: 'not-found' as const,
        caveat: `The Sanger bundle has no city-limit export for APN ${query.apn ?? '(none)'} in ${query.county ?? '(no county)'}.`,
      };
      if (apn === undefined || !isFresnoCounty(query.county)) return notFound;
      return orUnavailable<z.input<typeof ResolverOutcome>>(
        () => {
          const id = `county-city-limits-${digitsOf(apn)}`;
          const entry = manifestEntry(bundleDir, id);
          const agencies = readSavedJson(bundleDir, id, CityLimitsExport).features.map(
            (feature) => feature.attributes,
          );
          const cities = agencies.filter((agency) => agency.AGENCY_CODE !== 'CY');
          if (!hasCountyArea(agencies)) return notFound;
          const source: ResolverSource = {
            citation: entry.title,
            publisher: entry.publisher,
            url: entry.url,
            authority: 'agency-database',
            jurisdiction: COUNTY,
            ...statedDate(entry),
            outputSource: outputSource(entry, 'gis'),
            aspects: ['county', 'permittingJurisdiction'],
          };
          const names = cities.map((city) => city.AGENCY_NAME).join(', ');
          return {
            status: 'resolved',
            city: null,
            county: COUNTY,
            state: null,
            permittingJurisdiction: { name: COUNTY, level: 'county' },
            confidence: cities.length === 0 ? 'high' : 'medium',
            caveat:
              cities.length === 0
                ? null
                : `Parcel ${apn} intersects the ${names} city-limit polygon as well as the County's. ` +
                  'The saved export has no geometry, so it cannot show whether the parcel only ' +
                  'touches that boundary or lies partly inside the city. The County is reported ' +
                  'because the request names it; confirm before relying on this for the parcel.',
            sources: [source],
          };
        },
        (reason) => ({ status: 'unavailable', reason }),
      );
    },
  };
}

// ─── PB-025 ──────────────────────────────────────────────────────────────────

/**
 * The County parcel layer is the closest saved record to an assessor's: it
 * confirms the APN and nothing else. Acreage comes from PB-026, so one number
 * isn't stored twice from one layer. Ownership isn't published online.
 */
export function sangerAssessorResolver(bundleDir: string): AssessorResolver {
  return {
    name: 'sanger-saved-assessor',
    version: '1',
    async resolve(query): Promise<z.input<typeof AssessorResolverOutput>> {
      const apn = siteApn(query.apn);
      if (apn === undefined || !isFresnoCounty(query.county)) {
        return {
          kind: 'not-found',
          searchNote: `The saved County parcel export covers only the four site APNs, not ${query.apn ?? '(none)'}.`,
        };
      }
      return orUnavailable<z.input<typeof AssessorResolverOutput>>(
        () => {
          const entry = manifestEntry(bundleDir, 'county-parcels');
          const parcel = readSavedJson(bundleDir, 'county-parcels', ParcelExport).features.find(
            (feature) => feature.properties.APN === digitsOf(apn),
          );
          if (parcel === undefined) {
            return {
              kind: 'not-found',
              searchNote: `APN ${apn} is not in the saved County parcel export.`,
            };
          }
          const source: AssessorSourceSpec = {
            citation: entry.title,
            publisher: entry.publisher,
            url: entry.url,
            ...statedDate(entry),
            outputSource: outputSource(entry, 'gis'),
          };
          return {
            kind: 'found',
            sources: [source],
            fields: {
              // Dashed like the request, so one APN written two ways isn't a conflict.
              'parcel.apn': [
                {
                  value: apn,
                  sourceIndex: 0,
                  supportingPassage: `APN: ${parcel.properties.APN}`,
                  supportingLocator: `OBJECTID ${parcel.properties.OBJECTID}`,
                },
              ],
            },
          };
        },
        (reason) => ({ kind: 'unavailable', reason }),
      );
    },
  };
}

// ─── PB-026 ──────────────────────────────────────────────────────────────────

const PARCEL_LAYER_FIELDS = ['parcel.boundary', 'parcel.gross_acres'];
const FLOOD_FIELD = 'physical.flood_zone';

function parcelLayer(
  bundleDir: string,
  apn: string,
  fieldIds: string[],
  sourceIndex: number,
): GisLayerResult {
  const base = { layer: 'county-parcels', sourceIndex, fieldIds };
  return orUnavailable<GisLayerResult>(
    () => {
      const parcel = readSavedJson(bundleDir, 'county-parcels', ParcelExport).features.find(
        (feature) => feature.properties.APN === digitsOf(apn),
      );
      if (parcel === undefined) {
        return {
          ...base,
          coverage: 'not-covered',
          parcelMatch: null,
          values: {},
          note: `APN ${apn} is not in the saved County parcel export.`,
        };
      }
      const { OBJECTID, APN, Shape__Area: area } = parcel.properties;
      const acres = acresFromSquareFeet(area);
      const locator = `OBJECTID ${OBJECTID}`;
      const values: GisLayerResult['values'] = {};
      if (fieldIds.includes('parcel.boundary')) {
        values['parcel.boundary'] = {
          value: boundaryValue(OBJECTID, APN),
          supportingPassage: `Polygon feature ${locator} with APN ${APN}`,
          supportingLocator: locator,
        };
      }
      if (fieldIds.includes('parcel.gross_acres')) {
        values['parcel.gross_acres'] = {
          value: String(acres),
          unit: 'acre',
          supportingPassage: `Shape__Area ${area} square feet / ${SQUARE_FEET_PER_ACRE} = ${acres} acres`,
          supportingLocator: locator,
        };
      }
      return {
        ...base,
        coverage: 'covered',
        parcelMatch: { basis: 'apn', apn: APN },
        values,
      };
    },
    (reason) => ({ ...base, coverage: 'unavailable', parcelMatch: null, values: {}, note: reason }),
  );
}

/**
 * The FEMA query covers the site's bounding box, not one parcel. That ties a
 * zone to the parcel only when a single zone appears; several zones say nothing
 * about which one a parcel falls in.
 */
function floodLayer(bundleDir: string, apn: string, sourceIndex: number): GisLayerResult {
  const base = { layer: 'fema-flood-zones', sourceIndex, fieldIds: [FLOOD_FIELD] };
  return orUnavailable<GisLayerResult>(
    () => {
      const zones = readSavedJson(
        bundleDir,
        'fema-nfhl-flood-zones-site',
        FloodExport,
      ).features.map((feature) => feature.attributes);
      const distinct = [...new Set(zones.map((zone) => zone.FLD_ZONE))];
      const zone = zones[0];
      if (zone === undefined) {
        return {
          ...base,
          coverage: 'not-covered',
          parcelMatch: null,
          values: {},
          note: 'FEMA returned no flood hazard zone for the site bounding box.',
        };
      }
      if (distinct.length > 1) {
        return {
          ...base,
          coverage: 'unavailable',
          parcelMatch: null,
          values: {},
          note: `Zones ${distinct.join(', ')} intersect the site bounding box; the export cannot place this parcel in one.`,
        };
      }
      return {
        ...base,
        coverage: 'covered',
        parcelMatch: { basis: 'boundary', apn },
        values: {
          [FLOOD_FIELD]: {
            value: floodZoneValue(zone),
            supportingPassage:
              `FLD_ZONE: ${zone.FLD_ZONE}; ZONE_SUBTY: ${zone.ZONE_SUBTY ?? ''}; ` +
              `SFHA_TF: ${zone.SFHA_TF ?? ''}. The only zone intersecting the site bounding box.`,
            supportingLocator: `FLD_AR_ID ${zone.FLD_AR_ID}`,
          },
        },
      };
    },
    (reason) => ({ ...base, coverage: 'unavailable', parcelMatch: null, values: {}, note: reason }),
  );
}

/** NFHL states no as-of date, but a lone FIRM panel states when it took effect. */
function panelEffectiveDate(bundleDir: string): { asOf: string } | Record<string, never> {
  return orUnavailable<{ asOf: string } | Record<string, never>>(
    () => {
      const panels = readSavedJson(bundleDir, 'fema-nfhl-firm-panels-site', PanelExport).features;
      const only = panels.length === 1 ? panels[0] : undefined;
      if (only === undefined) return {};
      return { asOf: new Date(only.attributes.EFF_DATE).toISOString().slice(0, 10) };
    },
    () => ({}),
  );
}

export function sangerGisResolver(bundleDir: string): GisResolver {
  return {
    name: 'sanger-saved-gis',
    version: '1',
    async resolve(query): Promise<z.input<typeof GisResolverOutput>> {
      const apn = siteApn(query.apn);
      if (apn === undefined || !isFresnoCounty(query.county)) {
        return {
          kind: 'not-found',
          searchNote: `The saved layer exports cover only the four site APNs, not ${query.apn ?? '(none)'}.`,
        };
      }
      return orUnavailable<z.input<typeof GisResolverOutput>>(
        () => {
          const sources: GisSourceSpec[] = [];
          const layers: GisLayerResult[] = [];
          const parcelFields = PARCEL_LAYER_FIELDS.filter((id) => query.fieldIds.includes(id));
          if (parcelFields.length > 0) {
            const entry = manifestEntry(bundleDir, 'county-parcels');
            layers.push(parcelLayer(bundleDir, apn, parcelFields, sources.length));
            sources.push({
              citation: entry.title,
              publisher: entry.publisher,
              service: 'REGIONAL_PARCELS_VW/FeatureServer/11',
              authorityLevel: 'county',
              url: entry.url,
              ...statedDate(entry),
              outputSource: outputSource(entry, 'gis'),
            });
          }
          if (query.fieldIds.includes(FLOOD_FIELD)) {
            const entry = manifestEntry(bundleDir, 'fema-nfhl-flood-zones-site');
            layers.push(floodLayer(bundleDir, apn, sources.length));
            sources.push({
              citation: entry.title,
              publisher: entry.publisher,
              service: 'public/NFHL/MapServer/28',
              authorityLevel: 'federal',
              url: entry.url,
              ...panelEffectiveDate(bundleDir),
              outputSource: outputSource(entry, 'gis'),
            });
          }
          if (layers.length === 0) {
            return {
              kind: 'not-found',
              searchNote: `The bundle has no saved layer for ${query.fieldIds.join(', ')}.`,
            };
          }
          return { kind: 'found', sources, layers };
        },
        (reason) => ({ kind: 'unavailable', reason }),
      );
    },
  };
}

// ─── PB-058: saved-record reader ─────────────────────────────────────────────

const JURISDICTION_FIELDS = [
  'parcel.county',
  'jurisdiction.planning_agency',
  'jurisdiction.controlling_entity',
];
const JURISDICTION_LOCATOR = 'resolver:sanger-saved-jurisdiction';
const OBJECTID_LOCATOR = /^OBJECTID (\d+)$/;

/**
 * Re-derives a lookup value from the bundle record its source and locator name,
 * through the same hash-checked read and value rule the resolver used. A source
 * is the bundle's when its citation and URL are a manifest entry's title and URL.
 * PB-059: a Table 2-2 locator on the saved ordinance is re-derived from the
 * table read by position this run, after the PDF's bytes are re-hashed.
 */
export function sangerSavedRecordReader(
  bundleDir: string,
  useTable?: LoadedUseTable,
): SavedRecordReader {
  return {
    name: 'sanger-saved-records',
    version: '2',
    rederive({ fieldId, source, locator, subject }): SavedRecordDerivation {
      const tableCell = parseUseTableLocator(locator);
      if (tableCell !== undefined)
        return useTableCell(bundleDir, useTable, fieldId, source, tableCell);
      let entries: ManifestEntry[];
      try {
        entries = Manifest.parse(
          JSON.parse(readFileSync(join(bundleDir, 'sources.manifest.json'), 'utf8')),
        ).sources;
      } catch {
        return { outcome: 'not-mine' };
      }
      const entry = entries.find(
        (candidate) => candidate.title === source.citation && candidate.url === source.url,
      );
      if (entry === undefined) return { outcome: 'not-mine' };
      const notDerivable = (reason: string): SavedRecordDerivation => ({
        outcome: 'not-derivable',
        reason,
      });
      const derived = (value: string, rule: string): SavedRecordDerivation => ({
        outcome: 'derived',
        value,
        recordId: entry.id,
        sha256: entry.sha256,
        rule,
      });
      const subjectDigits = subject.apn ? digitsOf(subject.apn) : '';
      const trimmed = locator.trim();
      try {
        if (entry.id === 'county-parcels') {
          const objectId = OBJECTID_LOCATOR.exec(trimmed)?.[1];
          if (objectId === undefined) return notDerivable(`${locator} is not an OBJECTID locator`);
          const parcel = readSavedJson(bundleDir, entry.id, ParcelExport).features.find(
            (feature) => feature.properties.OBJECTID === Number(objectId),
          );
          if (parcel === undefined) return notDerivable(`no feature has ${locator}`);
          const { OBJECTID, APN, Shape__Area: area } = parcel.properties;
          if (APN !== subjectDigits) {
            return notDerivable(`${locator} is APN ${APN}, not the subject parcel`);
          }
          if (fieldId === 'parcel.apn') {
            const dashed = siteApn(APN);
            if (dashed === undefined) return notDerivable(`APN ${APN} is not a site APN`);
            return derived(dashed, `APN ${APN}, dashed`);
          }
          if (fieldId === 'parcel.gross_acres') {
            return derived(
              String(acresFromSquareFeet(area)),
              `Shape__Area ${area} square feet / ${SQUARE_FEET_PER_ACRE}, to two decimals`,
            );
          }
          if (fieldId === 'parcel.boundary') {
            return derived(boundaryValue(OBJECTID, APN), `polygon feature ${locator}`);
          }
          return notDerivable(`the parcel layer does not answer ${fieldId}`);
        }
        if (entry.id === 'county-zoning-site') {
          if (fieldId !== 'land_use.base_zoning_code') {
            return notDerivable(`the zoning layer does not answer ${fieldId}`);
          }
          const objectId = OBJECTID_LOCATOR.exec(trimmed)?.[1];
          if (objectId === undefined) return notDerivable(`${locator} is not an OBJECTID locator`);
          const zones = readSavedJson(bundleDir, entry.id, ZoningExport).features.map(
            (feature) => feature.attributes,
          );
          const distinct = new Set(zones.map((zone) => zone.ZONE_BASE));
          if (distinct.size !== 1) {
            return notDerivable(
              `${distinct.size} zones intersect the site, so none is the parcel's`,
            );
          }
          const zone = zones.find((candidate) => candidate.OBJECTID === Number(objectId));
          if (zone === undefined) return notDerivable(`no feature has ${locator}`);
          return derived(zone.ZONE_BASE, 'ZONE_BASE of the only zone intersecting the site');
        }
        if (entry.id === 'fema-nfhl-flood-zones-site') {
          if (fieldId !== FLOOD_FIELD) {
            return notDerivable(`the flood layer does not answer ${fieldId}`);
          }
          const floodId = /^FLD_AR_ID (\S+)$/.exec(trimmed)?.[1];
          if (floodId === undefined) return notDerivable(`${locator} is not a FLD_AR_ID locator`);
          const zones = readSavedJson(bundleDir, entry.id, FloodExport).features.map(
            (feature) => feature.attributes,
          );
          const distinct = new Set(zones.map((zone) => zone.FLD_ZONE));
          if (distinct.size !== 1) {
            return notDerivable(
              `${distinct.size} flood zones intersect the site, so none is the parcel's`,
            );
          }
          const zone = zones.find((candidate) => candidate.FLD_AR_ID === floodId);
          if (zone === undefined) return notDerivable(`no feature has ${locator}`);
          return derived(
            floodZoneValue(zone),
            'FLD_ZONE and ZONE_SUBTY of the only zone intersecting the site',
          );
        }
        const cityLimits = /^county-city-limits-(\d+)$/.exec(entry.id)?.[1];
        if (cityLimits !== undefined) {
          if (!JURISDICTION_FIELDS.includes(fieldId)) {
            return notDerivable(`the city-limit export does not answer ${fieldId}`);
          }
          if (trimmed !== JURISDICTION_LOCATOR) {
            return notDerivable(`${locator} is not the jurisdiction resolver's locator`);
          }
          if (cityLimits !== subjectDigits) {
            return notDerivable(`${entry.id} is not the subject parcel's export`);
          }
          const agencies = readSavedJson(bundleDir, entry.id, CityLimitsExport).features.map(
            (feature) => feature.attributes,
          );
          if (!hasCountyArea(agencies)) return notDerivable('the export has no County (CY) area');
          return derived(COUNTY, 'the export carries the County (CY) area');
        }
        return notDerivable(`${entry.id} has no re-derivation rule`);
      } catch (error) {
        if (error instanceof SavedSourceError) {
          return { outcome: 'unreadable', reason: error.message };
        }
        throw error;
      }
    },
  };
}

// ─── Table 2-2 by position (PB-059) ──────────────────────────────────────────

export const SANGER_USE_TABLE_SPEC: UseTableSpec = {
  title: 'TABLE 2-2',
  columns: ['AE', 'AL', 'A-1', 'A-2'],
  // The table's own "Key to Permit Requirements".
  codes: {
    P: 'permitted use',
    C: 'conditional use permit required',
    D: "director's review and approval required",
    TUP: 'temporary use permit required',
  },
  keyHeading: 'Key to Permit Requirements',
};

/** Table 2-2 of the saved Article 2 PDF, read by text position after a hash check. */
export async function sangerUseTable(bundleDir: string): Promise<LoadedUseTable> {
  const { entry, bytes } = readSavedBytes(bundleDir, ORDINANCE_ID);
  return loadUseTable(
    new Uint8Array(bytes),
    { recordId: entry.id, sha256: entry.sha256 },
    SANGER_USE_TABLE_SPEC,
  );
}

function useTableCell(
  bundleDir: string,
  table: LoadedUseTable | undefined,
  fieldId: string,
  source: { citation: string },
  cell: NonNullable<ReturnType<typeof parseUseTableLocator>>,
): SavedRecordDerivation {
  let entry: ManifestEntry;
  try {
    entry = manifestEntry(bundleDir, ORDINANCE_ID);
  } catch {
    return { outcome: 'not-mine' };
  }
  if (!source.citation.includes(`sha256:${entry.sha256}`)) return { outcome: 'not-mine' };
  const notDerivable = (reason: string): SavedRecordDerivation => ({
    outcome: 'not-derivable',
    reason,
  });
  if (table === undefined) {
    return { outcome: 'unreadable', reason: `${cell.title} was not read by position in this run` };
  }
  try {
    readSavedBytes(bundleDir, ORDINANCE_ID);
  } catch (error) {
    if (error instanceof SavedSourceError) return { outcome: 'unreadable', reason: error.message };
    throw error;
  }
  if (table.sha256 !== entry.sha256) {
    return { outcome: 'unreadable', reason: `${cell.title} was read from other bytes` };
  }
  if (fieldId !== ALLOWED_USES_FIELD)
    return notDerivable(`${cell.title} does not answer ${fieldId}`);
  if (cell.title !== table.spec.title)
    return notDerivable(`${cell.title} is not ${table.spec.title}`);
  if (table.reading.refusals.length > 0) {
    return notDerivable(`${cell.title} could not be read in full`);
  }
  const values = new Set(
    table.reading.rows
      .filter((row) => row.page === cell.page && row.use === cell.use)
      .map((row) => useTableItem(row, cell.column, table.spec) ?? ''),
  );
  if (values.size === 0) return notDerivable(`page ${cell.page} has no row "${cell.use}"`);
  if (values.size > 1) return notDerivable(`page ${cell.page} has rows "${cell.use}" that differ`);
  const [value] = values;
  if (value === '') return notDerivable(`"${cell.use}" is blank under ${cell.column}`);
  return {
    outcome: 'derived',
    value: value!,
    recordId: entry.id,
    sha256: entry.sha256,
    rule: `the ${cell.column} cell of row "${cell.use}" on page ${cell.page}, read by text position`,
  };
}

// ─── Article 2 (PB-028, PB-029) ──────────────────────────────────────────────

type ProvisionPick = {
  page: number;
  /** Where the quotation starts and ends; omitted means that end of the page. */
  from?: string;
  to?: string;
  heading: string;
  fieldIds: string[];
};

const AE_ZONE_HEADING = 'A.   AE (Exclusive Agricultural) Zone.';
const ALLOWED_USES = ['standards.allowed_uses'];

/**
 * One quotation per page, because PB-029 compares quotations by locator and a
 * page is the finest locator PB-038 accepts: two passages from one page would
 * read as one provision quoted two ways. Table 2-3's columns are AE then AL.
 *
 * Table 2-2 runs eight pages, and quoting them all overflows PB-033's 32,768-byte
 * request cap. Only the residential pages are quoted (Single-Family Dwelling is on
 * page 15), each from its "TABLE 2-2" title so the AE, AL, A-1, A-2 column row
 * stays in the quotation. Page 14 only repeats the key that page 15 carries.
 */
export const ARTICLE_2_PROVISIONS: readonly ProvisionPick[] = [
  {
    page: 8,
    from: AE_ZONE_HEADING,
    to: 'regarding AE-5.',
    heading: 'Sec. 808.2.010.A, AE (Exclusive Agricultural) Zone',
    fieldIds: ['land_use.base_zoning_name'],
  },
  {
    page: 9,
    from: 'A.   Allowed land uses.',
    to: '802.1.020 (Rules of Interpretation) shall apply.',
    heading: 'Sec. 808.2.020, allowed, prohibited, and unlisted land uses',
    fieldIds: ALLOWED_USES,
  },
  {
    page: 13,
    from: 'TABLE 2-2',
    heading: 'Sec. 808.2.020, Table 2-2 (columns AE, AL, A-1, A-2): residential uses',
    fieldIds: ALLOWED_USES,
  },
  {
    page: 15,
    from: 'TABLE 2-2',
    heading:
      'Sec. 808.2.020, Table 2-2 (columns AE, AL, A-1, A-2): residential uses, continued, and permit key',
    fieldIds: ALLOWED_USES,
  },
  {
    page: 18,
    from: 'New land uses and structures',
    heading: 'Sec. 808.2.040, Table 2-3 (columns AE, AL): parcel size and density',
    fieldIds: ['standards.min_lot_area', 'standards.max_density'],
  },
  {
    page: 19,
    from: 'Setbacks Required',
    heading: 'Sec. 808.2.040, Table 2-3 (columns AE, AL): setbacks, coverage, and height',
    fieldIds: [
      'standards.front_setback',
      'standards.side_setback',
      'standards.rear_setback',
      'standards.max_lot_coverage',
      'standards.max_height',
    ],
  },
];

/** The manifest-checked ordinance extraction, and its stored text page by page. */
function ordinanceText(bundleDir: string, ordinance: DocumentExtraction | undefined) {
  if (ordinance === undefined || ordinance.status !== 'success') {
    throw new SavedSourceError(
      `no successful PB-020 extraction of Article 2 was supplied (status: ${ordinance?.status ?? 'none'})`,
    );
  }
  const entry = manifestEntry(bundleDir, ORDINANCE_ID);
  if (ordinance.baseline.sha256 !== entry.sha256) {
    throw new SavedSourceError('the supplied extraction is not of the saved Article 2 PDF');
  }
  const pages = new Map(ordinance.segments.map((segment) => [segment.page, segment.text]));
  return {
    entry,
    ref: documentRef({
      documentId: ordinance.baseline.documentId,
      sha256: entry.sha256,
    }),
    pages,
  };
}

function quote(pages: ReadonlyMap<number | undefined, string>, pick: ProvisionPick): string {
  const text = pages.get(pick.page);
  if (text === undefined) throw new SavedSourceError(`Article 2 has no text on page ${pick.page}`);
  const start = pick.from === undefined ? 0 : text.indexOf(pick.from);
  const stop = pick.to === undefined ? -1 : text.indexOf(pick.to, Math.max(start, 0));
  if (start === -1 || (pick.to !== undefined && stop === -1)) {
    throw new SavedSourceError(`the quoted passage is not on Article 2 page ${pick.page}`);
  }
  return text.slice(start, pick.to === undefined ? text.length : stop + pick.to.length).trim();
}

/** AE-20, AE20, and AE all fall under the AE rows of Article 2. */
const isAeZone = (zone: string): boolean => /^AE-?\d*$/i.test(zone.trim());

// ─── PB-028 ──────────────────────────────────────────────────────────────────

/**
 * The zoning export covers the site's bounding box, so one zone there holds for
 * every parcel and several are reported as split-zoned. The saved General Plan
 * is a countywide PDF, not a layer, so no designation is read from it, and the
 * layer's blank ZONE_CONDITION doesn't prove there are no overlays.
 */
export function sangerZoningResolver(
  bundleDir: string,
  ordinance?: DocumentExtraction,
): ZoningPlanningResolver {
  return {
    name: 'sanger-saved-zoning',
    version: '1',
    async resolve(query): Promise<z.input<typeof ZoningResolverOutput>> {
      if (siteApn(query.apn) === undefined || !isFresnoCounty(query.jurisdiction)) {
        return {
          kind: 'not-found',
          searchNote: `The saved zoning export covers only the four site APNs in ${COUNTY}, not ${query.apn ?? '(none)'} in ${query.jurisdiction}.`,
        };
      }
      return orUnavailable<z.input<typeof ZoningResolverOutput>>(
        () => {
          const entry = manifestEntry(bundleDir, 'county-zoning-site');
          const jurisdiction = { name: COUNTY, level: 'county' as const };
          const layerSource: ZoningSourceSpec = {
            citation: entry.title,
            publisher: entry.publisher,
            authority: 'agency-database',
            jurisdiction,
            url: entry.url,
            ...statedDate(entry),
            outputSource: outputSource(entry, 'gis'),
          };
          const zones = readSavedJson(bundleDir, 'county-zoning-site', ZoningExport).features.map(
            (feature) => feature.attributes,
          );
          const distinct = [...new Set(zones.map((zone) => zone.ZONE_BASE))];
          if (distinct.length > 1) {
            return {
              kind: 'split-zoned',
              description: `Zones ${distinct.join(', ')} intersect the site bounding box; the export cannot place this parcel in one.`,
              zones: distinct,
              sources: [layerSource],
            };
          }
          const zone = zones[0];
          const requested = new Set(query.requestedFieldIds);
          const sources: ZoningSourceSpec[] = [layerSource];
          const fields: Record<string, ZoningFieldCandidate[]> = {};
          if (zone !== undefined && requested.has('land_use.base_zoning_code')) {
            fields['land_use.base_zoning_code'] = [
              {
                value: zone.ZONE_BASE,
                sourceIndex: 0,
                supportingPassage: `ZONE_BASE: ${zone.ZONE_BASE}. The only zone intersecting the site bounding box.`,
                supportingLocator: `OBJECTID ${zone.OBJECTID}`,
              },
            ];
          }
          if (
            zone !== undefined &&
            isAeZone(zone.ZONE_BASE) &&
            requested.has('land_use.base_zoning_name')
          ) {
            const { entry: article, ref, pages } = ordinanceText(bundleDir, ordinance);
            const heading = quote(pages, {
              page: 8,
              from: AE_ZONE_HEADING,
              to: AE_ZONE_HEADING,
              heading: '',
              fieldIds: [],
            });
            sources.push({
              citation: ref,
              publisher: article.publisher,
              authority: 'municipal-code',
              jurisdiction,
              url: article.url,
              outputSource: outputSource(article, 'municipal-code'),
            });
            fields['land_use.base_zoning_name'] = [
              {
                value: 'Exclusive Agricultural',
                sourceIndex: 1,
                supportingPassage: heading,
                supportingLocator: `${ref};page:8`,
              },
            ];
          }
          if (Object.keys(fields).length === 0) {
            return {
              kind: 'not-found',
              searchNote: `The saved zoning sources do not answer ${[...requested].join(', ')}.`,
            };
          }
          return {
            kind: 'found',
            echoApn: query.apn,
            echoAddress: null,
            sources,
            fields,
          };
        },
        (reason) => ({ kind: 'unavailable', reason }),
      );
    },
  };
}

// ─── PB-029 ──────────────────────────────────────────────────────────────────

/** Quotes Article 2 exactly as PB-020 extracted it, for the site's AE zoning only. */
export function sangerCodeStatuteResolver(
  bundleDir: string,
  ordinance?: DocumentExtraction,
): CodeStatuteResolver {
  return {
    name: 'sanger-saved-code-statute',
    version: '1',
    async resolve(query): Promise<z.input<typeof LawResolverOutput>> {
      if (!isFresnoCounty(query.jurisdiction) || query.jurisdictionLevel !== 'county') {
        return {
          kind: 'not-found',
          searchNote: `The bundle holds only ${COUNTY} law, not ${query.jurisdiction}.`,
        };
      }
      const otherZones = query.zoningDistricts.filter((zone) => !isAeZone(zone));
      if (otherZones.length > 0) {
        return {
          kind: 'not-found',
          searchNote: `The saved provisions cover only the AE zone, not ${otherZones.join(', ')}.`,
        };
      }
      return orUnavailable<z.input<typeof LawResolverOutput>>(
        () => {
          const requested = new Set(query.requestedFieldIds);
          const picks = ARTICLE_2_PROVISIONS.filter((pick) =>
            pick.fieldIds.some((id) => requested.has(id)),
          );
          if (picks.length === 0) {
            return {
              kind: 'not-found',
              searchNote: `The saved provisions do not bear on ${[...requested].join(', ')}.`,
            };
          }
          const { entry, ref, pages } = ordinanceText(bundleDir, ordinance);
          const provisions = picks.map((pick): z.input<typeof LawProvision> => ({
            sourceIndex: 0,
            locator: `${ref};page:${pick.page}`,
            heading: pick.heading,
            text: quote(pages, pick),
            fieldIds: pick.fieldIds.filter((id) => requested.has(id)),
            status: 'current',
          }));
          const source: LawSourceSpec = {
            citation: ref,
            publisher: entry.publisher,
            authority: 'municipal-code',
            jurisdiction: { name: COUNTY, level: 'county' },
            url: entry.url,
            outputSource: outputSource(entry, 'municipal-code'),
          };
          return { kind: 'found', sources: [source], provisions };
        },
        (reason) => ({ kind: 'unavailable', reason }),
      );
    },
  };
}
