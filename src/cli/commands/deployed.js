/**
 * Commands for the deployed version of a service, and for documents on their way to the wiki.
 */

import * as grafana from '../../adapters/grafana/client.js';
import { createTransport } from '../../core/auth.js';
import { appendAudit } from '../../core/audit.js';
import { AutoDevError, ErrorCodes } from '../../core/errors.js';
import { resolveInside } from '../../core/state-store.js';
import { assertConfigured, checkoutDeployed, environmentOf, serviceOf } from '../../workflow/deployed.js';
import { authoriseDoc, DOC_KINDS, docPaths, prepareDoc, readDocs, recordPublished } from '../../workflow/docs.js';
import { ensureDir } from '../../core/state-store.js';

/**
 * Ask Grafana what is running. One version is the answer; several means a rollout is in progress or the instances disagree.
 * @param {import('../main.js').CommandContext} ctx
 * @param {{ projectId: string, manifest: Record<string, any> }} project
 * @param {{ deployName: string }} target
 * @param {{ name: string, label: string }} environment
 */
async function lookUp(ctx, project, target, environment) {
  if (!project.manifest.deployments.grafana?.query) {
    throw new AutoDevError(ErrorCodes.NOT_CONFIGURED, 'This project has no Grafana query for the deployed version (deployments.grafana). Ask the user which version is deployed and pass it with --version.');
  }
  const transport = await createTransport('grafana', project.manifest, { projectId: project.projectId, env: ctx.env, logger: ctx.logger, interactive: false });
  try {
    return await grafana.deployedVersions(transport, project.manifest.deployments.grafana, { service: target.deployName, environment: environment.label });
  } finally {
    await transport.close();
  }
}

