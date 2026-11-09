#!/usr/bin/env node
/**
 * PB-046: saves the public sources for the Sanger evaluation case and records
 * them in sources.manifest.json.
 *
 *   node scripts/sanger-bundle.mjs fetch [id...]   download sources not yet saved
 *   node scripts/sanger-bundle.mjs manifest        hash every saved file, list the rest
 *
 * Saved bytes are exactly what the publisher returned. Sources marked
 * `manual` come from sites that refuse scripted downloads; a person saves
 * them in a browser and `manifest` records them from the file on disk.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { URL, URLSearchParams, fileURLToPath, pathToFileURL } from 'node:url';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import process from 'node:process';

const { fetch } = globalThis;

const BUNDLE = fileURLToPath(new URL('../examples/evaluation/sanger-run-01/', import.meta.url));
const MANIFEST = join(BUNDLE, 'sources.manifest.json');

const APNS = ['332-080-39', '332-100-04', '332-100-22', '332-100-23'];
const digits = (apn) => apn.replaceAll('-', '');

const COUNTY_HUB = 'https://services3.arcgis.com/ibgDyuD2DLBge82s/arcgis/rest/services';
const COUNTY_PARCELS = `${COUNTY_HUB}/REGIONAL_PARCELS_VW/FeatureServer/11`;
const COUNTY_ZONING = `${COUNTY_HUB}/REGIONAL_ZONING_VW/FeatureServer/1`;
const COUNTY_CITY_LIMITS = `${COUNTY_HUB}/REGIONAL_CITY_LIMITS_VW/FeatureServer/1`;
const DOC_WILLIAMSON =
  'https://gis.conservation.ca.gov/server/rest/services/DLRP/CaliforniaWilliamsonActEnrollment_2025/FeatureServer/9';
const DOC_FMMP =
  'https://gis.conservation.ca.gov/server/rest/services/DLRP/CaliforniaImportantFarmland_2022/FeatureServer/0';
const FEMA_NFHL = 'https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer';

const COUNTY_DISCLAIMER =
  'County of Fresno Data Sharing hub terms (https://datasharing-cofgisonline.hub.arcgis.com/pages/our-data): provided as is, no warranty, not for official or illegal purposes; downloading accepts these terms.';
const DOC_RESTRICTED =
  'California Department of Conservation: fair use for non-commercial, educational, research, or scientific purposes; no reproduction or distribution without written permission from the Division of Land Resource Protection. Not committed to git.';

const apnList = APNS.map((apn) => `'${digits(apn)}'`).join(',');

const query = (layer, params) =>
  `${layer}/query?${new URLSearchParams({ where: '1=1', outFields: '*', ...params })}`;

/** The four parcels' bounding box in WGS 84, computed from the saved parcel export. */
function siteEnvelope() {
  const parcels = JSON.parse(
    readFileSync(join(BUNDLE, 'sources/fresno-county/county-parcels.geojson'), 'utf8'),
  );
  const points = parcels.features.flatMap((f) => f.geometry.coordinates.flat(1));
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].join(',');
}

const envelopeParams = () => ({
  geometry: siteEnvelope(),
  geometryType: 'esriGeometryEnvelope',
  inSR: '4326',
  spatialRel: 'esriSpatialRelIntersects',
});

/** One parcel's outline as an Esri polygon, taken from the saved parcel export. */
function parcelPolygon(apn) {
  const parcels = JSON.parse(
    readFileSync(join(BUNDLE, 'sources/fresno-county/county-parcels.geojson'), 'utf8'),
  );
  const feature = parcels.features.find((f) => f.properties.APN === digits(apn));
  if (!feature) throw new Error(`parcel ${apn} is not in the saved parcel export`);
  const rings =
    feature.geometry.type === 'Polygon'
      ? feature.geometry.coordinates
      : feature.geometry.coordinates.flat(1);
  return JSON.stringify({ rings, spatialReference: { wkid: 4326 } });
}

const countyLayer = (layer, licence, inGit) => ({
  publisher: 'County of Fresno',
  layer,
  licence: `${licence} ${COUNTY_DISCLAIMER}`,
  inGit,
});

