/**
 * Grafana adapter: which version of a service is running in an environment.
 *
 * One read-only instant query, through Grafana's data source proxy, of the
 * build-information metric the project names in project.yaml. The query text
 * is the project's own; only the service and environment are filled in, and
 * both are checked against the project's lists before they get here.
 *
 * Status: exercised against a stand-in transport; not yet verified against a
 * live Grafana (docs/unsupported.md).
 */

import { AutoDevError, ErrorCodes } from '../../core/errors.js';

const LABEL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const UID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * @param {string} reason
 * @returns {never}
 */
function reject(reason) {
  throw new AutoDevError(ErrorCodes.QUERY_REJECTED, `Grafana query rejected: ${reason}`, { details: { reason } });
}

/**
 * @param {Record<string, any>} grafana deployments.grafana
 * @param {{ service: string, environment: string }} input values to fill in
 */
export function buildQuery(grafana, input) {
  if (!grafana?.query) reject('no query is configured (deployments.grafana.query)');
  if (!UID.test(String(grafana.datasourceUid ?? ''))) reject('deployments.grafana.datasourceUid is missing or not a data source uid');
  for (const [name, value] of Object.entries(input)) {
    if (!LABEL_VALUE.test(value)) reject(`the ${name} "${value}" has characters a label value cannot have`);
  }
  return String(grafana.query).replaceAll('{service}', input.service).replaceAll('{environment}', input.environment);
}

/**
 * @param {import('../../core/auth.js').Transport} transport
 * @param {Record<string, any>} grafana deployments.grafana
 * @param {{ service: string, environment: string }} input
 * @returns {Promise<{ query: string, versions: Array<{ version: string, commit: string | null, instances: number }>, instances: number }>}
 */
export async function deployedVersions(transport, grafana, input) {
  const query = buildQuery(grafana, input);
  const response = await transport.request({ path: `/api/datasources/proxy/uid/${grafana.datasourceUid}/api/v1/query?${new URLSearchParams({ query })}` });
  if (response.body?.status !== 'success' || !Array.isArray(response.body?.data?.result)) {
    throw new AutoDevError(ErrorCodes.UPSTREAM_ERROR, 'Grafana did not return a query result.', { details: { status: response.status } });
  }
  const versionLabel = grafana.versionLabel ?? 'version';
  const commitLabel = grafana.commitLabel ?? null;
  /** @type {Map<string, { version: string, commit: string | null, instances: number }>} */
  const found = new Map();
  for (const series of response.body.data.result) {
    const version = series.metric?.[versionLabel];
    if (typeof version !== 'string' || version === '') continue;
    const commit = commitLabel && typeof series.metric?.[commitLabel] === 'string' && series.metric[commitLabel] !== '' ? series.metric[commitLabel] : null;
    const key = `${version}\n${commit ?? ''}`;
    const entry = found.get(key) ?? { version, commit, instances: 0 };
    entry.instances += 1;
    found.set(key, entry);
  }
  const versions = [...found.values()].sort((a, b) => b.instances - a.instances || a.version.localeCompare(b.version));
  return { query, versions, instances: response.body.data.result.length };
}