/** @type {Record<string, { summary: string, usage?: string, run: (ctx: import('../main.js').CommandContext) => unknown }>} */
export const deployedCommands = {
  'deployed environments': {
    summary: 'The environments this project deploys to, the names people use for them, and the services that can be looked up.',
    run: (ctx) => {
      const { manifest } = ctx.project();
      assertConfigured(manifest);
      return {
        environments: Object.entries(manifest.deployments.environments).map(([name, raw]) => {
          const entry = typeof raw === 'string' ? { label: raw } : /** @type {any} */ (raw ?? {});
          return { name, alsoCalled: entry.aliases ?? [], production: entry.production === true };
        }),
        services: (manifest.services ?? []).map((/** @type {any} */ service) => ({ name: service.name, alsoCalled: service.aliases ?? [], repository: service.repository ?? null })),
        versionFrom: manifest.deployments.grafana?.query ? 'grafana' : 'the user (--version)',
      };
    },
  },
  'deployed version': {
    summary: 'Which version of a service is running in an environment, from Grafana.',
    usage: 'deployed version --service <name> --environment <dev|val|prod>',
    run: async (ctx) => {
      const project = ctx.project();
      const environment = environmentOf(project.manifest, ctx.need('environment'));
      const target = serviceOf(project.manifest, ctx.need('service'));
      const found = await lookUp(ctx, project, target, environment);
      return {
        service: target.service.name, repository: target.repo.name, environment: environment.name, production: environment.production,
        versions: found.versions, instances: found.instances,
        consistent: found.versions.length === 1,
        ...(found.versions.length === 0 ? { note: 'Grafana reports nothing running for this service here. Do not assume a version; tell the user.' } : {}),
        ...(found.versions.length > 1 ? { note: 'More than one version is running (a rollout in progress, or instances that disagree). Say so, and analyse the version the failing instance runs.' } : {}),
      };
    },
  },
  'deployed checkout': {
    summary: 'Put the version of a service that is running in an environment into its own read-only folder, for root cause analysis. Does not touch the working clone.',
    usage: 'deployed checkout --service <name> --environment <dev|val|prod> [--version <as deployed>]',
    run: async (ctx) => {
      const project = ctx.project();
      const environment = environmentOf(project.manifest, ctx.need('environment'));
      const target = serviceOf(project.manifest, ctx.need('service'));
      /** @type {{ version: string, commit: string | null }} */
      let chosen;
      let source = 'given';
      let alsoRunning = /** @type {any[]} */ ([]);
      if (ctx.flags.version) {
        chosen = { version: String(ctx.flags.version).trim(), commit: null };
      } else {
        const found = await lookUp(ctx, project, target, environment);
        if (found.versions.length === 0) throw new AutoDevError(ErrorCodes.NOT_FOUND, `Grafana reports no running version of ${target.service.name} in ${environment.name}. Ask the user which version is deployed and pass it with --version.`);
        [chosen, ...alsoRunning] = found.versions;
        source = 'grafana';
      }
      const result = await checkoutDeployed(ctx.workspace, {
        projectId: project.projectId, repoName: target.repo.name, repoPath: resolveInside(project.dir, target.repo.localPath),
        environment: environment.name, version: chosen.version, commit: chosen.commit, refPatterns: project.manifest.deployments.refPatterns, dryRun: ctx.dryRun,
      });
      if (!ctx.dryRun) {
        await appendAudit(ctx.workspace, project.projectId, { action: 'deployed.checkout', outcome: 'success', details: { service: target.service.name, environment: environment.name, version: chosen.version, commit: /** @type {any} */ (result).commit, source } });
      }
      return { service: target.service.name, production: environment.production, versionFrom: source, ...(alsoRunning.length > 0 ? { alsoRunning, note: 'Other versions are running too. This is the one most instances run.' } : {}), ...result };
    },
  },
  'docs inbox': {
    summary: 'Where to write a document that is to be published to the wiki, and where it would go.',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      if (!manifest.documentation.enabled) throw new AutoDevError(ErrorCodes.NOT_CONFIGURED, 'Publishing documentation is not set up for this project (documentation in project.yaml).');
      const paths = docPaths(ctx.workspace, projectId);
      if (!ctx.dryRun) ensureDir(paths.drafts);
      return { drafts: paths.drafts, skill: manifest.documentation.skill, space: manifest.documentation.space, parentPage: manifest.documentation.parentPage, kinds: DOC_KINDS, policy: manifest.policies.publishDocs };
    },
  },
  'docs prepare': {
    summary: 'Check a draft (text, size, no secrets) and fix its exact text for publishing.',
    usage: `docs prepare --file <name in the drafts folder> --title "..." [--kind ${DOC_KINDS.join('|')}] [--story <S-01234>] [--parent "<parent page>"]`,
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      return prepareDoc(ctx.workspace, {
        projectId, manifest, file: ctx.need('file'), title: ctx.need('title'), kind: ctx.flags.kind ? String(ctx.flags.kind) : undefined,
        story: ctx.flags.story ? String(ctx.flags.story).toUpperCase() : null, parentPage: ctx.flags.parent ? String(ctx.flags.parent) : null, dryRun: ctx.dryRun,
      });
    },
  },
  'docs publish': {
    summary: 'Apply the project\'s policy to a prepared document and say exactly what the wiki skill may publish, and where.',
    usage: 'docs publish --name <D-…> [--approval <id>]',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      return authoriseDoc(ctx.workspace, { projectId, manifest, id: ctx.need('name'), approvalId: ctx.flags.approval, dryRun: ctx.dryRun });
    },
  },
  'docs published': {
    summary: 'Record the page a document was published to.',
    usage: 'docs published --name <D-…> --evidence <page URL>',
    run: (ctx) => {
      const { projectId, manifest } = ctx.project();
      const url = [ctx.flags.evidence ?? []].flat()[0];
      if (!url) throw new AutoDevError(ErrorCodes.INVALID_ARGUMENT, 'Give the page URL with --evidence.');
      if (ctx.dryRun) return { dryRun: true, wouldRecord: { id: ctx.need('name'), url } };
      return recordPublished(ctx.workspace, { projectId, manifest, id: ctx.need('name'), url: String(url) });
    },
  },
  'docs list': {
    summary: 'Documents prepared, authorised and published for this project.',
    run: (ctx) => {
      const { projectId } = ctx.project();
      const documents = Object.values(readDocs(ctx.workspace, projectId)).sort((a, b) => String(b.preparedAt).localeCompare(String(a.preparedAt)))
        .map((doc) => ({ id: doc.id, title: doc.title, kind: doc.kind, story: doc.story, status: doc.status, url: doc.url }));
      return { count: documents.length, documents };
    },
  },
};