export const SOURCES = [
  {
    id: 'county-parcels',
    file: 'sources/fresno-county/county-parcels.geojson',
    title: 'Fresno County regional parcels (REGIONAL_PARCELS_VW), the four site APNs',
    ...countyLayer(
      COUNTY_PARCELS,
      'No licence stated on the layer item. Not committed to git.',
      false,
    ),
    url: () =>
      query(COUNTY_PARCELS, {
        where: `APN IN (${apnList})`,
        outSR: '4326',
        returnGeometry: 'true',
        f: 'geojson',
      }),
  },
  {
    id: 'county-zoning-site',
    file: 'sources/fresno-county/county-zoning-site.json',
    title:
      'Fresno County regional zoning (REGIONAL_ZONING_VW), zones intersecting the site bounding box',
    ...countyLayer(COUNTY_ZONING, 'Layer item licence: CC0.', true),
    url: () => query(COUNTY_ZONING, { ...envelopeParams(), returnGeometry: 'false', f: 'json' }),
  },
  ...APNS.map((apn) => ({
    id: `county-city-limits-${digits(apn)}`,
    file: `sources/fresno-county/county-city-limits-${digits(apn)}.json`,
    title: `Fresno County regional city limits (REGIONAL_CITY_LIMITS_VW), areas intersecting parcel ${apn}`,
    ...countyLayer(COUNTY_CITY_LIMITS, 'Layer item licence: CC0.', true),
    url: () => `${COUNTY_CITY_LIMITS}/query`,
    body: () =>
      new URLSearchParams({
        where: '1=1',
        outFields: '*',
        geometry: parcelPolygon(apn),
        geometryType: 'esriGeometryPolygon',
        inSR: '4326',
        spatialRel: 'esriSpatialRelIntersects',
        returnGeometry: 'false',
        f: 'json',
      }),
  })),
  {
    id: 'doc-williamson-act-2025-apns',
    file: 'sources/doc/williamson-act-2025-apns.json',
    title: 'DOC Williamson Act Enrollment 2025, records with the four site APNs',
    publisher: 'California Department of Conservation, Division of Land Resource Protection',
    layer: DOC_WILLIAMSON,
    asOf: { value: '2025', basis: 'enrollment year in the service title' },
    licence: DOC_RESTRICTED,
    inGit: false,
    url: () =>
      query(DOC_WILLIAMSON, {
        where: `APN_Number IN (${apnList})`,
        returnGeometry: 'false',
        f: 'json',
      }),
  },
  {
    id: 'doc-williamson-act-2025-site',
    file: 'sources/doc/williamson-act-2025-site.geojson',
    title: 'DOC Williamson Act Enrollment 2025, features intersecting the site bounding box',
    publisher: 'California Department of Conservation, Division of Land Resource Protection',
    layer: DOC_WILLIAMSON,
    asOf: { value: '2025', basis: 'enrollment year in the service title' },
    licence: DOC_RESTRICTED,
    inGit: false,
    url: () => query(DOC_WILLIAMSON, { ...envelopeParams(), outSR: '4326', f: 'geojson' }),
  },
  {
    id: 'fema-nfhl-flood-zones-site',
    file: 'sources/fema/nfhl-flood-zones-site.json',
    title:
      'FEMA National Flood Hazard Layer, flood hazard zones intersecting the site bounding box',
    publisher: 'Federal Emergency Management Agency',
    layer: `${FEMA_NFHL}/28`,
    licence: 'US federal government work; public domain.',
    inGit: true,
    url: () =>
      query(`${FEMA_NFHL}/28`, { ...envelopeParams(), returnGeometry: 'false', f: 'json' }),
  },
  {
    id: 'fema-nfhl-firm-panels-site',
    file: 'sources/fema/nfhl-firm-panels-site.json',
    title: 'FEMA National Flood Hazard Layer, FIRM panels intersecting the site bounding box',
    publisher: 'Federal Emergency Management Agency',
    layer: `${FEMA_NFHL}/3`,
    licence: 'US federal government work; public domain.',
    inGit: true,
    url: () => query(`${FEMA_NFHL}/3`, { ...envelopeParams(), returnGeometry: 'false', f: 'json' }),
  },
  {
    id: 'doc-fmmp-2022-site',
    file: 'sources/doc/fmmp-2022-site.geojson',
    title:
      'DOC Farmland Mapping and Monitoring Program 2022, polygons intersecting the site bounding box',
    publisher: 'California Department of Conservation, Division of Land Resource Protection',
    layer: DOC_FMMP,
    asOf: { value: '2022', basis: 'mapping year in the service title' },
    licence:
      'No reuse restriction stated in the service item; the Department makes no warranty and the data is not for parcel-specific planning (10-acre minimum mapping unit).',
    inGit: true,
    url: () => query(DOC_FMMP, { ...envelopeParams(), outSR: '4326', f: 'geojson' }),
  },
  {
    id: 'lafco-sanger-sphere-map',
    file: 'sources/lafco/fresno-lafco-sanger-2023-08-07.pdf',
    title:
      'Fresno LAFCo, City of Sanger city limits and sphere of influence map (Sanger_080723.pdf)',
    publisher: 'Fresno Local Agency Formation Commission',
    asOf: { value: '2023-08-07', basis: 'date in the file name and the Last-Modified header' },
    licence: 'Public agency document; no licence stated.',
    inGit: true,
    url: () => 'https://fresnolafco.specialdistrict.org/files/3dbaf81a8/Sanger_080723.pdf',
  },
  {
    id: 'sanger-2035-gp-land-use-map',
    file: 'sources/sanger/sanger-2035-gp-land-use-map-2023-10-02.pdf',
    title: 'City of Sanger 2035 General Plan Land Use Map (2035 GP Land Use Map 10 02 2023.pdf)',
    publisher: 'City of Sanger',
    asOf: { value: '2023-10-02', basis: 'date in the published file name' },
    licence: 'Public agency document; no licence stated. Not committed to git (about 25 MB).',
    inGit: false,
    url: () =>
      'https://www.ci.sanger.ca.us/DocumentCenter/View/2912/City-of-Sanger-2035-General-Plan-Land-Use-Map',
  },
  {
    id: 'county-zoning-ordinance-article-2',
    file: 'sources/fresno-county/fresno-county-zoning-ordinance-article-2.pdf',
    title:
      'Fresno County Zoning Ordinance, Article 2: Zones, Allowable Land Uses, and Zone Specific Standards (March 2026)',
    publisher: 'County of Fresno, Department of Public Works and Planning',
    asOf: {
      value: '2026-03',
      basis:
        "'2026-march' in the published file name; the County's zoning ordinance page says it was updated March 25, 2026",
    },
    licence: 'Public agency document; no licence stated.',
    inGit: true,
    manual: true,
    url: () =>
      'https://www.fresnocountyca.gov/files/sharedassets/county/v/1/public-works-and-planning/zoning-ordinance/2026-march-article-2-zones-allowable-land-uses-and-zone-specific-standards.pdf',
  },
  {
    id: 'county-general-plan-2024',
    file: 'sources/fresno-county/fresno-county-general-plan-2024-02.pdf',
    title: 'Fresno County General Plan, final February 2024 (includes the land use map)',
    publisher: 'County of Fresno, Department of Public Works and Planning',
    asOf: { value: '2024-02', basis: 'date in the published file name' },
    licence: 'Public agency document; no licence stated. Not committed to git (about 10 MB).',
    inGit: false,
    manual: true,
    url: () =>
      'https://www.fresnocountyca.gov/files/sharedassets/county/v/1/public-works-and-planning/development-services/planning-and-land-use/general-plan/fcgpr_general-plan_county_final_2024_02.pdf',
  },
];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function readManifest() {
  if (!existsSync(MANIFEST)) return { version: 1, case: 'sanger-run-01', sources: [] };
  return JSON.parse(readFileSync(MANIFEST, 'utf8'));
}

function writeManifest(manifest) {
  const order = new Map(SOURCES.map((s, i) => [s.id, i]));
  manifest.sources.sort((a, b) => order.get(a.id) - order.get(b.id));
  writeFileSync(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** The layer's own last-edit date, the closest thing an ArcGIS layer has to an as-of date. */
async function layerAsOf(layer) {
  const response = await fetch(`${layer}?f=json`);
  const info = await response.json();
  const edited = info.editingInfo?.dataLastEditDate ?? info.editingInfo?.lastEditDate;
  return edited
    ? { value: new Date(edited).toISOString(), basis: 'layer editingInfo.dataLastEditDate' }
    : { value: null, basis: 'not stated by the layer' };
}

function entryFor(source, recorded) {
  const path = join(BUNDLE, source.file);
  const bytes = readFileSync(path);
  return {
    id: source.id,
    file: source.file,
    title: source.title,
    publisher: source.publisher,
    url: source.url(),
    ...(recorded.requestBody ? { method: 'POST', requestBody: recorded.requestBody } : {}),
    retrievedAt: recorded.retrievedAt,
    retrieval: source.manual
      ? 'manual browser download; retrievedAt is the modification time of the saved file'
      : 'scripted (scripts/sanger-bundle.mjs)',
    contentType: recorded.contentType ?? null,
    bytes: bytes.length,
    sha256: sha256(bytes),
    asOf: recorded.asOf,
    licence: source.licence,
    inGit: source.inGit,
  };
}

async function fetchSource(source) {
  const path = join(BUNDLE, source.file);
  if (existsSync(path)) {
    console.log(`skip   ${source.id} (already saved)`);
    return null;
  }
  const body = source.body?.();
  const response = await fetch(source.url(), body ? { method: 'POST', body } : {});
  if (!response.ok) throw new Error(`${source.id}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  // ArcGIS reports query failures inside a 200 response.
  if (
    /json/.test(response.headers.get('content-type') ?? '') &&
    /^\s*\{"error"/.test(bytes.toString('utf8', 0, 64))
  ) {
    throw new Error(`${source.id}: ${bytes.toString('utf8', 0, 300)}`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  console.log(`saved  ${source.id} (${bytes.length} bytes)`);
  return {
    retrievedAt: new Date().toISOString(),
    contentType: response.headers.get('content-type'),
    asOf: source.asOf ?? (await layerAsOf(source.layer)),
    ...(body ? { requestBody: body.toString() } : {}),
  };
}

async function fetchAll(ids) {
  const manifest = readManifest();
  const wanted = ids.length
    ? SOURCES.filter((s) => ids.includes(s.id))
    : SOURCES.filter((s) => !s.manual);
  for (const source of wanted) {
    if (source.manual) throw new Error(`${source.id} is a manual download; save it in a browser`);
    const recorded = await fetchSource(source);
    if (!recorded) continue;
    manifest.sources = manifest.sources.filter((e) => e.id !== source.id);
    manifest.sources.push(entryFor(source, recorded));
    writeManifest(manifest);
  }
}

function rebuildManifest() {
  const manifest = readManifest();
  const previous = new Map(manifest.sources.map((e) => [e.id, e]));
  const missing = [];
  manifest.sources = [];
  for (const source of SOURCES) {
    const path = join(BUNDLE, source.file);
    const before = previous.get(source.id);
    if (!existsSync(path)) {
      // A gitignored file absent from this checkout keeps its recorded hash.
      if (before) manifest.sources.push(before);
      else missing.push(source.id);
      continue;
    }
    const recorded = before ?? {
      retrievedAt: statSync(path).mtime.toISOString(),
      contentType: source.file.endsWith('.pdf') ? 'application/pdf' : null,
      asOf: source.asOf,
    };
    const entry = entryFor(source, recorded);
    if (before && before.sha256 !== entry.sha256) {
      throw new Error(`${source.id}: saved file no longer matches its recorded SHA-256`);
    }
    manifest.sources.push(entry);
  }
  writeManifest(manifest);
  console.log(`manifest: ${manifest.sources.length} sources recorded`);
  if (missing.length) console.log(`not yet saved: ${missing.join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'fetch') await fetchAll(args);
  else if (command === 'manifest') rebuildManifest();
  else {
    console.error('usage: node scripts/sanger-bundle.mjs fetch [id...] | manifest');
    process.exit(1);
  }
}
